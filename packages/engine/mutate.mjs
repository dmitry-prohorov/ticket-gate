// `ticket-gate mutate`: does the test catch the defect it was written for?
//
// A mutation is a small defect kept beside the project: replace `find` with `replace` in `file`,
// and `test` must go red. Each is applied to the working tree, its test is run, and the file is put
// back. It covers what a generated-mutant tool (`ticket-gate score`) does not reach: UI, SQL,
// end-to-end specs, scripts.
//
// Every `.json` file under `<mutations.dir>` holds { "<id>": { file, find, replace, test, testFile? } }. `find` must
// occur once in the file (white space may differ), so an entry cannot silently miss its line. Other
// fields are the project's own. `testFile` is only needed when `test` does not name the file.
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { commandsOf, globRe } from './config.mjs';
import { gateLock, isAlive } from './lock.mjs';
import { ROOT, commandEnv } from './root.mjs';
import { firstError } from './summary.mjs';
import { baseRef, changedPaths, explicitBase } from './tree.mjs';

const JOURNAL = join(ROOT, '.turbo', 'mutation-applied.json');
const LOG = join(ROOT, '.turbo', 'mutate.log');
const NEAR = 3; // a diff hunk within this many lines of `find` selects the entry
const FIELDS = ['file', 'find', 'replace', 'test'];
export const USAGE = 'usage: ticket-gate mutate <id>... | --changed[=REF] | --all   [--check]';

const read = (path) => readFileSync(join(ROOT, path), 'utf8');

/**
 * Puts back a file that a killed `mutate` left with its defect in. The journal names the file, its
 * bytes and the process; a file edited since is left alone. Returns the line to print, or null.
 */
export function restoreLeftover() {
  if (!existsSync(JOURNAL)) return null;
  const { pid, file, before, after } = JSON.parse(readFileSync(JOURNAL, 'utf8'));
  if (pid !== process.pid && isAlive(pid))
    throw new Error(`ticket-gate mutate is running (pid ${pid}) and ${file} holds a mutation: wait for it to finish`);
  const now = existsSync(join(ROOT, file)) ? read(file) : null;
  if (now === after) writeFileSync(join(ROOT, file), before);
  rmSync(JOURNAL);
  return now === after || now === before
    ? `${file}: put back after an interrupted mutate`
    : `${file}: an interrupted mutate left a mutation here and the file was edited since; look at it`;
}

