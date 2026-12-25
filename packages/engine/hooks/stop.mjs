#!/usr/bin/env node
// Stop / SubagentStop hook.
//
// Blocks one failure mode: an agent ticks a Definition-of-Done checkbox while the verify
// command is red, was skipped, or never ran on this tree.
//
// It runs no test suite; it reads the receipt `ticket-gate verify` wrote and checks that it still
// describes this exact branch. With no `dod` in the config, or no newly ticked box, it approves
// silently, so ordinary work never pays for it.
//
// "Newly ticked" is measured against the merge-base with the base branch, so a committed tick is
// still a tick. A line is new only if the same text was not already ticked at the base, so moving a
// ticked bullet does not count. A committed tick is settled when the tree of the commit that last
// changed it (treeHashAt) is in .turbo/ticket-verify-history.jsonl: that run already verified it.
//
// A `reused` result (a pass recorded earlier on an identical input digest) counts only if its
// digest still matches today's inputs, recomputed against the receipt's `base`.

import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join } from 'node:path';

import { commandsOf } from '../config.mjs';
import { ROOT } from '../root.mjs';
import {
  baseRef,
  lineCommit,
  readHistory,
  treeExclude,
  treeHash,
  treeHashAt,
} from '../tree.mjs';

const RECEIPT = join(ROOT, '.turbo', 'ticket-verify.json');

const approve = () => process.exit(0);
const block = (reason) => {
  process.stdout.write(JSON.stringify({ decision: 'block', reason }));
  process.exit(0);
};

// No base: measure from HEAD, so a tick in the working tree still counts; verify says what is wrong.
const baseOrHead = (name) => {
  try {
    return baseRef(name);
  } catch {
    return 'HEAD';
  }
};

let input = {};
try {
  input = JSON.parse(readFileSync(0, 'utf8') || '{}');
} catch {
  /* invoked outside a hook, or no stdin: fall through and check anyway */
}

// A blocked stop re-invokes the agent, which stops again. Never block twice.
if (input.stop_hook_active) approve();

const sh = (cmd) =>
  execSync(cmd, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });

// The config is loaded inside a try, so a missing, throwing or invalid gate.config.mjs can never
// crash the hook to exit 1, which Claude Code reads as "proceed". Without a usable config the hook
// cannot know which files are the DoD, so it falls back to a conservative scan: any newly added
// `- [x]` line in a markdown file (diff against the base, or an untracked file) exits 2.
const TICK_ADDED = /^\+\s*- \[x\]/i;
const TICK_ANY = /^\s*- \[x\]/im;
function failClosed(err) {
  let ticked = [];
  try {
    const diff = sh(`git diff ${baseOrHead()} -- '*.md'`)
      .split('\n')
      .filter((l) => TICK_ADDED.test(l));
    const fresh = sh("git ls-files --others --exclude-standard -- '*.md'")
      .split('\n')
      .filter(Boolean)
      .filter((f) => {
        try {
          return TICK_ANY.test(readFileSync(join(ROOT, f), 'utf8'));
        } catch {
          return false;
        }
      });
    ticked = [...diff.map((l) => l.slice(1).trim()), ...fresh];
  } catch {
    approve(); // git unavailable: never block on infrastructure
  }
  if (ticked.length === 0) approve();
  process.stderr.write(
    `ticket-gate: gate.config.mjs is unusable (${err.message}), so the DoD cannot be checked, ` +
      `and ${ticked.length} DoD checkbox(es) were ticked on this branch.\n` +
      'Fix gate.config.mjs (the error above names the problem) and run `ticket-gate verify`, or untick the box(es).\n',
  );
  process.exit(2);
}

let GATE;
let step;
try {
  const { loadGateConfig } = await import('../config.mjs');
  GATE = await loadGateConfig();
  step = await import('../digest.mjs');
} catch (err) {
  failClosed(err);
}
if (!GATE.dod) approve();
const { VERIFIED_STATUSES, stepDigest } = step;
const CMD = commandsOf(GATE); // the commands a message tells the agent to run (gate.config.mjs `commands`)
// "outside <dirs>": the paths `.ticket-gate/tree.json` leaves out of the tree hash.
const OUTSIDE = treeExclude().length
  ? ` outside ${treeExclude().join(', ')}`
  : '';
const dodGlobs = GATE.dod.files.map((g) => `':(glob)${g}'`).join(' ');

const tickedLines = (text) =>
  text.split('\n').flatMap((raw, i) => {
    const l = raw.trim();
    return /^- \[x\]/i.test(l)
      ? [{ line: i + 1, text: l.replace(/^- \[x\]\s*/i, '') }]
      : [];
  });

