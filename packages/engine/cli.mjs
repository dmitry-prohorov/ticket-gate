import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gateLock } from './lock.mjs';
import {
  HISTORY,
  LEDGER,
  UNIT_LEDGER,
  appendHistory,
  appendLedger,
  appendUnitLedger,
  ledgerLines,
  readLedger,
} from './ledger.mjs';
import { RECEIPT, buildReceipt } from './receipt.mjs';
import { renderSummary } from './summary.mjs';
import {
  reviewMap,
  renderMarkdown,
  renderSizeLine,
  writeMap,
} from './review-map.mjs';
import { FAILURES_REL, writeFailures } from './failures.mjs';
import { inputState, stepDigest, unitDigest } from './digest.mjs';
import { ROOT } from './root.mjs';
import { baseRef, changedPaths, explicitBase, hashEntries, movedPaths, treeEntries } from './tree.mjs';
import { STEP_IDS, STEP_LIMITS, buildResults, runInShell } from './run.mjs';
import { commandsOf, globRe } from './config.mjs';
import { GATE } from './project.mjs';
import { planCtx, planSteps, selectUnits, stackLockOf } from './plan.mjs';
import { planUnitReuse, recordUnitResults } from './unit-reuse.mjs';
import { restoreLeftover } from './mutate.mjs';

const FAILURES = join(ROOT, FAILURES_REL);

/** `--timeout=<id>:<sec>` (repeatable). `limits` is STEP_LIMITS with the overrides applied. */
export function parseTimeouts(args) {
  const limits = { ...STEP_LIMITS };
  const overridden = new Set();
  for (const arg of args.filter((a) => a.startsWith('--timeout='))) {
    const value = arg.slice('--timeout='.length);
    const at = value.indexOf(':');
    const id = at < 0 ? value : value.slice(0, at);
    const sec = at < 0 ? '' : value.slice(at + 1);
    if (!(id in STEP_LIMITS))
      return {
        limits,
        overridden,
        error: `unknown step id "${id}" in ${arg}. Valid ids: ${Object.keys(STEP_LIMITS).join(', ')}.`,
      };
    if (!/^[1-9]\d*$/.test(sec))
      return {
        limits,
        overridden,
        error: `"${sec}" in ${arg} is not a whole number of seconds. Use --timeout=<id>:<sec>, for example --timeout=e2e:2400.`,
      };
    limits[id] = Number(sec);
    overridden.add(id);
  }
  return { limits, overridden, error: null };
}

const FLAGS = ['--dry-run', '--all', '--fresh', '--keep-going', '--'];
const VALUE_FLAGS = ['--base=', '--skip=', '--timeout='];

