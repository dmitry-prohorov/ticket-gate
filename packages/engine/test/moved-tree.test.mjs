// The receipt is bound to the tree the run started on: a file that changes while the steps run
// leaves the run unverified, however green the steps were.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { bin, gateProject, CONFIG_URL } from './gate-project.mjs';
import { stopHookProject } from './stop-hook-project.mjs';

const config = (cmd) => `import { defineGate } from ${JSON.stringify(CONFIG_URL)};
export default defineGate({ steps: [{ id: 'a', when: true, cmd: ${JSON.stringify(cmd)} }] });
`;
const verified = (cmd, files) => {
  const p = gateProject({ config: config(cmd), files });
  p.put('src/new.txt', 'x\n');
  const run = bin(p.dir, ['verify']);
  const receipt = JSON.parse(readFileSync(join(p.dir, '.turbo', 'ticket-verify.json'), 'utf8'));
  return { ...p, run, receipt, history: join(p.dir, '.turbo', 'ticket-verify-history.jsonl') };
};

test('MT-1 a file edited while the steps run: exit 1, receipt not ok and stale, no history', () => {
  const p = verified('echo "// edited mid-run" >> src/guard.mjs');
  assert.equal(p.run.status, 1, p.run.out);
  assert.match(p.run.out, /tree changed while the run was going \(1 path\(s\): src\/guard\.mjs\)/);
  assert.equal(p.receipt.results[0].status, 'pass', 'the step itself was green');
  assert.equal(p.receipt.ok, false);
  assert.deepEqual(p.receipt.moved, ['src/guard.mjs']);
  assert.equal(existsSync(p.history), false);
  // The recorded hash is the tree before the run, so it does not match the tree as it is now.
  const again = bin(p.dir, ['verify']);
  const next = JSON.parse(readFileSync(join(p.dir, '.turbo', 'ticket-verify.json'), 'utf8'));
  assert.notEqual(next.treeHash, p.receipt.treeHash, again.out);
});

test('MT-2 writes under .turbo/ and ignored folders do not move the tree, gitignored or not', () => {
  const p = verified('mkdir -p .turbo/x dist && echo 1 > .turbo/x/log && echo 2 > dist/out', {
    '.gitignore': 'dist/\n',
  });
  assert.equal(p.run.status, 0, p.run.out);
  assert.equal(p.receipt.ok, true);
  assert.equal('moved' in p.receipt, false);
  assert.equal(existsSync(p.history), true);
});

test('MT-3 the Stop hook blocks a receipt of a moved run even when its hash matches the tree again', () => {
  const r = stopHookProject();
  r.receipt({ ok: false, moved: ['src/a.txt'] });
  const out = r.gate();
  assert.equal(out?.decision, 'block');
  assert.match(out.reason, /verified no single tree: src\/a\.txt changed while it ran/);
});

test('MT-4 a step finds the binaries of node_modules/.bin, like an npm script', () => {
  const p = gateProject({ config: config('demo-tool'), files: { '.gitignore': '.turbo/\nnode_modules/\n' } });
  p.put('node_modules/.bin/demo-tool', '#!/bin/sh\necho "demo ran"\n');
  chmodSync(join(p.dir, 'node_modules/.bin/demo-tool'), 0o755);
  const run = bin(p.dir, ['verify']);
  assert.equal(run.status, 0, run.out);
  assert.match(run.out, /demo-tool: demo ran/);
});
