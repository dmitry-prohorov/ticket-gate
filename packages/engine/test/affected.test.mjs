// affectedSpecs: which spec files a changed path reaches, and the cases that must fall back to the
// full run. The project is a real git repository with real imports.
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

import { affectedSpecs, playwrightResults } from '../affected.mjs';
import { CONFIG_URL, bin, gateProject } from './gate-project.mjs';

const FILES = {
  'src/app/home/page.tsx': "import { Card } from '@/ui';\nimport './home.css';\nimport React from 'react';\nexport default Card;\n",
  'src/app/home/home.css': 'a {}\n',
  'src/app/cart/page.tsx': "import { total } from '../../lib/total.js';\nconst lazy = () => import('./Lazy');\nexport default [total, lazy];\n",
  'src/app/cart/Lazy.tsx': "import { Card } from '@/ui';\nexport default Card;\n",
  'src/ui/index.ts': "export { Card } from './Card';\n",
  'src/ui/Card.tsx': 'export const Card = 1;\n',
  'src/lib/total.ts': 'export const total = 1;\n',
  'src/lib/unused.ts': 'export const unused = 1;\n',
  'e2e/home.spec.ts': "import { open } from './helpers/open';\nopen();\n",
  'e2e/cart.spec.ts': 'run();\n',
  'e2e/smoke.spec.ts': 'run();\n',
  'e2e/helpers/open.ts': 'export const open = () => {};\n',
  'docs/a.md': 'a\n',
  'package-lock.json': '{}\n',
};
const OPTIONS = {
  specs: ['e2e/**/*.spec.ts'],
  areas: {
    home: { entries: ['src/app/home/**'], specs: ['e2e/home.spec.ts'] },
    cart: { entries: ['src/app/cart/page.tsx'], specs: ['e2e/cart.spec.ts'] },
  },
  full: ['package-lock.json'],
  ignore: ['docs/**'],
  alias: { '@/': 'src/' },
  cmd: (files) => ['playwright test', ...files].join(' '),
};
const project = (files = {}) => gateProject({ files: { ...FILES, ...files } });
const selected = (root, paths, over = {}) => {
  const sel = affectedSpecs({ ...OPTIONS, ...over, root }).select({ paths });
  return sel.mode === 'full' ? sel.why : sel.units.map((u) => u.id.replace(/^e2e\/|\.spec\.ts$/g, ''));
};

test('AS-1 a path selects the areas that import it, through aliases, re-exports, css and lazy imports', () => {
  const { dir } = project();
  assert.deepEqual(selected(dir, ['src/lib/total.ts']), ['cart', 'smoke']);
  assert.deepEqual(selected(dir, ['src/app/home/home.css']), ['home', 'smoke']);
  assert.deepEqual(selected(dir, ['src/ui/Card.tsx']), ['cart', 'home', 'smoke']);
  assert.deepEqual(selected(dir, ['e2e/helpers/open.ts']), ['home', 'smoke'], 'a helper reaches the spec that imports it');
  assert.deepEqual(selected(dir, ['e2e/cart.spec.ts']), ['cart', 'smoke']);
});

test('AS-2 a spec in no area runs with every selection; ignored paths alone select nothing', () => {
  const { dir } = project();
  assert.deepEqual(selected(dir, ['docs/a.md']), []);
  assert.deepEqual(selected(dir, ['docs/a.md', 'src/lib/total.ts']), ['cart', 'smoke']);
});

test('AS-3 whatever the map cannot place selects the full run and says why', () => {
  const { dir } = project();
  assert.match(selected(dir, ['package-lock.json', 'src/lib/total.ts']), /package-lock\.json changed/);
  assert.match(selected(dir, ['src/lib/unused.ts']), /no area reaches src\/lib\/unused\.ts/);
  assert.match(selected(dir, ['src/lib/gone.ts']), /no area reaches src\/lib\/gone\.ts/, 'a deleted file');
  assert.match(
    selected(dir, ['src/lib/total.ts'], { areas: { ...OPTIONS.areas, old: { entries: ['src/moved/**'], specs: ['e2e/home.spec.ts'] } } }),
    /area old matches no entry file/,
  );
  assert.match(
    selected(dir, ['src/lib/total.ts'], { areas: { home: { ...OPTIONS.areas.home, specs: ['e2e/renamed.spec.ts'] } } }),
    /area home matches no spec file/,
  );
});

test('AS-4 an import that resolves to no file is an error, which the planner turns into a full run', () => {
  const { dir } = project({ 'src/app/cart/page.tsx': "import { x } from './missing';\n" });
  assert.throws(() => selected(dir, ['src/lib/total.ts']), /src\/app\/cart\/page\.tsx imports \.\/missing, which is no file/);
});

