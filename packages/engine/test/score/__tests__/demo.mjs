// The demo score config the ported score tests run against, and the binding they import: the
// engine functions with the demo config applied, plus the names re-exported as they are.
import { defineGate } from '../../../config.mjs';
import { stryker } from '../../../score/adapters/stryker.mjs';
export { ensureBaseInstall } from '../../../score/base.mjs';
import { judge as engineJudge } from '../../../score/judge.mjs';
import { mutationTargets as engineTargets } from '../../../score/targets.mjs';
import {
  renderSurvivors as engineRender,
  repoKey as engineRepoKey,
  reportFiles as engineReportFiles,
} from '../../../score/survivors.mjs';

export { baseToHeadLines, parseChangedLines } from '../../../score/lines.mjs';
export {
  needsForcedRerun,
  regressedMutants,
  scoreFile,
  summaryLine,
  warnings,
} from '../../../score/judge.mjs';
export { testedModule } from '../../../score/targets.mjs';

export const INSTALL_MARKER = '.ticket-gate-install-done';

export const DEMO_SCORE = {
  scope: /^packages\/core\/src\/domain\//,
  excluded: /(\.test\.ts|\.fixture\.ts|\/index\.ts|\/constants\.ts)$/,
  packageDir: 'packages/core',
  baseInstall: 'true',
  adapter: stryker({
    branchCmd: ['npx', 'stryker', 'run'],
    packageDir: 'packages/core',
    config: 'stryker.config.mjs',
    reportPath: '.turbo/mutation/report.json',
  }),
};

export const cfg = defineGate({ score: DEMO_SCORE }).score;

export const mutationTargets = (paths, exists) =>
  engineTargets(paths, exists, cfg);
export const judge = (v) => engineJudge(v, cfg);
export const repoKey = (key) => engineRepoKey(key, cfg.packageDir);
export const reportFiles = (report) =>
  engineReportFiles(report, cfg.packageDir);
export const renderSurvivors = (args) =>
  engineRender({ ...args, packageDir: cfg.packageDir });
