// `ticket-gate mutate` in a throwaway project whose "tests" are one-line node scripts.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { defineGate } from '../config.mjs';
import { BIN, CONFIG_URL, bin, gateProject } from './gate-project.mjs';

const CODE = `export const check = (n) => {
  if (n < 0) return 'negative';
  return n > 10 ? 'big'
    : 'small';
};
`;
// Asserts one expression over the module: \`node t.mjs "check(-1) === 'negative'"\`.
const T = `import { check } from './src/guard.mjs';
if (!new Function('check', 'return ' + process.argv[2])(check)) { console.log('AssertionError: ' + process.argv[2]); process.exit(1); }
`;
const NEG = { file: 'src/guard.mjs', find: 'n < 0', replace: 'n < -5', test: `node t.mjs "check(-1) === 'negative'"` };
const BIG = { file: 'src/guard.mjs', find: "n > 10 ? 'big' : 'small'", replace: "'big'", test: `node t.mjs "check(1) === 'small'"` };
const WEAK = { ...BIG, test: `node t.mjs "check(11) === 'big'"` };

const project = (registry, { mutations = '', files = {} } = {}) =>
  gateProject({
    config: `import { defineGate } from ${JSON.stringify(CONFIG_URL)};
export default defineGate({ steps: [{ id: 'a', when: true, cmd: 'echo a' }], mutations: { dir: 'mutations', ${mutations} } });
`,
    files: { 'src/guard.mjs': CODE, 't.mjs': T, 'mutations/guard.json': JSON.stringify(registry), ...files },
  });
const code = (p) => readFileSync(join(p.dir, 'src/guard.mjs'), 'utf8');
const mutate = (p, ...args) => bin(p.dir, ['mutate', ...args]);

test('MU-1 a test that goes red kills its mutation, one that stays green is named, and the file is put back', () => {
  const p = project({ 'T-1/neg': NEG, 'T-1/big': BIG, 'T-2/weak': WEAK });
  chmodSync(join(p.dir, 'src/guard.mjs'), 0o755);
  const good = mutate(p, 'T-1');
  assert.equal(good.status, 0, good.out);
  assert.match(good.out, /killed {4}T-1\/neg: AssertionError: check\(-1\)/);
  assert.match(good.out, /2 of 2 killed/, 'an id selects every entry under it');
  const all = mutate(p, '--all');
  assert.equal(all.status, 1);
  assert.match(all.out, /SURVIVED {2}T-2\/weak: .*stays green with the defect in src\/guard\.mjs/);
  assert.match(all.out, /2 of 3 killed; sharpen the test of T-2\/weak/);
  assert.equal(code(p), CODE);
  assert.equal(statSync(join(p.dir, 'src/guard.mjs')).mode & 0o777, 0o755);
});

test('MU-1b entries in subfolders are read; the source names the file', () => {
  const p = project({ top: NEG }, { files: { 'mutations/src/deep/guard.json': JSON.stringify({ 'T-9/deep': { ...NEG, find: 'n < 1' } }) } });
  const r = mutate(p, '--check');
  assert.equal(r.status, 1);
  assert.match(r.out, /1 mutation\(s\) no longer apply/);
  assert.match(r.out, /T-9\/deep \(mutations\/src\/deep\/guard\.json\)/);
});

test('MU-2 an entry that no longer applies is an error before anything runs; --check only looks', () => {
  const p = project({
    ok: NEG,
    gone: { ...NEG, find: 'n < 1' },
    twice: { ...NEG, find: 'return' },
    nofile: { ...NEG, file: 'src/old.mjs' },
    short: { file: 'src/guard.mjs', find: 'n < 0' },
  });
  const r = mutate(p, '--check');
  assert.equal(r.status, 1);
  assert.match(r.out, /4 mutation\(s\) no longer apply/);
  assert.match(r.out, /gone \(mutations\/guard\.json\): find does not occur in src\/guard\.mjs/);
  assert.match(r.out, /twice .*find occurs 2 times/);
  assert.match(r.out, /nofile .*src\/old\.mjs does not exist/);
  assert.match(r.out, /short .*needs replace, test/);
  assert.equal(mutate(p, '--all').status, 1);
  const one = mutate(p, 'ok', '--check');
  assert.equal(one.status, 0);
  assert.doesNotMatch(one.out, /killed {4}/);
});

test('MU-3 a test that is red or hangs without help is an error, never a kill', () => {
  const p = project(
    {
      red: { ...NEG, test: 'echo "Error: no database"; false' },
      hang: { ...NEG, test: `node t.mjs "check(-1) === 'negative'" || sleep 60` },
    },
    { mutations: 'limitS: 2' },
  );
  const r = mutate(p, '--all');
  assert.equal(r.status, 1);
  assert.match(r.out, /ERROR {5}red: its test is not green without the mutation: Error: no database/);
  assert.match(r.out, /ERROR {5}hang: the test ran over 2 s/);
  assert.match(r.out, /0 of 2 killed/);
  assert.equal(code(p), CODE);
});

