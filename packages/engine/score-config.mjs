// The `score` key of gate.config.mjs: the project values the mutation score gate (./score) reads.
// Validated at load time; a bad value throws Error('gate.config: score.<key>: <what>').

const SCORE_KEYS = ['scope', 'extra', 'excluded', 'newFileMin', 'packageDir', 'adapter', 'baseInstall'];

const SCORE_DEFAULTS = Object.freeze({ extra: [], excluded: /(?!)/, newFileMin: 80, packageDir: '.' });

const isStr = (v) => typeof v === 'string' && v !== '';
const isSubDir = (p) =>
  isStr(p) && !/^[A-Za-z]:/.test(p) && p.split(/[\\/]/).every((s) => s !== '' && s !== '.' && s !== '..');

/** Validates `score`; `fail(where, what)` throws. A key left out keeps its default (see `scoreOf`). */
export function validateScore(score, fail) {
  if (!score || typeof score !== 'object' || Array.isArray(score)) fail('score', 'must be an object');
  for (const k of Object.keys(score))
    if (!SCORE_KEYS.includes(k)) fail(`score.${k}`, `unknown key (known: ${SCORE_KEYS.join(', ')})`);
  for (const k of ['scope', 'excluded']) {
    if (k === 'excluded' && score[k] === undefined) continue;
    const re = score[k];
    if (!(re instanceof RegExp) || re.global || re.sticky)
      fail(`score.${k}`, 'must be a RegExp without the g or y flag');
  }
  if (score.extra !== undefined && !(Array.isArray(score.extra) && score.extra.every(isStr)))
    fail('score.extra', 'must be an array of repo paths');
  const min = score.newFileMin;
  if (min !== undefined && !(typeof min === 'number' && min >= 0 && min <= 100))
    fail('score.newFileMin', 'must be a number from 0 to 100');
  if (score.packageDir !== undefined && score.packageDir !== '.' && !isSubDir(score.packageDir))
    fail('score.packageDir', 'must be a relative sub-directory of the repo, or "." for a package at the repo root');
  const a = score.adapter;
  if (!isStr(a?.reportPath) || !['runBranch', 'runBase', 'addedDisables'].every((f) => typeof a[f] === 'function'))
    fail('score.adapter', 'needs a string reportPath and the functions runBranch, runBase, addedDisables');
  if (!isStr(score.baseInstall))
    fail('score.baseInstall', 'must be the command that installs the dependencies, such as "npm ci"');
}

/** The effective score config: defaults filled in, given values kept. */
export const scoreOf = (score) => ({ ...SCORE_DEFAULTS, ...score });