test('AS-5 a deleted spec needs no run of its own', () => {
  const { dir } = project();
  rmSync(join(dir, 'e2e/smoke.spec.ts'));
  assert.deepEqual(selected(dir, ['e2e/smoke.spec.ts', 'src/lib/total.ts']), ['cart']);
});

test('AS-6 inputs hold the paths that selected the spec, so reuse sees exactly those', () => {
  const { dir } = project();
  const { units } = affectedSpecs({ ...OPTIONS, root: dir }).select({ paths: ['src/lib/total.ts', 'src/app/home/home.css'] });
  assert.deepEqual(units, [
    { id: 'e2e/cart.spec.ts', inputs: ['src/lib/total.ts'] },
    { id: 'e2e/home.spec.ts', inputs: ['src/app/home/home.css'] },
    { id: 'e2e/smoke.spec.ts', inputs: ['src/lib/total.ts', 'src/app/home/home.css'] },
  ]);
});

// A fake runner that writes the report Playwright would: `red.txt` names the specs that fail.
const RUNNER = `import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const red = existsSync('red.txt') ? readFileSync('red.txt', 'utf8') : '';
const files = process.argv.slice(2);
console.log('ran', files.join(' ') || 'everything');
const suites = files.map((f) => ({ file: f.replace('e2e/', ''), specs: [], suites: [{ file: f, specs: [{ ok: !red.includes(f) }] }] }));
mkdirSync('.turbo', { recursive: true });
writeFileSync('.turbo/e2e.json', JSON.stringify({ config: { rootDir: join(process.cwd(), 'e2e') }, suites }));
process.exit(files.some((f) => red.includes(f)) ? 1 : 0);
`;
const AFFECTED_URL = pathToFileURL(join(import.meta.dirname, '..', 'affected.mjs')).href;
const CONFIG = `import { defineGate } from ${JSON.stringify(CONFIG_URL)};
import { affectedSpecs } from ${JSON.stringify(AFFECTED_URL)};
const cmd = (files) => ['node runner.mjs', ...files].join(' ');
export default defineGate({
  steps: [
    { id: 'unit', when: ['src/lib/**'], cmd: 'echo unit' },
    { id: 'e2e', when: ['src/**', 'e2e/**', 'red.txt'], cmd: cmd([]), reuse: { deny: [] }, units: affectedSpecs({
      specs: ['e2e/**/*.spec.ts'],
      areas: ${JSON.stringify(OPTIONS.areas)},
      alias: { '@/': 'src/' }, ignore: ['red.txt', '*.mjs'], report: '.turbo/e2e.json', cmd,
    }) },
  ],
});
`;
const e2eOf = (dir) => JSON.parse(readFileSync(join(dir, '.turbo/ticket-verify.json'), 'utf8')).results.find((r) => r.id === 'e2e');

test('AS-7 through verify: a rerun after one red spec runs only that spec; --all runs everything', () => {
  const { dir, put } = gateProject({ config: CONFIG, files: { ...FILES, 'runner.mjs': RUNNER } });
  put('src/ui/Card.tsx', 'export const Card = 2;\n');
  put('red.txt', 'e2e/cart.spec.ts\n');
  assert.equal(bin(dir, ['verify']).status, 1);
  assert.match(e2eOf(dir).cmd, /runner\.mjs e2e\/cart\.spec\.ts e2e\/home\.spec\.ts e2e\/smoke\.spec\.ts$/);

  put('red.txt', '');
  const dry = bin(dir, ['verify', '--dry-run']).out;
  assert.match(dry, /3 of 3 specs; 2 reused/);
  assert.equal(bin(dir, ['verify']).status, 0);
  assert.match(e2eOf(dir).cmd, /runner\.mjs e2e\/cart\.spec\.ts$/);

  const all = bin(dir, ['verify', '--all']);
  assert.equal(all.status, 0, all.out);
  assert.match(all.out, /ran everything/);
  assert.match(all.out, /=== echo unit/, 'a step the diff does not select runs too');
});

test('AS-8 a Playwright report gives one row per spec file; a file with no result is not a pass', () => {
  const { dir, put } = project();
  put('r.json', JSON.stringify({
    config: { rootDir: join(dir, 'e2e') },
    suites: [
      { file: 'home.spec.ts', specs: [{ ok: true }], suites: [{ specs: [{ ok: true }] }] },
      { file: 'cart.spec.ts', specs: [{ ok: false }] },
      { file: 'cart.spec.ts', specs: [{ ok: true }], suites: [{ specs: [{ ok: true }] }] },
      { file: 'smoke.spec.ts', specs: [] },
      { file: 'home.spec.ts', specs: [{ ok: true }] }, // the same file under a second project
    ],
  }));
  assert.deepEqual(playwrightResults('r.json', dir), [
    { id: 'e2e/home.spec.ts', status: 'pass' },
    { id: 'e2e/cart.spec.ts', status: 'fail' },
    { id: 'e2e/smoke.spec.ts', status: 'fail' },
  ]);
});
