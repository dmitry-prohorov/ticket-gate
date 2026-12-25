// A throwaway git project with a gate.config.mjs, for tests that spawn the engine bin.
// Nothing here names a real consumer.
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
import { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ENGINE = join(dirname(fileURLToPath(import.meta.url)), '..');
export const BIN = join(ENGINE, 'bin', 'ticket-gate.mjs');
export const CONFIG_URL = pathToFileURL(join(ENGINE, 'config.mjs')).href;
export const PACK_URL = pathToFileURL(
  join(ENGINE, '..', 'supabase-next', 'index.mjs'),
).href;

const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/**
 * A git repo on branch `feat` (base `main`) holding src/guard.mjs and `gate.config.mjs` =
 * `config` (a source string).
 */
export function gateProject({
  config = `import { defineGate } from ${JSON.stringify(CONFIG_URL)};\nexport default defineGate({ steps: [] });\n`,
  files = {},
} = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gate-proj-')));
  dirs.push(dir);
  const git = (...a) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], {
      cwd: dir,
      stdio: 'pipe',
    });
  git('init', '-q', '-b', 'main');
  const put = (rel, text) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  put('src/guard.mjs', 'export const check = (n) => n;\n');
  put('gate.config.mjs', config);
  put('.gitignore', '.turbo/\n');
  for (const [rel, text] of Object.entries(files)) put(rel, text);
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'feat');
  return { dir, put, git };
}

/** Run the bin in `cwd` with a constrained environment; returns { status, out }. */
export function bin(cwd, args, env = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    encoding: 'utf8',
    timeout: 120_000,
  });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}