test('MU-4 --changed selects by the changed lines, the test, and the entry itself', () => {
  const far = `${CODE}${'// filler\n'.repeat(10)}export const other = 1;\n`;
  const p = project(
    { neg: NEG, other: { ...NEG, find: 'other = 1', replace: 'other = 2', test: 'sh ./test/other.sh' } },
    { mutations: 'defer: /slow/', files: { 'src/guard.mjs': far, 'test/other.sh': 'grep -q "other = 1" src/guard.mjs\n' } },
  );
  const picked = (...args) => /(\d+) mutation\(s\) selected/.exec(mutate(p, '--changed', '--check', ...args).out)?.[1];
  const ran = () => [...mutate(p, '--changed').out.matchAll(/^(?:killed|SURVIVED|ERROR) +(\S+):/gm)].map((m) => m[1]);
  assert.equal(picked(), '0');
  p.put('src/guard.mjs', far.replace('other = 1;', 'other = 1; // touched'));
  assert.deepEqual(ran(), ['other'], 'the hunk is far from the other entry');
  p.put('src/guard.mjs', far.replace("'negative'", '"negative"'));
  assert.deepEqual(ran(), ['neg']);
  p.put('src/guard.mjs', far);
  p.put('test/other.sh', 'grep -q "other = 1" src/guard.mjs # same\n');
  assert.deepEqual(ran(), ['other'], 'the changed test is named in its command');
  p.git('checkout', '-q', '--', 'test/other.sh');
  p.put('mutations/new.json', JSON.stringify({ fresh: NEG, later: { ...NEG, test: `: slow; ${NEG.test}` } }));
  const r = mutate(p, '--changed');
  assert.match(r.out, /1 left to --all by mutations\.defer: later/);
  assert.match(r.out, /killed {4}fresh/);
  assert.match(r.out, /1 of 1 killed/);
  p.git('add', '-A');
  p.git('commit', '-qm', 'entries');
  assert.equal(mutate(p, '--changed=HEAD', '--check').out.includes('0 mutation(s) selected'), true);
});

test('MU-5 rebuild runs with the defect in, and once more after the last file is put back', () => {
  const p = project(
    { a: { ...NEG, test: 'grep -q "n < 0" dist/guard.mjs' }, b: { ...BIG, test: 'grep -q small dist/guard.mjs' } },
    { mutations: "rebuild: [{ files: ['src/**'], cmd: 'mkdir -p dist && cp src/guard.mjs dist/ && echo x >> builds.txt' }]" },
  );
  const r = mutate(p, '--all');
  assert.equal(r.status, 0, r.out);
  assert.equal(readFileSync(join(p.dir, 'dist/guard.mjs'), 'utf8'), CODE);
  assert.equal(readFileSync(join(p.dir, 'builds.txt'), 'utf8'), 'x\n'.repeat(4));
});

test('MU-6 a stopped run puts the file back', async () => {
  const p = project({ slow: { ...NEG, test: `node t.mjs "check(-1) === 'negative'" || sleep 30` } });
  const child = spawn(process.execPath, [BIN, 'mutate', '--all'], { cwd: p.dir, stdio: 'ignore' });
  const deadline = Date.now() + 20_000;
  while (code(p) === CODE && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  assert.notEqual(code(p), CODE, 'the defect was applied');
  const exit = new Promise((r) => child.on('exit', r));
  child.kill('SIGTERM');
  assert.equal(await exit, 130);
  assert.equal(code(p), CODE);
});

test('MU-7 a defect left by a killed run is taken out by the next verify, never over a later edit, never under a live run', () => {
  const p = project({ neg: NEG });
  const after = CODE.replace('n < 0', 'n < -5');
  const leave = (now, pid = 2 ** 30) => {
    mkdirSync(join(p.dir, '.turbo'), { recursive: true });
    writeFileSync(join(p.dir, '.turbo/mutation-applied.json'), JSON.stringify({ pid, file: 'src/guard.mjs', before: CODE, after }));
    p.put('src/guard.mjs', now);
  };
  leave(after);
  const r = bin(p.dir, ['verify']);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /src\/guard\.mjs: put back after an interrupted mutate/);
  assert.equal(code(p), CODE);
  assert.equal(existsSync(join(p.dir, '.turbo/mutation-applied.json')), false);

  leave(`${after}// my edit\n`);
  assert.match(bin(p.dir, ['verify']).out, /edited since; look at it/);
  assert.equal(code(p), `${after}// my edit\n`);

  leave(after, process.pid);
  const busy = bin(p.dir, ['verify']);
  assert.equal(busy.status, 2);
  assert.match(busy.out, /mutate is running/);
  assert.equal(code(p), after);
});

test('MU-8 with lock: true it waits for the stack like verify does', () => {
  const p = project({ neg: NEG }, { mutations: 'lock: true' });
  p.put('lock/owner.json', JSON.stringify({ id: 'x', owner: 'verify', pid: process.pid, startedAt: 'now', cwd: '/x' }));
  const env = { TICKET_GATE_STACK_LOCK_PATH: join(p.dir, 'lock'), TICKET_GATE_STACK_LOCK_WAIT_S: '0' };
  const r = bin(p.dir, ['mutate', '--all'], env);
  assert.equal(r.status, 1);
  assert.match(r.out, /stack lock: verify running since/);
  assert.equal(code(p), CODE);
});

test('MU-9 wrong arguments and an unknown id exit 2; the config is checked', () => {
  const p = project({ neg: NEG });
  for (const args of [[], ['--all', 'neg'], ['--changed', '--all'], ['--force', 'neg'], ['nope']])
    assert.equal(mutate(p, ...args).status, 2, args.join(' '));
  assert.match(bin(gateProject().dir, ['mutate', '--all']).out, /mutate: add mutations: \{ dir \} to gate\.config\.mjs/);
  const bad = (mutations) => () => defineGate({ steps: [], mutations });
  assert.throws(bad({}), /mutations: must be \{ dir: string \}/);
  assert.throws(bad({ dir: 'm', rotation: 1 }), /mutations\.rotation: unknown key/);
  assert.throws(bad({ dir: 'm', rebuild: [{ files: 'src' }] }), /mutations\.rebuild/);
  assert.throws(bad({ dir: 'm', defer: 'x' }), /mutations\.defer/);
});