/** { id: entry } of every registry file; an id used twice throws. */
export function readRegistry(dir) {
  const out = new Map();
  const names = readdirSync(join(ROOT, dir), { recursive: true }).map((n) => n.split('\\').join('/'));
  for (const name of names.filter((n) => /(^|\/)[^./][^/]*\.json$/.test(n)).sort()) {
    let entries;
    try {
      entries = JSON.parse(read(join(dir, name)));
    } catch (e) {
      throw new Error(`${dir}/${name}: ${e.message}`);
    }
    for (const [id, entry] of Object.entries(entries)) {
      if (out.has(id)) throw new Error(`${dir}/${name}: ${id} is also in ${out.get(id).source}`);
      out.set(id, { ...entry, source: `${dir}/${name}` });
    }
  }
  return out;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Where `find` sits in `text`: { start, end } or { problem }. */
export function locate(text, find) {
  const words = find.trim().split(/\s+/).map(escapeRe).join('\\s+');
  const hits = [...text.matchAll(new RegExp(words, 'g'))];
  if (hits.length !== 1) return { problem: hits.length ? `find occurs ${hits.length} times` : 'find does not occur' };
  return { start: hits[0].index, end: hits[0].index + hits[0][0].length };
}

/** Why an entry cannot be applied to the tree as it is, or null. */
function problemOf(entry) {
  const missing = FIELDS.filter((k) => typeof entry[k] !== 'string' || (k !== 'replace' && !entry[k].trim()));
  if (missing.length) return `needs ${missing.join(', ')}`;
  for (const path of [entry.file, entry.testFile])
    if (path && !existsSync(join(ROOT, path))) return `${path} does not exist`;
  const { problem } = locate(read(entry.file), entry.find);
  return problem ? `${problem} in ${entry.file}` : null;
}

/**
 * The lines [{ from, to }] of the tests that a name filter in `cmd` selects (`-t 'adds'`, `-g`, `--grep=`,
 * `--test-name-pattern=`): from the line that holds the name to the next line indented no deeper that opens
 * something. [] when `cmd` has no filter or the file does not hold its text, so the whole file counts.
 */
export function testBlocks(text, cmd) {
  const name = /\s(?:-t|-g|--grep|--testNamePattern|--test-name-pattern)[\s=]+(?:'([^']+)'|"([^"]+)")/.exec(cmd);
  const wanted = (name?.[1] ?? name?.[2] ?? '').replace(/^\^/, '').trim();
  if (!wanted) return [];
  const lines = text.split('\n');
  const indent = (line) => line.search(/\S/);
  return lines.flatMap((line, i) => {
    if (!line.includes(wanted) || /^\s*(\/\/|\*)/.test(line)) return [];
    // The name may sit on its own line, below the `test(` that opens it.
    const open = /^\s*['"`]/.test(line) ? i - 1 : i;
    const next = lines.findIndex((l, j) => j > i && /^\s*[a-z]/i.test(l) && indent(l) <= indent(lines[open]));
    return [{ from: open + 1, to: next < 0 ? lines.length : next }];
  });
}

/** The ids whose code, test or entry this branch changed since `base`. */
function changedIds(registry, base) {
  const git = (...args) =>
    execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  const atBase = new Map();
  const before = (path) => {
    if (!atBase.has(path)) {
      let text = null;
      try {
        text = git('show', `${base}:${path}`);
      } catch {
        /* new on this branch */
      }
      atBase.set(path, text);
    }
    return atBase.get(path);
  };
  const changed = new Set(changedPaths(base));
  const hunks = new Map();
  const hunksOf = (path) => {
    if (!hunks.has(path))
      hunks.set(
        path,
        [...git('diff', '-U0', base, '--', path).matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)].map(([, at, n]) => ({
          from: Number(at),
          to: Number(at) + Math.max(Number(n ?? 1) - 1, 0),
        })),
      );
    return hunks.get(path);
  };
  const isTest = (e) => (path) =>
    path === e.testFile || String(e.test).split(/[\s'"]+/).some((w) => w.includes('.') && `/${path}`.endsWith(`/${w.replace(/^\.\//, '')}`));
  const testTouched = (e) => (path) => {
    if (!isTest(e)(path) || !existsSync(join(ROOT, path))) return isTest(e)(path);
    const blocks = testBlocks(read(path), e.test);
    return !blocks.length || before(path) === null || hunksOf(path).some((h) => blocks.some((b) => h.from <= b.to && h.to >= b.from));
  };
  const touched = ([id, e]) => {
    if ([...changed].some(testTouched(e))) return true;
    if (changed.has(e.source)) {
      const { source, ...now } = e;
      const old = before(source) && JSON.parse(before(source))[id];
      if (JSON.stringify(old) !== JSON.stringify(now)) return true;
    }
    if (!changed.has(e.file)) return false;
    if (before(e.file) === null || problemOf(e)) return true;
    const text = read(e.file);
    const { start, end } = locate(text, e.find);
    const lineAt = (i) => text.slice(0, i).split('\n').length;
    return hunksOf(e.file).some((h) => h.from <= lineAt(end) + NEAR && h.to >= lineAt(start) - NEAR);
  };
  return [...registry].filter(touched).map(([id]) => id);
}

let running = null;
const killRunning = () => {
  try {
    if (running) process.kill(-running, 'SIGKILL');
  } catch {
    /* already gone */
  }
};

/** Runs `cmd` in its own process group, output to the log: { ok, timedOut, out }. */
function sh(cmd, limitS) {
  const log = openSync(LOG, 'w');
  return new Promise((done) => {
    const child = spawn('bash', ['-c', cmd], { cwd: ROOT, env: commandEnv(), detached: true, stdio: ['ignore', log, log] });
    running = child.pid;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killRunning();
    }, limitS * 1000);
    child.on('close', (code) => {
      clearTimeout(timer);
      running = null;
      closeSync(log);
      done({ ok: code === 0, timedOut, out: readFileSync(LOG, 'utf8') });
    });
  });
}

function apply(entry) {
  const before = read(entry.file);
  const { start, end } = locate(before, entry.find);
  const after = before.slice(0, start) + entry.replace + before.slice(end);
  if (after === before) throw new Error('replace equals find');
  writeFileSync(JOURNAL, JSON.stringify({ pid: process.pid, file: entry.file, before, after }));
  writeFileSync(join(ROOT, entry.file), after);
}

/**
 * Runs `entries` ([id, entry]), those that share a `rebuild` command together: rebuild, prove each
 * test green on the clean tree, then per mutation apply, rebuild, test and put back. Returns the ids
 * that were not killed.
 */