export async function main(args = process.argv.slice(2)) {
  const stray = args.find((a) => !FLAGS.includes(a) && !VALUE_FLAGS.some((f) => a.startsWith(f)));
  if (stray !== undefined) {
    console.error(
      `ticket-gate verify: unknown argument ${stray}. Known: ${[...FLAGS.slice(0, -1), ...VALUE_FLAGS].join(' ')} (a value follows the =, without a space).`,
    );
    process.exit(2);
  }
  const dryRun = args.includes('--dry-run');
  const skipIds = args
    .filter((a) => a.startsWith('--skip='))
    .flatMap((a) => a.slice('--skip='.length).split(','))
    .filter(Boolean);
  const timeouts = parseTimeouts(args);
  if (timeouts.error) {
    console.error(`ticket-gate verify: ${timeouts.error}`);
    process.exit(2);
  }
  const baseArg = args
    .find((a) => a.startsWith('--base='))
    ?.slice('--base='.length);
  let base;
  try {
    const left = restoreLeftover();
    if (left) console.log(`ticket-gate verify: ${left}`);
    base = baseArg === undefined ? baseRef(GATE.base) : explicitBase(baseArg);
  } catch (e) {
    console.error(`ticket-gate verify: ${e.message}`);
    process.exit(2);
  }
  const baseSha = execFileSync('git', ['rev-parse', base], {
    cwd: ROOT,
    encoding: 'utf8',
  }).trim();

  const paths = changedPaths(base);
  // The tree this run is about, read before the plan and the steps: an edit made while they run
  // must not come out verified. The hash carries the base, so a run with another `--base=` is not
  // evidence for the Stop hook, which measures from the configured one.
  const startTree = treeEntries(baseSha);
  const map = reviewMap(base);
  writeMap(map);
  const state = inputState({ base: baseSha });
  // --all runs every step in full, for a schedule: nothing selected, nothing reused.
  const all = args.includes('--all');
  const fresh = all || args.includes('--fresh');
  const units = await selectUnits(GATE, planCtx(paths, { base: baseSha, all }));
  // A units step with `units.results` reuses a unit whose newest ledger line is a pass on the
  // same digest; `unitPlans` keeps the digests of every unit for the ledger written after the run.
  const unitPlans = new Map();
  for (const s of GATE.steps) {
    if (!s.units?.results || !units[s.id]) continue;
    const inputs = new Map(units[s.id].units.map((u) => [u.id, u.inputs ?? []]));
    const planned = planUnitReuse(units[s.id], {
      stepId: s.id,
      digestOf: (u, ins) => unitDigest(s.id, u, ins, { state }),
      ledger: readLedger(UNIT_LEDGER),
      fresh,
    });
    unitPlans.set(s.id, { digests: planned.digests, inputs, sel: planned.sel });
    units[s.id] = planned.sel;
  }
  const { steps, notRun, notSelected, unknown } = planSteps(paths, skipIds, {
    base: baseSha,
    all,
    digestOf: (id, cmd) => stepDigest(id, cmd, { state }),
    ledger: readLedger(),
    fresh,
    units,
  });

  if (unknown.length) {
    console.error(
      `ticket-gate verify: unknown --skip id(s): ${unknown.join(', ')}. Valid ids: ${STEP_IDS.join(', ')}.`,
    );
    process.exit(2);
  }

  const printNotSelected = () => {
    for (const id of notSelected)
      console.log(`NOT SELECTED --skip=${id} (the diff does not select it)`);
  };

  console.log(`Branch touches ${paths.length} path(s) since ${baseSha.slice(0, 7)}.\n`);
  if (dryRun) {
    for (const s of steps) {
      const mode =
        { human: 'HUMAN', skip: 'SKIP ', reuse: 'REUSE' }[s.mode] ?? 'RUN  ';
      const note = s.mode === 'reuse' ? `reused from ${s.reusedFrom}` : s.why;
      console.log(`  ${mode}  ${s.cmd}   (${note})`);
    }
    printNotSelected();
    console.log(
      `\n${renderMarkdown(map)}\n\n${renderSizeLine(map.size)}`,
    );
    process.exit(0);
  }

  printNotSelected();
  // The lock covers the stack steps; a dry run and a no-stack diff never take it.
  const stackLock = stackLockOf(GATE, steps);
  const lock = steps.some((s) => s.id === 'preflight' && s.mode === 'run')
    ? gateLock({ commands: commandsOf(GATE) })
    : stackLock
      ? gateLock({ commands: commandsOf(GATE), path: stackLock.path })
      : null;
  const { results, ok, failures, stoppedBy } = buildResults(
    { steps, notSelected },
    runInShell,
    { ...timeouts, lock, keepGoing: args.includes('--keep-going') },
  );
  const failed = results.some((r) => r.status === 'fail');
  // A step may own files it generates (`writes`): those are the only paths a run may move.
  const endTree = treeEntries(baseSha);
  const ran = new Set(results.filter((r) => r.status === 'pass').map((r) => r.id));
  const owned = GATE.steps.filter((s) => ran.has(s.id)).flatMap((s) => s.writes ?? []).map(globRe);
  const moved = movedPaths(startTree, endTree).filter((p) => !owned.some((re) => re.test(p)));
  const hash = hashEntries(moved.length ? startTree : endTree, baseSha);
  const ranAt = new Date().toISOString();
  const receipt = buildReceipt({
    treeHash: hash,
    ranAt,
    ok: ok && moved.length === 0,
    results,
    size: map.size,
    base: baseSha,
    moved,
  });

  mkdirSync(dirname(RECEIPT), { recursive: true });
  // Ledger: a pass or fail is filed only when the inputs are still the ones the
  // plan digested. A ledger problem is printed and never fails the gate.
  try {
    const stateNow = inputState({ base: baseSha });
    const lines = ledgerLines(results, {
      ranAt,
      digestNow: (id, cmd) => stepDigest(id, cmd, { state: stateNow }),
    });
    for (const r of results)
      if (
        ['pass', 'fail'].includes(r.status) &&
        r.digest &&
        !lines.some((l) => l.id === r.id)
      )
        console.log(
          `ledger: ${r.id} not recorded (inputs changed during the run)`,
        );
    appendLedger(LEDGER, lines);
    for (const s of GATE.steps) {
      const up = unitPlans.get(s.id);
      const res = results.find((r) => r.id === s.id);
      if (!up || !['pass', 'fail'].includes(res?.status)) continue;
      const unitLines = await recordUnitResults(s, {
        sel: up.sel,
        digests: up.digests,
        ranAt,
        digestNow: (u) => unitDigest(s.id, u, up.inputs.get(u) ?? [], { state: stateNow }),
      });
      if (unitLines.length) appendUnitLedger(UNIT_LEDGER, unitLines);
    }
  } catch (e) {
    console.error(`ticket-gate verify: step ledger not written: ${e.message}`);
  }
  writeFileSync(RECEIPT, JSON.stringify(receipt, null, 2));
  try {
    appendHistory(HISTORY, receipt);
  } catch (e) {
    console.error(`ticket-gate verify: history not written: ${e.message}`);
  }

  // The summary must never break the gate: the receipt above is already written.
  let failuresPath = null;
  try {
    // prettier-ignore
    failuresPath = writeFailures(FAILURES, { treeHash: hash, ranAt, failures, stoppedBy });
  } catch (e) {
    console.error(`ticket-gate verify: failures summary not written: ${e.message}`);
  }

  console.log(
    '\n\n--- paste into the PR body -------------------------------\n',
  );
  console.log('```');
  for (const line of renderSummary(results, notRun, {
    failures: failuresPath && FAILURES_REL,
  }))
    console.log(line);
  console.log('```\n');
  console.log(renderMarkdown(map));
  console.log('');
  console.log(renderSizeLine(map.size));
  console.log('');

  if (moved.length) {
    const shown = moved.slice(0, 10).join(', ');
    console.error(
      `ticket-gate verify: the tree changed while the run was going (${moved.length} path(s): ${shown}${moved.length > 10 ? ', …' : ''}), ` +
        'so no single tree was verified and the receipt is not ok. Rerun. If a step generates these files, name them in its `writes`.',
    );
  }
  if (failed) {
    console.error(
      `ticket-gate verify: FAILED (failures: ${FAILURES_REL}). Do not tick a DoD checkbox until this is green.`,
    );
    process.exit(1);
  }
  if (!ok) {
    const skipped = results
      .filter((r) => r.status === 'skipped')
      .map((r) => r.id);
    console.error(
      `ticket-gate verify: incomplete: skipped ${skipped.join(', ')}. The gate will not let a DoD checkbox be ticked until these run.`,
    );
    process.exit(1);
  }
  if (moved.length) process.exit(1);
  console.log('ticket-gate verify: OK.');
}
