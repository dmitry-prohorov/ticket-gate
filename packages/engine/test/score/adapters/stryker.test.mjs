import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { stryker } from '../../../score/adapters/stryker.mjs';

test("packageDir '.' passes root-relative --mutate paths", () => {
  const tmp = mkdtempSync(join(tmpdir(), 'stryker-rel-'));
  const out = join(tmp, 'argv.json');
  const recorder =
    'require("fs").writeFileSync(process.env.REC,JSON.stringify(process.argv.slice(1)))';
  process.env.REC = out;
  const mutateArg = () => {
    const argv = JSON.parse(readFileSync(out, 'utf8'));
    return argv[argv.indexOf('--mutate') + 1];
  };
  const adapter = stryker({
    branchCmd: [process.execPath, '-e', recorder, '--'],
    packageDir: '.',
    config: 'stryker.conf.json',
    reportPath: 'report.json',
  });
  adapter.runBranch({ root: tmp, files: ['src/a.ts'] });
  assert.equal(mutateArg(), 'src/a.ts');

  const bin = join(tmp, 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  const script = join(bin, 'stryker');
  writeFileSync(script, `#!${process.execPath}\n${recorder}\n`);
  chmodSync(script, 0o755);
  adapter.runBase({ root: tmp, dir: tmp, files: ['src/a.ts'] });
  assert.equal(mutateArg(), 'src/a.ts');
});
