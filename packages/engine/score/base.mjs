// Git, report and base-worktree helpers of the mutation score gate.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { schemaProblem } from './schema.mjs';

export class GateError extends Error {}

export const fail2 = (msg) => {
  throw new GateError(`mutation: FAIL ${msg}`);
};

export function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export const gitOk = (cwd, args) => {
  try {
    git(cwd, args);
    return true;
  } catch {
    return false;
  }
};

export function readReport(path, label) {
  if (!existsSync(path)) fail2(`${label} report missing: ${path}`);
  let report;
  try {
    report = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    return fail2(`${label} report unreadable: ${path} (${e.message})`);
  }
  const problem = schemaProblem(report);
  if (problem) fail2(`${label} report ${path}: ${problem}`);
  return report;
}

const INSTALL_MARKER = '.ticket-gate-install-done';
const shell = (cmd, cwd) => spawnSync('bash', ['-c', cmd], { cwd, stdio: 'inherit' }).status;

/** Installs once per worktree; the marker is written after success, so a broken install is redone. */
export function ensureBaseInstall(dir, sha, cmd, run = shell) {
  const marker = join(dir, INSTALL_MARKER);
  if (existsSync(marker)) return;
  const status = run(cmd, dir);
  if (status !== 0)
    fail2(`the install in the base worktree exited ${status}. Run it by hand: cd ${dir} && ${cmd}`);
  writeFileSync(marker, sha);
}

export function baseWorktree(root, sha, cfg) {
  const dir = join(tmpdir(), 'ticket-gate-score-base', sha.slice(0, 12));
  try {
    git(root, ['worktree', 'prune']);
    const head = existsSync(dir)
      ? git(dir, ['rev-parse', 'HEAD']).trim()
      : null;
    if (head !== sha) {
      if (existsSync(dir)) {
        gitOk(root, ['worktree', 'remove', '--force', dir]);
        rmSync(dir, { recursive: true, force: true });
      }
      git(root, ['worktree', 'add', '--detach', dir, sha]);
    }
  } catch (e) {
    fail2(`base worktree ${dir} failed: ${e.stderr ?? e.message}`);
  }
  ensureBaseInstall(dir, sha, cfg.baseInstall);
  return dir;
}
