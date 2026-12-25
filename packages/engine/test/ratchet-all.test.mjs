// RA-*: `ticket-gate ratchet --all` in throwaway projects; every case spawns the bin so the exit
// status is the one a script sees.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const GATE = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(GATE, 'bin', 'ticket-gate.mjs');
const CONFIG_URL = pathToFileURL(join(GATE, 'config.mjs')).href;
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A project whose config has `ratchets` (source text of the object literal) and no pack. */
function project(ratchets) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gate-ra-')));
  dirs.push(dir);
  writeFileSync(
    join(dir, 'gate.config.mjs'),
    `import { defineGate } from ${JSON.stringify(CONFIG_URL)};\nexport default defineGate({ steps: [], packs: [], ratchets: ${ratchets} });\n`,
  );
  return dir;
}
const all = (cwd, ...args) =>
  spawnSync(process.execPath, [BIN, 'ratchet', '--all', ...args], {
    cwd,
    encoding: 'utf8',
  });

const ok = (text) => `async () => ({ code: 0, lines: [${JSON.stringify(text)}] })`;

test('RA-1 ratchet --all runs every ratchet in config order', () => {
  const dir = project(
    `{ a: { check: ${ok('a says hi')} }, b: { check: ${ok('b says hi')} } }`,
  );
  const r = all(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    r.stdout,
    'a says hi\nratchet a: ok\nb says hi\nratchet b: ok\nratchet --all: 2 ran, 0 failed\n',
  );
  assert.equal(r.stderr, '');
});

test('RA-3 one failing ratchet before a passing one exits 1 and names it in the summary', () => {
  const dir = project(
    `{ a: { check: async () => ({ code: 1, lines: ['a is red'] }) }, b: { check: ${ok('b')} } }`,
  );
  const r = all(dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /a is red/);
  assert.match(r.stderr, /ratchet a: exit 1/);
  assert.match(r.stdout, /ratchet b: ok/);
  assert.match(r.stderr, /ratchet --all: 2 ran, 1 failed: a\n$/);
});

test('RA-4 a throwing ratchet prints exit 2 (threw: boom), the next still runs, exit 2', () => {
  const dir = project(
    `{ a: { check: async () => { throw new Error('boom'); } }, b: { check: ${ok('b')} } }`,
  );
  const r = all(dir);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /ratchet a: exit 2 \(threw: boom\)/);
  assert.match(r.stdout, /ratchet b: ok/);
  assert.match(r.stderr, /ratchet --all: 2 ran, 1 failed: a/);
});

test('RA-7 ratchet --all --update passes update true to every check', () => {
  const echo = `async ({ update, args }) => ({ code: 0, lines: ['update=' + update + ' args=' + args.join(',')] })`;
  const dir = project(
    `{ a: { check: ${echo} }, b: { check: ${echo} } }`,
  );
  const r = all(dir, '--update');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.match(/update=true args=--update/g)?.length, 2);
  const plain = all(dir);
  assert.equal(plain.stdout.match(/update=false/g)?.length, 2);
});

test('RA-8 a ratchet whose code is not an integer counts as exit 2, in --all and alone', () => {
  const dir = project(
    `{ a: { check: async () => ({ code: undefined, lines: ['a odd'] }) }, b: { check: ${ok('b')} } }`,
  );
  const r = all(dir);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /exit 2 \(code not an integer\)/);
  assert.match(r.stdout, /ratchet b: ok/);
  const one = spawnSync(process.execPath, [BIN, 'ratchet', 'a'], { cwd: dir, encoding: 'utf8' });
  assert.equal(one.status, 2);
  assert.match(one.stderr, /exit 2 \(code not an integer\)/);
});

test('RA-6 --all with no ratchets exits 2 and says so', () => {
  const r = all(project(`{}`));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /ratchet --all: no ratchets are configured/);
  assert.equal(r.stdout, '');
});