const ticks = []; // { file, line, text }
let base = 'HEAD';
try {
  base = baseOrHead(GATE.base);
  const files = sh(`git ls-files -- ${dodGlobs}`).split('\n').filter(Boolean);
  const untracked = sh(
    `git ls-files --others --exclude-standard -- ${dodGlobs}`,
  )
    .split('\n')
    .filter(Boolean);
  const dodFiles = [...files, ...untracked];
  // A glob that matches no file would read no DoD at all: a silent open.
  if (dodFiles.length === 0) failClosed(new Error('dod.files matches no file'));
  for (const f of dodFiles) {
    let now = '';
    try {
      now = readFileSync(join(ROOT, f), 'utf8');
    } catch {
      continue; // deleted in the working tree
    }
    let before = '';
    try {
      before = sh(`git show ${base}:${f}`);
    } catch {
      /* file is new on this branch: every tick in it is new */
    }
    const wasTicked = new Set(tickedLines(before).map((t) => t.text));
    for (const { line, text } of tickedLines(now))
      if (!wasTicked.has(text)) ticks.push({ file: f, line, text });
  }
} catch {
  approve(); // not a git repo, or git unavailable: never block on infrastructure
}

if (ticks.length === 0) approve();

// A tick committed on a tree that an earlier green verify run hashed is settled. Every error here
// leaves the tick unsettled (never approve on a failure).
function settle(ticks, base) {
  const hashes = new Set(readHistory().map((e) => e.treeHash));
  if (hashes.size === 0 || base === 'HEAD') return ticks;
  const hashAt = new Map();
  return ticks.filter((t) => {
    const commit = lineCommit(t.file, t.line);
    if (commit === null) return true;
    if (!hashAt.has(commit)) hashAt.set(commit, treeHashAt(commit, base));
    return !hashes.has(hashAt.get(commit));
  });
}
let unsettled;
try {
  unsettled = settle(ticks, base);
} catch {
  unsettled = ticks;
}
if (unsettled.length === 0) approve();
const ticked =
  `${unsettled.length} DoD checkbox(es) were ticked on this branch:\n` +
  unsettled.map((t) => `  ${t.file}: ${t.text}`).join('\n');

let receipt;
try {
  receipt = JSON.parse(readFileSync(RECEIPT, 'utf8'));
} catch {
  block(
    `${ticked}\n\n` +
      `No verification receipt exists. Run \`${CMD.verify}\` and keep the box(es) ticked only if it is green; ` +
      'otherwise untick them.',
  );
}

if (receipt.moved?.length) {
  block(
    `${ticked}\n\n` +
      `The last \`${CMD.verify}\` run verified no single tree: ${receipt.moved.slice(0, 5).join(', ')} changed while it ran. ` +
      `Re-run \`${CMD.verify}\`.`,
  );
}

let hashNow = null;
try {
  hashNow = treeHash(base);
} catch {
  /* unreadable tree: null matches no receipt */
}
if (receipt.treeHash !== hashNow) {
  block(
    `${ticked}\n\n` +
      `The verification receipt is stale: it was written at ${receipt.ranAt}, and the branch ` +
      `has changed since: a changed, added, deleted or re-moded file${OUTSIDE}, or a newer base merged in. ` +
      'Committing or staging alone does not do this. Whatever changed last was never verified.\n\n' +
      `Re-run \`${CMD.verify}\`.`,
  );
}

const notVerified = (receipt.results ?? []).filter(
  (r) => !VERIFIED_STATUSES.includes(r.status),
);
if (!receipt.ok || notVerified.length) {
  block(
    `${ticked}\n\n` +
      `The last \`${CMD.verify}\` run did not verify every required step:\n` +
      notVerified
        .map((r) => `  [${r.status.toUpperCase()}] ${r.cmd}: ${r.summary}`)
        .join('\n') +
      '\n\nA skipped step is not a passed step: run it (install the stack or tool it needs), ' +
      'or untick the box(es).',
  );
}

// A reused result is a pass on identical inputs: prove they are still identical.
const sameInputs = (r) =>
  stepDigest(r.id, r.cmd, { base: receipt.base }) === r.digest;
for (const r of (receipt.results ?? []).filter((x) => x.status === 'reused')) {
  let match = false;
  try {
    match =
      typeof r.digest === 'string' &&
      typeof receipt.base === 'string' &&
      sameInputs(r);
  } catch {
    /* git or digest failure: never approve on it */
  }
  if (!match) {
    block(
      `${ticked}\n\n` +
        `reused step ${r.id} no longer matches its inputs (an env file or a tool version changed): re-run \`${CMD.verify}\``,
    );
  }
}

approve();