async function runAll(entries, { rebuild, limitS }, say) {
  const failed = [];
  const groups = Map.groupBy(entries, ([, e]) => rebuild.find((r) => r.files.some((g) => globRe(g).test(e.file)))?.cmd ?? '');
  for (const [build, group] of groups) {
    const rebuilt = async () => {
      const r = build ? await sh(build, limitS) : { ok: true };
      if (!r.ok) throw new Error(`\`${build}\` failed: ${firstError(r.out)}`);
    };
    await rebuilt();
    const green = new Map();
    for (const [, { test }] of group) if (!green.has(test)) green.set(test, await sh(test, limitS));
    for (const [id, entry] of group) {
      const clean = green.get(entry.test);
      let line;
      if (!clean.ok) line = `ERROR     ${id}: its test is not green without the mutation: ${clean.timedOut ? `over ${limitS} s` : firstError(clean.out)}`;
      else {
        try {
          apply(entry);
          await rebuilt();
          const r = await sh(entry.test, limitS);
          if (r.timedOut) line = `ERROR     ${id}: the test ran over ${limitS} s`;
          else if (r.ok) line = `SURVIVED  ${id}: \`${entry.test}\` stays green with the defect in ${entry.file} (or it selects no test)`;
          else say(`killed    ${id}: ${firstError(r.out)}`);
        } catch (e) {
          line = `ERROR     ${id}: ${e.message}`;
        } finally {
          restoreLeftover();
        }
      }
      if (line) {
        failed.push(id);
        say(line);
      }
    }
    await rebuilt();
  }
  return failed;
}

export async function main(args, gate, { say = console.log, warn = console.error } = {}) {
  const config = gate.mutations;
  if (!config) return (warn('mutate: add mutations: { dir } to gate.config.mjs'), 2);
  const ids = args.filter((a) => !a.startsWith('--'));
  const changed = args.find((a) => /^--changed(=.+)?$/.test(a));
  const check = args.includes('--check');
  const all = args.includes('--all') || (check && !changed && ids.length === 0);
  const stray = args.find((a) => a.startsWith('--') && a !== changed && !['--check', '--all'].includes(a));
  if (stray || [ids.length > 0, changed, all].filter(Boolean).length !== 1)
    return (warn(stray ? `mutate: unknown flag ${stray}\n${USAGE}` : USAGE), 2);

  mkdirSync(join(ROOT, '.turbo'), { recursive: true });
  const left = restoreLeftover();
  if (left) warn(`mutate: ${left}`);
  const registry = readRegistry(config.dir);
  const matches = (want) => [...registry.keys()].filter((id) => id === want || id.startsWith(`${want}/`));
  const unknown = ids.filter((id) => matches(id).length === 0);
  if (unknown.length) return (warn(`mutate: no mutation ${unknown.join(', ')} in ${config.dir}`), 2);
  let picked = all ? [...registry.keys()] : ids.flatMap(matches);
  if (changed) {
    const ref = changed.slice('--changed='.length);
    picked = changedIds(registry, ref ? explicitBase(ref) : baseRef(gate.base));
    const later = config.defer ? picked.filter((id) => config.defer.test(registry.get(id).test)) : [];
    if (later.length) say(`mutate: ${later.length} left to --all by mutations.defer: ${later.join(', ')}`);
    picked = picked.filter((id) => !later.includes(id));
  }
  const entries = [...new Set(picked)].map((id) => [id, registry.get(id)]);
  const broken = entries.flatMap(([id, e]) => (problemOf(e) ? [`${id} (${e.source}): ${problemOf(e)}`] : []));
  if (broken.length) {
    warn(`mutate: ${broken.length} mutation(s) no longer apply; aim each at the code as it is now, or delete it:`);
    broken.forEach((b) => warn(`  ${b}`));
    return 1;
  }
  if (check || entries.length === 0) return (say(`mutate: ${entries.length} mutation(s) selected, all apply`), 0);

  const stop = () => {
    killRunning();
    restoreLeftover();
    process.exit(130);
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const lock = config.lock ? gateLock({ commands: commandsOf(gate), owner: 'mutate' }) : null;
  const got = lock?.acquire();
  if (got?.ok === false) return (warn(`mutate: ${got.summary}`), 1);
  signals.forEach((s) => process.on(s, stop));
  try {
    const failed = await runAll(entries, config, say);
    say(`mutate: ${entries.length - failed.length} of ${entries.length} killed${failed.length ? `; sharpen the test of ${failed.join(', ')}` : ''}`);
    return failed.length ? 1 : 0;
  } catch (e) {
    warn(`mutate: ${e.message}`);
    return 1;
  } finally {
    lock?.release();
    signals.forEach((s) => process.off(s, stop));
  }
}
