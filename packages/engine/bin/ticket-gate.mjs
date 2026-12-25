#!/usr/bin/env node
// The engine CLI: one entry for every gate command. Commands load the project's gate.config.mjs
// (found by walking up from the working directory) only when they need it, so `--help` and the
// hook spawn work anywhere.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../is-main.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOKS = ['stop', 'pre-tool-use'];
const USAGE = `usage: ticket-gate <command> [args]
  verify [--dry-run] [--all] [--base=REF] [--fresh] [--keep-going] [--skip=ID] [--timeout=ID:SEC]
                              run the steps the diff requires (--all: every step, for a schedule)
  review-map [--base=REF] [--full]   which changed files a person must read
  ratchet <name> [--update] | ratchet --all [--update]   run configured ratchets
  score --base=REF [--files= --report= --base-report=]   run Stryker on the changed files and judge the survivors (score)
  mutate <id>...|--changed[=REF]|--all [--check]   does each test catch the defect it was written for (mutations)
  hook stop|pre-tool-use      run a hook (stdin and exit code pass through)
  <pack command> [args]       a command a pack adds through packCommands`;

const say = (s) => console.log(s);
const warn = (s) => console.error(s);

function hook(event) {
  if (!HOOKS.includes(event)) {
    warn(
      `ticket-gate: hook takes ${HOOKS.join(' or ')}, got ${event}\n${USAGE}`,
    );
    return 2;
  }
  const child = join(HERE, '..', 'hooks', `${event}.mjs`);
  const r = spawnSync(process.execPath, [child], { stdio: 'inherit' });
  return r.status ?? 1;
}

async function score(args) {
  const { GATE, ROOT } = await import('../project.mjs');
  if (!GATE.score) {
    warn('mutation: FAIL score is not configured: add a score key to gate.config.mjs');
    return 2;
  }
  const { runScore } = await import('../score/cli.mjs');
  return runScore(args, GATE.score, ROOT);
}

async function ratchet(name, args) {
  const { GATE, ROOT: root } = await import('../project.mjs');
  const entry = GATE.ratchets?.[name];
  if (!entry) {
    warn(
      `ratchet: unknown ${name ?? '(no name)'}; configured: ${Object.keys(GATE.ratchets ?? {}).join(', ') || 'none'}`,
    );
    return 2;
  }
  const baseline = entry.baseline ?? null;
  const result = await entry.check({
    root,
    args,
    update: args.includes('--update'),
    baseline,
  });
  const code = Number.isInteger(result.code) ? result.code : 2;
  (code === 0 ? say : warn)(result.lines.join('\n'));
  if (code !== result.code) warn(`ratchet ${name}: exit 2 (code not an integer)`);
  process.exitCode = code;
  return Number(process.exitCode);
}

/** Run every ratchet, in config order; resolves to the worst exit code. */
async function ratchetAll(args) {
  const { GATE, ROOT: root } = await import('../project.mjs');
  const list = Object.entries(GATE.ratchets ?? {});
  if (list.length === 0) {
    warn('ratchet --all: no ratchets are configured in gate.config.mjs');
    return 2;
  }
  let worst = 0;
  const failed = [];
  for (const [name, entry] of list) {
    let code;
    try {
      const result = await entry.check({
        root,
        args,
        update: args.includes('--update'),
        baseline: entry.baseline ?? null,
      });
      code = Number.isInteger(result.code) ? result.code : 2;
      if (code !== result.code) result.lines = [...(result.lines ?? []), 'exit 2 (code not an integer)'];
      (code === 0 ? say : warn)(result.lines.join('\n'));
      (code === 0 ? say : warn)(`ratchet ${name}: ${code === 0 ? 'ok' : `exit ${code}`}`);
    } catch (e) {
      code = 2;
      warn(`ratchet ${name}: exit 2 (threw: ${e.message})`);
    }
    if (code !== 0) failed.push(name);
    worst = Math.max(worst, code);
  }
  const tail = failed.length > 0 ? `: ${failed.join(', ')}` : '';
  (worst === 0 ? say : warn)(`ratchet --all: ${list.length} ran, ${failed.length} failed${tail}`);
  return worst;
}

/** Dispatch `argv` (without node and the script); resolves to the exit code. */
export async function run(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === '--help' || cmd === '-h') return (say(USAGE), 0);
  if (cmd === undefined) return (say(USAGE), 2);
  if (cmd === 'verify') {
    await (await import('../cli.mjs')).main(rest);
    return 0;
  }
  if (cmd === 'review-map') {
    (await import('../review-map.mjs')).main(rest);
    return 0;
  }
  if (cmd === 'score') return score(rest);
  if (cmd === 'mutate') {
    const { GATE } = await import('../project.mjs');
    return (await import('../mutate.mjs')).main(rest, GATE);
  }
  if (cmd === 'hook') return hook(rest[0]);
  if (cmd === 'ratchet') return rest[0] === '--all' ? ratchetAll(rest.slice(1)) : ratchet(rest[0], rest.slice(1));
  // No gate.config.mjs means no pack commands: fall through to the unknown-command line.
  const { GATE, ROOT: root } = await import('../project.mjs').catch((e) => {
    // Only a missing gate.config.mjs means "no pack commands"; a missing import inside it is the user's error.
    if (e?.code !== 'ERR_MODULE_NOT_FOUND' || !e.url?.endsWith('/gate.config.mjs')) throw e;
    return { GATE: { packCommands: {} }, ROOT: process.cwd() };
  });
  const own = Object.hasOwn(GATE.packCommands, cmd) ? GATE.packCommands[cmd] : undefined;
  if (own) return Number((await own.run(rest, { root, gate: GATE })) ?? 0);
  warn(`ticket-gate: unknown command ${cmd}\n${USAGE}`);
  return 2;
}

if (isMain(import.meta.url))
  process.exitCode = await run(process.argv.slice(2)).catch((e) => {
    if (e?.constructor?.name !== 'BaseError') throw e;
    warn(`ticket-gate: ${e.message}`);
    return 2;
  });
