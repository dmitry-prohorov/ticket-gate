// Validates and freezes gate.config.mjs. Dependency-free; a bad config throws
// Error('gate.config: <where>: <what>'). Fix the named key in gate.config.mjs and rerun.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { packCommandsOf } from './commands-config.mjs';
import { ROOT } from './root.mjs';
import { scoreOf, validateScore } from './score-config.mjs';

export const GATE_KEYS = Object.freeze([
  'steps',
  'stacks',
  'stopOnRedBefore',
  'reviewMap',
  'dod',
  'pushGuard',
  'base',
  'packs',
  'ratchets',
  'stackHint',
  'commands',
  'score',
  'mutations',
]);

/**
 * The commands the engine's messages tell a reader to run. A project whose runner differs (a
 * package.json script, a wrapper) sets `commands` in gate.config.mjs; a key left out keeps the
 * engine's own CLI name. `verify` is a command prefix: a message appends arguments.
 */
export const DEFAULT_COMMANDS = Object.freeze({
  verify: 'ticket-gate verify',
});

/** The effective commands of a gate (a defined one, a plain object or undefined): defaults filled in. */
export const commandsOf = (gate) => ({
  ...DEFAULT_COMMANDS,
  ...(gate?.commands ?? {}),
});

const COMMAND_KEYS = Object.keys(DEFAULT_COMMANDS);

const DEFAULT_PROTECTED = ['main', 'master'];

const TIERS = ['HUMAN', 'GATED', 'MACHINE'];
const BRANCH_NAME = /^[A-Za-z0-9._/-]+$/;

// A step run under FORCE_COLOR (set by `node --test` in a terminal) colours its output.
const ANSI = /\x1b\[[0-9;]*m/g;

const outLines = (out) =>
  out
    .split('\n')
    .map((l) => l.replace(ANSI, '').trim())
    .filter(Boolean);

export function pick(out, patterns) {
  const lines = outLines(out);
  for (const re of patterns) {
    const hits = lines.filter((l) => re.test(l));
    if (hits.length) return hits[hits.length - 1];
  }
  return null;
}

/** turbo prints one "Tasks:" line per sub-command; a false green hides in the ones you drop. */
export function allTasksLines(out) {
  const hits = outLines(out).filter((l) => /^Tasks:/.test(l));
  return hits.length ? hits.join(' | ') : null;
}

const lastLine = (out) => {
  const lines = outLines(out);
  return lines.length ? lines[lines.length - 1] : null;
};

/**
 * A step with its defaults filled in: why, summary (the last output line), limitS 600, and
 * `reuse: false` (a step reuses only when its author says so). `summary: { pick: [RegExp] }` is
 * sugar for pick(). defineGate applies this to every step, so calling it is optional.
 */
export function step(spec) {
  const summary = spec.summary?.pick
    ? (out) => pick(out, spec.summary.pick)
    : spec.summary;
  return {
    why: 'selected by when',
    summary: (out) => lastLine(out) ?? 'passed',
    ...spec,
    ...(spec.human ? {} : { reuse: spec.reuse ?? false, limitS: spec.limitS ?? 600 }),
    ...(summary ? { summary } : {}),
  };
}

const escapeRe = (c) => c.replace(/[.+^$()|[\]\\]/g, '\\$&');

/**
 * A glob as a RegExp over the whole path: `**` crosses `/` (`**` + `/` also matches no
 * directory), `*` and `?` stay inside one segment, `{a,b}` is an alternation.
 */
export function globRe(glob) {
  let out = '';
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        out += '(?:.*/)?';
        i += 2;
      } else {
        out += '.*';
        i += 1;
      }
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else if (c === '{') {
      depth += 1;
      out += '(?:';
    } else if (c === '}' && depth > 0) {
      depth -= 1;
      out += ')';
    } else if (c === ',' && depth > 0) out += '|';
    else out += escapeRe(c);
  }
  return new RegExp(`^${out}$`);
}

const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);

const isGlobList = (v) =>
  Array.isArray(v) && v.every((g) => typeof g === 'string' && g);

