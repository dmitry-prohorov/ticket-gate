// INFRA-45 CL-*: the engine CLI (tools/gate/bin/ticket-gate.mjs) in throwaway projects under
// os.tmpdir(); every case spawns the bin so the exit status is the one a script sees.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const GATE = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = join(GATE, '..', '..');
const BIN = join(GATE, 'bin', 'ticket-gate.mjs');
const CONFIG_URL = pathToFileURL(join(GATE, 'config.mjs')).href;
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const put = (dir, f, body) => {
  mkdirSync(dirname(join(dir, f)), { recursive: true });
  writeFileSync(join(dir, f), body);
};

/** A project dir whose gate.config.mjs is `defineGate({ ...body })`. */
function project(body = '', extra = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gate-cli-')));
  dirs.push(dir);
  put(
    dir,
    'gate.config.mjs',
    `import { defineGate } from ${JSON.stringify(CONFIG_URL)};\nexport default defineGate({ steps: [], ${body} });\n`,
  );
  for (const [f, text] of Object.entries(extra)) put(dir, f, text);
  return dir;
}
const bin = (cwd, args, input = '') =>
  spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    input,
    encoding: 'utf8',
  });

test('CL-1 usage: --help exits 0, no command exits 2, an unknown command exits 2 on stderr', () => {
  const help = bin(REPO, ['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /usage: ticket-gate <command>/);
  const none = bin(REPO, []);
  assert.equal(none.status, 2);
  assert.match(none.stdout, /usage: ticket-gate/);
  for (const cmd of ['analyze', 'sync', 'skills', 'bogus']) {
    const r = bin(REPO, [cmd]);
    assert.equal(r.status, 2, cmd);
    assert.match(r.stderr, new RegExp(`unknown command ${cmd}`));
    assert.match(r.stderr, /usage: ticket-gate/);
    assert.equal(r.stdout, '');
  }
});

test('CL-2 a ratchet failing code is the exit status, its lines go to stderr', () => {
  const dir = project(
    `ratchets: { bad: { check: () => ({ code: 3, lines: ['not good', 'fix it'] }) },
      good: { check: () => ({ code: 0, lines: ['all fine'] }) } }`,
  );
  const bad = bin(dir, ['ratchet', 'bad']);
  assert.equal(bad.status, 3, bad.stderr);
  assert.equal(bad.stderr.trim(), 'not good\nfix it');
  assert.equal(bad.stdout, '');
  const good = bin(dir, ['ratchet', 'good']);
  assert.equal(good.status, 0, good.stderr);
  assert.equal(good.stdout.trim(), 'all fine');
  assert.equal(good.stderr, '');
});

test('CL-3 an unknown ratchet exits 2 and names the configured ones', () => {
  const dir = project(
    `ratchets: { a: { check: () => ({ code: 0, lines: [] }) }, 'b-c': { check: () => ({ code: 0, lines: [] }) } }`,
  );
  const r = bin(dir, ['ratchet', 'nope']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr.trim(), 'ratchet: unknown nope; configured: a, b-c');
  const bare = bin(project(), ['ratchet', 'nope']);
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /configured: none/);
});

test('CL-4 a ratchet gets { root, args, update, baseline }', () => {
  const dir = project(
    `ratchets: { show: { baseline: 'data/base.json', check: (ctx) => ({ code: 0, lines: [JSON.stringify(ctx)] }) },
      plain: { check: (ctx) => ({ code: 0, lines: [JSON.stringify(ctx)] }) } }`,
  );
  const a = JSON.parse(
    bin(dir, ['ratchet', 'show', '--x=1', '--update']).stdout,
  );
  assert.deepEqual(a, {
    root: dir,
    args: ['--x=1', '--update'],
    update: true,
    baseline: 'data/base.json',
  });
  const b = JSON.parse(bin(dir, ['ratchet', 'plain']).stdout);
  assert.deepEqual(b, { root: dir, args: [], update: false, baseline: null });
});

test('CL-5 a malformed ratchet entry fails config load', async () => {
  const { defineGate } = await import(CONFIG_URL);
  const ok = () => ({ code: 0, lines: [] });
  assert.doesNotThrow(() =>
    defineGate({
      steps: [],
      ratchets: { 'a-1': { check: ok, baseline: 'x' } },
    }),
  );
  assert.throws(
    () => defineGate({ steps: [], ratchets: { x: {} } }),
    /gate\.config: ratchets\.x\.check must be a function/,
  );
  assert.throws(
    () => defineGate({ steps: [], ratchets: { x: { check: 'node y' } } }),
    /ratchets\.x\.check must be a function/,
  );
  assert.throws(
    () => defineGate({ steps: [], ratchets: { Bad_Name: { check: ok } } }),
    /ratchets\.Bad_Name: name must match/,
  );
  assert.throws(
    () =>
      defineGate({ steps: [], ratchets: { x: { check: ok, baseline: 3 } } }),
    /ratchets\.x\.baseline: must be a string/,
  );
  const dir = project(`ratchets: { x: {} }`);
  const r = bin(dir, ['ratchet', 'x']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /ratchets\.x\.check must be a function/);
});

function git(dir, ...a) {
  return execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a],
    {
      cwd: dir,
      stdio: 'pipe',
    },
  );
}

