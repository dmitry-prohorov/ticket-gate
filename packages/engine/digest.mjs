// What a step's result depends on, so a green result can be
// reused when none of it changed.
//
// stepDigest(id, cmd) is sha256 over: the step id, its command, the full base
// sha, the node version, every
// gitignored .env* file (path and blob id) and every changed path from
// treeEntries(base) that is NOT denied for that step. Deny-lists, never
// allow-lists: a path nobody listed is an input of every step.
//
// Dependency-free Node ESM: ticket-gate.mjs imports this file, and a gate must
// stay cheap and must never write anything.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { GATE } from './project.mjs';
import { ROOT } from './root.mjs';
import { baseRef, treeEntries } from './tree.mjs';

/** The one rule for "this step counts as verified": verify-ticket and ticket-gate both read it. */
export const VERIFIED_STATUSES = Object.freeze(['pass', 'human', 'reused']);

// Per-step reuse (reusable, deny-list) is declared on each step in gate.config.mjs.
// A deny entry ending `/` is a path prefix, `*.md` any path ending `.md`,
// `a/**/*.x` a path under `a/` ending `.x`. A human step has no entry.
export const STEP_INPUTS = Object.freeze(
  Object.fromEntries(
    GATE.steps
      .filter((s) => !s.human)
      .map((s) => [
        s.id,
        { reusable: s.reuse !== false, deny: s.reuse ? s.reuse.deny : [] },
      ]),
  ),
);

const matches = (pattern, path) => {
  const deep = pattern.indexOf('**/');
  if (deep >= 0)
    return (
      path.startsWith(pattern.slice(0, deep)) &&
      path.endsWith(pattern.slice(deep + 3).replace(/^\*/, ''))
    );
  if (pattern.endsWith('/')) return path.startsWith(pattern);
  if (pattern.startsWith('*')) return path.endsWith(pattern.slice(1));
  return path === pattern;
};

/** True iff `path` cannot affect step `id`. An unknown id denies nothing. */
export const isDenied = (id, path) =>
  (STEP_INPUTS[id]?.deny ?? []).some((d) => matches(d, path));

const gitOut = (args) =>
  execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

const blobId = (bytes) =>
  createHash('sha1')
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest('hex');

// Ignored directories (node_modules/, .turbo/) collapse to one entry and are
// never walked. A deleted env file simply drops out, which moves the digest.
function envFiles() {
  return gitOut([
    'ls-files',
    '-z',
    '--others',
    '--ignored',
    '--exclude-standard',
    '--directory',
  ])
    .split('\0')
    .filter(Boolean)
    .filter(
      (p) =>
        !p.endsWith('/') &&
        basename(p).startsWith('.env') &&
        !p.split('/').includes('node_modules'),
    )
    .sort()
    .map((p) => [p, blobId(readFileSync(join(ROOT, p)))]);
}

/**
 * One read of the tree for many digests: the full base sha, the node version, the env files and
 * treeEntries(base).
 */
export function inputState({ base, versions } = {}) {
  const sha = gitOut(['rev-parse', base ?? baseRef(GATE.base)]).trim();
  return {
    base: sha,
    versions: versions ?? { node: process.version },
    // A pack upgrade changes how a step's command or selector behaves: it re-runs every reusable step.
    packs: (GATE.packs ?? []).map((p) => `${p.name}@${p.version}`),
    env: envFiles(),
    entries: treeEntries(sha),
  };
}

/** sha256 hex of everything step `id` running `cmd` depends on (see the header). */
export function stepDigest(id, cmd, { base, versions, state } = {}) {
  if (!(id in STEP_INPUTS)) throw new Error(`stepDigest: unknown step ${id}`);
  const s = state ?? inputState({ base, versions });
  const h = createHash('sha256');
  const add = (line) => h.update(`${line}\n`);
  add(id);
  add(cmd);
  add(s.base);
  add(`node ${s.versions.node}`);
  for (const pack of s.packs ?? []) add(`pack ${pack}`);
  for (const [p, blob] of s.env) add(`${p}\0${blob}`);
  s.entries
    .filter(([p]) => !isDenied(id, p))
    .forEach(([p, state]) => add(`${p}\0${state}`));
  return h.digest('hex');
}

/**
 * sha256 hex of what one unit of a `units` step depends on: the step id, the unit id, the base,
 * node, the env files, gate.config.mjs and the changed paths in `inputs` (the ones that select it).
 */
export function unitDigest(stepId, unitId, inputs, { base, versions, state } = {}) {
  const s = state ?? inputState({ base, versions });
  const h = createHash('sha256');
  const add = (line) => h.update(`${line}\n`);
  add('unit');
  add(stepId);
  add(unitId);
  add(s.base);
  add(`node ${s.versions.node}`);
  for (const pack of s.packs ?? []) add(`pack ${pack}`);
  for (const [p, blob] of s.env) add(`${p}\0${blob}`);
  s.entries
    .filter(([p]) => p === 'gate.config.mjs' || inputs.includes(p))
    .forEach(([p, state]) => add(`${p}\0${state}`));
  return h.digest('hex');
}
