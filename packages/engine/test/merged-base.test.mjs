// A receipt is about one combined tree: the branch on top of the base it was measured from. Merging
// a newer base in, or measuring from another base, must not leave an earlier green run standing.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { CONFIG_URL, bin, gateProject } from './gate-project.mjs';
import { PHASE, TICKED, stopHookProject } from './stop-hook-project.mjs';

const config = (extra = '') => `import { defineGate } from ${JSON.stringify(CONFIG_URL)};
export default defineGate({
  steps: [{ id: 'check', when: true, cmd: 'echo ok' }],
  dod: { files: ['plans/phase-*.md'] },
  ${extra}
});
`;
const green = (r, ...args) => {
  const run = bin(r.dir, ['verify', ...args]);
  assert.equal(run.status, 0, run.out);
};
const commitOn = (r, branch, back, file) => {
  r.git('checkout', '-q', branch);
  r.put(file, 'x\n');
  r.git('add', file);
  r.git('commit', '-qm', `${branch} moves on`);
  r.git('checkout', '-q', back);
};

test('MB-1 committing keeps a green run fresh; merging a newer base makes it stale until the merged tree ran', () => {
  const r = stopHookProject({ config: config() });
  r.put('src/a.txt', 'a\n');
  green(r);
  r.git('add', '-A');
  r.git('commit', '-qm', 'work');
  assert.equal(r.gate(), null, 'the commit alone changes nothing');

  commitOn(r, 'main', 'feat', 'src/unrelated.txt');
  assert.equal(r.gate(), null, 'a base that moved on is not in this tree yet');

  r.git('merge', '-q', '--no-edit', 'main');
  const out = r.gate();
  assert.equal(out?.decision, 'block', 'the combined tree never ran, though the tick was settled before the merge');
  assert.match(out.reason, /stale.*or a newer base merged in/s);

  green(r);
  assert.equal(r.gate(), null);
});

test('MB-2 a rebase onto a newer base makes the run stale too', () => {
  const r = stopHookProject({ config: config() });
  r.put('src/a.txt', 'a\n');
  r.git('add', '-A');
  r.git('commit', '-qm', 'work');
  green(r);
  assert.equal(r.gate(), null);
  commitOn(r, 'main', 'feat', 'src/unrelated.txt');
  r.git('rebase', '-q', 'main');
  assert.equal(r.gate()?.decision, 'block');
});

test('MB-3 a run measured from another base is not evidence for the Stop hook; the same base by name is', () => {
  const r = stopHookProject({ config: config() });
  r.put('src/a.txt', 'a\n');
  r.git('add', '-A');
  r.git('commit', '-qm', 'work');
  r.git('commit', '-q', '--allow-empty', '-m', 'more');
  green(r, '--base=HEAD');
  assert.equal(r.gate()?.decision, 'block');
  green(r, '--base=main');
  assert.equal(r.gate(), null);
});

test('MB-4 with a base of another name, a commit made after a green run is stale', () => {
  for (const [name, extra] of [['develop', "base: 'develop',"], ['master', '']]) {
    const p = gateProject({ config: config(extra), files: { [PHASE]: '- [ ] do it\n' } });
    p.git('branch', '-m', 'main', name);
    p.put(PHASE, TICKED);
    p.put('src/a.txt', 'a\n');
    p.git('add', '-A');
    p.git('commit', '-qm', 'work');
    green(p);
    const hook = () => bin(p.dir, ['hook', 'stop']).out;
    assert.doesNotMatch(hook(), /"block"/, name);
    p.put(PHASE, `${TICKED}- [x] and this\n`);
    p.put('src/a.txt', 'changed\n');
    p.git('add', '-A');
    p.git('commit', '-qm', 'unverified');
    assert.match(hook(), /"block".*stale/, name);
  }
});

test('MB-5 an unknown --base is an error, not a silent fall back to main', () => {
  const p = gateProject({ config: config() });
  for (const cmd of ['verify', 'review-map']) {
    const run = bin(p.dir, [cmd, '--base=nope']);
    assert.equal(run.status, 2);
    assert.match(run.out, /--base=nope: not a commit that shares history with HEAD/);
    assert.doesNotMatch(run.out, /\n +at /, 'a message, not a stack');
  }
});

const generated = (writes) => `import { defineGate } from ${JSON.stringify(CONFIG_URL)};
export default defineGate({
  steps: [
    { id: 'types', when: true, cmd: 'mkdir -p src/gen && echo generated > src/gen/types.ts'${writes ? ", writes: ['src/gen/**']" : ''} },
    { id: 'check', when: true, cmd: 'sh ./check.sh' },
  ],
  dod: { files: ['plans/phase-*.md'] },
});
`;
const receiptOf = (r) => JSON.parse(readFileSync(join(r.dir, '.turbo', 'ticket-verify.json'), 'utf8'));

test('MB-6 a file a step declares in `writes` may appear during the run: one run is enough', () => {
  const r = stopHookProject({ config: generated(true), files: { 'check.sh': 'exit 0\n' } });
  green(r);
  assert.equal(receiptOf(r).ok, true);
  assert.equal(r.gate(), null, 'the receipt describes the tree with the generated file');
  r.put('src/gen/types.ts', 'edited by hand\n');
  assert.equal(r.gate()?.decision, 'block', 'a later edit of the generated file is still an edit');
});

test('MB-7 `writes` covers only the paths it names', () => {
  const r = stopHookProject({
    config: generated(true),
    files: { 'check.sh': 'echo "// edit" >> src/guard.mjs\n' },
  });
  const run = bin(r.dir, ['verify']);
  assert.equal(run.status, 1, run.out);
  assert.deepEqual(receiptOf(r).moved, ['src/guard.mjs']);
});

test('MB-8 an undeclared generator needs a second run, which is green when its output is stable', () => {
  const r = stopHookProject({ config: generated(false), files: { 'check.sh': 'exit 0\n' } });
  const first = bin(r.dir, ['verify']);
  assert.equal(first.status, 1, first.out);
  assert.match(first.out, /name them in its `writes`/);
  green(r);
  assert.equal(r.gate(), null);
});

test('MB-9 with no base branch the gate refuses, where it used to pass with nothing to check', () => {
  const p = gateProject({ config: config() });
  p.put('src/a.txt', 'a\n');
  p.git('add', '-A');
  p.git('commit', '-qm', 'work');
  p.git('branch', '-m', 'main', 'trunk');
  for (const cmd of [['verify'], ['verify', '--dry-run'], ['review-map']]) {
    const run = bin(p.dir, cmd);
    assert.equal(run.status, 2, run.out);
    assert.match(run.out, /no base: none of main, .*Set `base` in gate\.config\.mjs/);
  }
  green(p, '--base=trunk');
});

test('MB-10 an argument verify does not know stops it: a misspelled flag must not start the full run', () => {
  const p = gateProject({ config: config() });
  for (const args of [['--dryrun'], ['--skip', 'check'], ['--base', 'main']]) {
    const run = bin(p.dir, ['verify', ...args]);
    assert.equal(run.status, 2, run.out);
    assert.match(run.out, new RegExp(`unknown argument ${args[0]}\\. Known: --dry-run`));
  }
  assert.equal(bin(p.dir, ['verify', '--', '--dry-run']).status, 0, 'npm and pnpm may pass the -- on');
});