function fail(where, what) {
  throw new Error(`gate.config: ${where}: ${what}`);
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

export function defineGate(config) {
  if (!config || typeof config !== 'object')
    fail('config', 'must be an object');
  for (const key of Object.keys(config)) {
    if (!GATE_KEYS.includes(key)) fail(key, 'unknown key');
  }
  const stacks = config.stacks ?? {};
  if (config.steps !== undefined && !Array.isArray(config.steps)) fail('steps', 'must be an array');

  const seen = new Set();
  (config.steps ?? []).forEach((s, i) => {
    const at = `steps[${i}]${s && s.id ? ` (${s.id})` : ''}`;
    if (!s || typeof s.id !== 'string' || !s.id)
      fail(at, 'id must be a non-empty string');
    if (seen.has(s.id)) fail(at, `duplicate step id "${s.id}"`);
    seen.add(s.id);
  });
  const steps = (config.steps ?? []).map(step);

  steps.forEach((s, i) => {
    const at = `steps[${i}] (${s.id})`;
    // prettier-ignore
    if (!(typeof s.when === 'boolean' || typeof s.when === 'function' || isGlobList(s.when))) fail(at, 'when must be a boolean, a glob list or a function');
    if (typeof s.cmd !== 'string' && typeof s.cmd !== 'function')
      fail(at, 'cmd must be a string or function');
    if (typeof s.why !== 'string') fail(at, 'why must be a string');
    if (typeof s.summary !== 'function') fail(at, 'summary must be a function');
    if (!s.human && !(Number.isInteger(s.limitS) && s.limitS > 0))
      fail(at, 'limitS must be a positive integer');
    if (!s.human && s.reuse !== false && !Array.isArray(s.reuse?.deny))
      fail(at, 'reuse must be false or { deny: [...] }');
    if (s.human && (s.reuse !== undefined || s.limitS !== undefined))
      fail(at, 'a human step has no reuse or limitS');
    if (s.writes !== undefined && (s.human || !isGlobList(s.writes)))
      fail(at, 'writes must be a glob list of the files the step generates');
    if (s.stack !== undefined && !Object.hasOwn(stacks, s.stack))
      fail(at, `unknown stack "${s.stack}"`);
    // prettier-ignore
    if (s.units !== undefined && (typeof s.units?.select !== 'function' || typeof s.units?.cmd !== 'function')) fail(at, 'units needs select(ctx) and cmd(units)');
    if (s.units?.results !== undefined && typeof s.units.results !== 'function')
      fail(at, 'units.results must be a function of { sel } returning [{ id, status }]');
  });

  const known = (where, id) => {
    if (!seen.has(id)) fail(where, `unknown step id "${id}"`);
  };
  for (const [name, stack] of Object.entries(stacks)) {
    const at = `stacks.${name}`;
    if (stack.lock !== undefined && typeof stack.lock?.path !== 'string')
      fail(`${at}.lock`, 'must be { path: string }');
    if (stack.lock !== undefined && typeof stack.health !== 'function')
      fail(`${at}.lock`, 'needs a function health: the lock is taken at the `<stack>:health` step');
    if (typeof stack.health === 'function') {
      // planned as the step `<id>:health`
    } else if (stack.health) known(`${at}.health.step`, stack.health.step);
    if (stack.reset) {
      known(`${at}.reset.step`, stack.reset.step);
      for (const id of stack.reset.satisfiedBy ?? [])
        known(`${at}.reset.satisfiedBy`, id);
      for (const id of stack.reset.before ?? [])
        known(`${at}.reset.before`, id);
    }
  }
  const stops = config.stopOnRedBefore;
  if (stops !== undefined && typeof stops !== 'string' && !Array.isArray(stops))
    fail('stopOnRedBefore', 'must be a step id or an array of step ids');
  for (const id of [].concat(stops ?? [])) known('stopOnRedBefore', id);

  validateServices(stacks, seen);
  if (config.reviewMap !== undefined && !isObject(config.reviewMap))
    fail('reviewMap', 'must be an object');
  const reviewMap = {
    rules: [],
    sizeExcluded: [],
    humanLines: [],
    warn: 800,
    ...config.reviewMap,
  };
  validateReviewMap(reviewMap);
  if (config.dod !== undefined) validateDod(config.dod);
  if (config.pushGuard !== undefined) validatePushGuard(config.pushGuard);
  const packs = config.packs ?? [];
  validatePacks(packs);
  if (config.base !== undefined && !BRANCH_NAME.test(String(config.base)))
    fail('base', 'must be a git ref ([A-Za-z0-9._/-])');
  validateRatchets(config.ratchets);
  validateHooks(config);
  validateCommands(config.commands);
  if (config.score !== undefined) validateScore(config.score, fail);
  if (config.mutations !== undefined) validateMutations(config.mutations);

  return deepFreeze({
    ...config,
    steps,
    stacks,
    reviewMap,
    pushGuard: config.pushGuard ?? { protected: [...DEFAULT_PROTECTED] },
    commands: commandsOf(config),
    packs,
    packCommands: packCommandsOf(config, fail),
    ...(config.score !== undefined ? { score: scoreOf(config.score) } : {}),
    ...(config.mutations !== undefined ? { mutations: { rebuild: [], limitS: 300, ...config.mutations } } : {}),
  });
}

// stackHint(stepId): the command that diagnoses a red stack step.
function validateHooks(config) {
  if (config.stackHint !== undefined && typeof config.stackHint !== 'function')
    fail('stackHint', 'must be a function of a step id');
}

function validateCommands(commands) {
  if (commands === undefined) return;
  if (!isObject(commands)) fail('commands', 'must be an object');
  for (const [k, v] of Object.entries(commands)) {
    if (!COMMAND_KEYS.includes(k))
      fail(`commands.${k}`, `unknown key (known: ${COMMAND_KEYS.join(', ')})`);
    if (typeof v !== 'string' || !v.trim() || /[\r\n]/.test(v))
      fail(`commands.${k}`, 'must be a non-empty single-line command string');
  }
}

function validatePacks(packs) {
  if (!Array.isArray(packs)) fail('packs', 'must be an array');
  packs.forEach((p, i) => {
    const at = `packs[${i}]`;
    // prettier-ignore
    if (typeof p?.name !== 'string' || typeof p?.version !== 'string') fail(at, 'a pack needs a string name and version');
  });
}

function validateRatchets(ratchets) {
  if (ratchets === undefined) return;
  if (!isObject(ratchets)) fail('ratchets', 'must be an object');
  for (const [name, entry] of Object.entries(ratchets)) {
    const at = `ratchets.${name}`;
    if (!/^[a-z][a-z0-9-]*$/.test(name))
      fail(at, 'name must match /^[a-z][a-z0-9-]*$/');
    if (!isObject(entry)) fail(at, 'must be an object');
    if (typeof entry.check !== 'function')
      throw new Error(`gate.config: ${at}.check must be a function`);
    if (entry.baseline !== undefined && typeof entry.baseline !== 'string')
      fail(`${at}.baseline`, 'must be a string');
  }
}

const MUTATION_KEYS = ['dir', 'rebuild', 'limitS', 'defer', 'lock'];

function validateMutations(m) {
  if (!isObject(m) || typeof m.dir !== 'string' || !m.dir) fail('mutations', 'must be { dir: string }');
  for (const k of Object.keys(m))
    if (!MUTATION_KEYS.includes(k)) fail(`mutations.${k}`, `unknown key (known: ${MUTATION_KEYS.join(', ')})`);
  const rebuildOk = (r) => isGlobList(r?.files) && typeof r.cmd === 'string' && r.cmd;
  if (m.rebuild !== undefined && !(Array.isArray(m.rebuild) && m.rebuild.every(rebuildOk)))
    fail('mutations.rebuild', 'must be [{ files: globs, cmd: string }]');
  if (m.limitS !== undefined && !(Number.isInteger(m.limitS) && m.limitS > 0))
    fail('mutations.limitS', 'must be a positive integer (seconds)');
  if (m.defer !== undefined && !(m.defer instanceof RegExp)) fail('mutations.defer', 'must be a RegExp over `test`');
  if (m.lock !== undefined && typeof m.lock !== 'boolean') fail('mutations.lock', 'must be true or false');
}

function validateServices(stacks, stepIds) {
  for (const [name, stack] of Object.entries(stacks)) {
    if (stack.services === undefined) continue;
    const at = `stacks.${name}.services`;
    if (!stack.services || typeof stack.services !== 'object')
      fail(at, 'must be an object of step id -> service names');
    for (const [id, list] of Object.entries(stack.services)) {
      if (!stepIds.has(id)) fail(`${at}.${id}`, `unknown step id "${id}"`);
      if (
        !Array.isArray(list) ||
        list.length === 0 ||
        !list.every((n) => typeof n === 'string' && n)
      )
        fail(`${at}.${id}`, 'must be a non-empty array of service names');
    }
  }
}

function validateReviewMap(rm) {
  if (!rm || typeof rm !== 'object') fail('reviewMap', 'must be an object');
  if (!Array.isArray(rm.rules)) fail('reviewMap.rules', 'must be an array');
  const ids = new Set();
  rm.rules.forEach((r, i) => {
    const at = `reviewMap.rules[${i}]${r && r.id ? ` (${r.id})` : ''}`;
    if (!r || typeof r.id !== 'string' || !r.id)
      fail(at, 'id must be a non-empty string');
    if (ids.has(r.id)) fail(at, `duplicate rule id "${r.id}"`);
    ids.add(r.id);
    if (!TIERS.includes(r.tier))
      fail(at, `tier must be one of ${TIERS.join(', ')}`);
    if (typeof r.reason !== 'string' && typeof r.reason !== 'function') fail(at, 'reason must be a string or a function of the file');
    if (typeof r.match !== 'function') fail(at, 'match must be a function');
  });
  if (!Array.isArray(rm.sizeExcluded))
    fail('reviewMap.sizeExcluded', 'must be an array of rule ids or globs');
  for (const id of rm.sizeExcluded)
    if (!/[/*]/.test(String(id)) && !ids.has(id))
      fail(
        'reviewMap.sizeExcluded',
        `"${id}" is not a rule id in reviewMap.rules`,
      );
  (rm.humanLines ?? []).forEach((h, i) => {
    const at = `reviewMap.humanLines[${i}]`;
    // prettier-ignore
    if (typeof h?.line !== 'string' || h.line === '' || !(typeof h.match === 'string' || h.match instanceof RegExp)) fail(at, 'humanLines need { match, line }');
  });
  if (!Number.isInteger(rm.warn) || rm.warn <= 0)
    fail('reviewMap.warn', 'must be a positive integer');
}

function validateDod(dod) {
  if (!dod || typeof dod !== 'object') fail('dod', 'must be an object');
  const { files } = dod;
  if (!Array.isArray(files) || files.length === 0)
    fail('dod.files', 'must be a non-empty array of globs');
  if (!files.every((g) => typeof g === 'string' && g))
    fail('dod.files', 'every glob must be a non-empty string');
}

function validatePushGuard(guard) {
  if (!guard || typeof guard !== 'object')
    fail('pushGuard', 'must be an object');
  const names = guard.protected;
  if (!Array.isArray(names)) fail('pushGuard.protected', 'must be an array');
  if (guard.protected.length === 0)
    fail(
      'pushGuard.protected',
      'must not be empty: an empty list allows a push to main',
    );
  for (const n of names)
    if (typeof n !== 'string' || !BRANCH_NAME.test(n))
      fail(
        'pushGuard.protected',
        `"${String(n)}" is not a branch name ([A-Za-z0-9._/-])`,
      );
}

/**
 * Import <root>/gate.config.mjs and validate its default export again, so a plain
 * object that never went through defineGate is still checked. Rejects with
 * Error('gate.config: ...') when the file is missing, throws, or is invalid; the
 * hooks that call it treat a rejection as "fail closed".
 */
export async function loadGateConfig(root = ROOT) {
  const file = join(root, 'gate.config.mjs');
  if (!existsSync(file))
    fail('gate.config.mjs', `not found at ${file}; restore it from git`);
  let mod;
  try {
    mod = await import(pathToFileURL(file).href);
  } catch (err) {
    fail('gate.config.mjs', `does not load: ${err?.message ?? err}`);
  }
  const exported = mod.default;
  if (!exported || typeof exported !== 'object')
    fail('gate.config.mjs', 'must default-export defineGate({...})');
  // packCommands is derived from packs by defineGate, so a frozen gate carries it back in.
  const { packCommands: _derived, ...config } = exported;
  if (!Array.isArray(config.steps) || config.steps.length === 0)
    fail('steps', 'missing or empty');
  return defineGate(config);
}