test('CL-6 hook stop and pre-tool-use pass stdin, stdout and exit code through', () => {
  const push = bin(
    REPO,
    ['hook', 'pre-tool-use'],
    JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: 'git push origin main' },
    }),
  );
  assert.equal(push.status, 0, push.stderr);
  assert.match(push.stdout, /"permissionDecision":"deny"/);
  assert.match(push.stdout, /push to main/);
  const quiet = bin(
    REPO,
    ['hook', 'pre-tool-use'],
    JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: 'git status' },
    }),
  );
  assert.equal(quiet.status, 0);
  assert.equal(quiet.stdout, '');
  // The Stop hook's exit code 2 (a broken config and a new tick) reaches the caller.
  const dir = project('nope: 1', {
    'docs/tasks/phase-9.md': '## X-01 thing\n\n- [ ] do it\n',
  });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  git(dir, 'checkout', '-qb', 'feat/x');
  assert.equal(bin(dir, ['hook', 'stop'], '{}').status, 0);
  put(dir, 'docs/tasks/phase-9.md', '## X-01 thing\n\n- [x] do it\n');
  const tick = bin(dir, ['hook', 'stop'], '{}');
  assert.equal(tick.status, 2, tick.stderr);
  assert.equal(bin(REPO, ['hook', 'bogus']).status, 2);
});

const CMD_STEPS = `steps: [{ id: 'a', when: true, cmd: 'true' }],`;
const CMD_DOD = `dod: { files: ['docs/tasks/phase-*.md'] },`;

function tickedProject(commands) {
  const dir = project(
    `${CMD_STEPS} ${CMD_DOD} ${commands ? `commands: ${commands},` : ''}`,
    {
      'docs/tasks/phase-9.md': '## X-01 thing\n\n- [ ] do it\n',
    },
  );
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  git(dir, 'checkout', '-qb', 'feat/x');
  put(dir, 'docs/tasks/phase-9.md', '## X-01 thing\n\n- [x] do it\n');
  return dir;
}

test('CL-8 a config without `commands` gets the ticket-gate defaults in a hook message', () => {
  const dir = tickedProject();
  const stop = bin(dir, ['hook', 'stop'], '{}');
  assert.equal(stop.status, 0, stop.stderr);
  const { reason } = JSON.parse(stop.stdout);
  assert.match(reason, /Run `ticket-gate verify` and keep/);
  assert.doesNotMatch(reason, /pnpm/);
});

test('CL-9 `commands` in the config replaces the defaults in those messages; a bad value fails config load', async () => {
  const dir = tickedProject(`{ verify: 'make verify' }`);
  const { reason } = JSON.parse(bin(dir, ['hook', 'stop'], '{}').stdout);
  assert.match(reason, /Run `make verify` and keep/);
  const { defineGate } = await import(CONFIG_URL);
  for (const [commands, msg] of [
    [{ nope: 'x' }, /gate\.config: commands\.nope: unknown key/],
    [{ verify: '' }, /gate\.config: commands\.verify: must be a non-empty/],
    [{ verify: 'a\nb' }, /gate\.config: commands\.verify: must be a non-empty/],
    ['x', /gate\.config: commands: must be an object/],
  ])
    assert.throws(() => defineGate({ commands }), msg);
});
