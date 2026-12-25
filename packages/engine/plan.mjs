import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { GATE } from './project.mjs';
import { ROOT } from './root.mjs';
import { globRe, pick } from './config.mjs';
import { newestLedgerLine } from './ledger.mjs';
import { mainCheckout } from './lock.mjs';

// Config-only keys (limitS, reuse, stack, units) are read here and never copied
// onto a plan step, so they cannot reach the ledger or the receipt.
// A step's `when` is a boolean, a glob list or a function of ctx; `cmd` a string or a
// function of ctx. `base` is the full sha of the base ref; `exists` says whether a
// changed path is still on disk.

/** The step ids a red step before which stops the stack steps (`string | string[]`). */
export const stopsOf = (config) => [].concat(config.stopOnRedBefore ?? []);

const globHit = (globs, paths) =>
  paths.some((p) => globs.some((g) => globRe(g).test(p)));
const noUnits = (sel) => sel.mode === 'affected' && sel.units.length === 0;
const selectorFailed = (e) => ({
  mode: 'full',
  why: `unit selector failed: ${e.message}`,
  units: [],
});
const healthFn = (stack) => typeof stack.health === 'function';

/**
 * The lock of the first stack that declares `lock: { path }` and whose `<name>:health` step is
 * in `steps` with mode `run`: `{ path }` (a relative path is under the main checkout), else null.
 */
export function stackLockOf(config, steps) {
  for (const [name, stack] of Object.entries(config.stacks)) {
    if (!stack.lock || !healthFn(stack)) continue;
    if (!steps.some((s) => s.id === `${name}:health` && s.mode === 'run')) continue;
    const { path } = stack.lock;
    return { path: isAbsolute(path) ? path : join(mainCheckout(), path) };
  }
  return null;
}

/** The ctx a step's `when`, `cmd` and `units.select` read. */
export function planCtx(
  paths,
  { base = 'HEAD', exists = (p) => existsSync(join(ROOT, p)), all = false } = {},
) {
  const touched = (prefix) => paths.some((p) => p.startsWith(prefix));
  return { paths, base, exists, touched, all };
}

// `verify --all` selects every step, and every unit: no step has a selection then.
const whenOf = (s, ctx) =>
  ctx.all
    ? true
    : typeof s.when === 'function'
    ? s.when(ctx)
    : Array.isArray(s.when)
      ? globHit(s.when, ctx.paths)
      : s.when;

/**
 * Awaits `units.select(ctx)` of every units step whose `when` holds: { stepId: Sel }. A throwing
 * selector gives a full-mode Sel, never a skipped step. Pass the result to planFor as
 * `opts.units`.
 */
export async function selectUnits(config, ctx) {
  const out = {};
  for (const s of config.steps) {
    if (!s.units || ctx.all) continue;
    try {
      if (whenOf(s, ctx)) out[s.id] = await s.units.select(ctx);
    } catch (e) {
      out[s.id] = selectorFailed(e);
    }
  }
  return out;
}

const buildPlan = (config, ctx, opts) => {
  const selOf = (s) => {
    if (!s.units) return undefined;
    // A precomputed map is authoritative: a step it does not name has no selection.
    if (opts.units) return opts.units[s.id];
    if (ctx.all || !whenOf(s, ctx)) return undefined;
    let got;
    try {
      got = s.units.select(ctx);
    } catch (e) {
      return selectorFailed(e);
    }
    if (typeof got?.then === 'function') {
      got.catch(() => {});
      throw new Error(
        `units.select of ${s.id} is async: precompute with selectUnits()`,
      );
    }
    return got;
  };
  return config.steps.map((s) => {
    const step = {
      id: s.id,
      when: whenOf(s, ctx),
      why: s.why,
      cmd: typeof s.cmd === 'function' ? s.cmd(ctx) : s.cmd,
      summary: s.summary,
    };
    if (s.failSummary) step.failSummary = s.failSummary;
    if (s.human) step.human = s.human;
    const sel = selOf(s);
    if (sel) {
      step.selection = sel;
      if (noUnits(sel)) step.when = false;
      else {
        step.when = true;
        step.why = sel.why ?? s.why;
        step.cmd = s.units.cmd(sel.units, sel);
      }
    }
    return step;
  });
};

/**
 * Pure planning over `config`: which steps run, in what mode, for these changed paths.
 * `opts` = { skip?, units?, exists?, base?, all?, digestOf?, ledger?, fresh? }.
 * `steps` are the selected steps in run order; `notRun` the unselected ones;
 * `notSelected` the valid skip ids whose step the diff did not select (a no-op);
 * `unknown` the skip ids that are not step ids; `stopBefore` the ids a red step before
 * which stops the stack steps.
 */
export function planFor(config, paths, opts = {}) {
  const { digestOf, ledger = [], fresh = false } = opts;
  const skip = new Set(opts.skip ?? []);
  const stepIds = config.steps.map((s) => s.id);
  const ctx = planCtx(paths, opts);
  const plan = buildPlan(config, ctx, opts);
  const cfg = (id) => config.steps.find((c) => c.id === id);
  const planned = (id) => plan.find((s) => s.id === id);
  const unknown = [...skip].filter((id) => !stepIds.includes(id));
  // The newest ledger line on this step's (id, cmd, digest), or undefined.
  const lastRun = (s) =>
    newestLedgerLine(ledger, {
      id: s.id,
      cmd: s.cmd,
      digest: digestOf(s.id, s.cmd),
    });
  const modeOf = (s) => {
    if (s.human) return 'human';
    if (skip.has(s.id)) return 'skip';
    const c = cfg(s.id);
    if (digestOf && c.reuse && !fresh && lastRun(s)?.status === 'pass') return 'reuse';
    return 'run';
  };
  const withMode = (list) => list.map((s) => ({ ...s, mode: modeOf(s) }));

  // A step that needs a fresh stack is preceded by exactly one reset: in a `satisfiedBy` step if
  // that runs, else in the stack's own reset step.
  const steps0 = withMode(plan.filter((s) => s.when));
  const runs = (id) => steps0.find((s) => s.id === id)?.mode === 'run';
  for (const stack of Object.values(config.stacks)) {
    const { reset } = stack;
    if (!reset) continue;
    planned(reset.step).when =
      reset.before.some(runs) && !reset.satisfiedBy.some(runs);
  }

  // R4: the health step checks the stack steps that actually run, and nothing else.
  for (const [name, stack] of Object.entries(config.stacks)) {
    if (!stack.health || healthFn(stack)) continue;
    const stackRuns = plan
      .filter((s) => cfg(s.id).stack === name && s.when && modeOf(s) === 'run')
      .map((s) => s.id);
    const health = planned(stack.health.step);
    health.when = stackRuns.length > 0;
    health.cmd = stack.health.preflight(stackRuns);
  }

  const selected = plan.filter((s) => s.when);
  const steps = withMode(selected);

  // R3: after a reset passes, wait until the services the later stack steps
  // need are healthy. The step's own cmd is untouched.
  for (const [name, stack] of Object.entries(config.stacks)) {
    const { reset } = stack;
    const runStack = steps.filter(
      (s) => cfg(s.id).stack === name && s.mode === 'run',
    );
    for (const s of steps) {
      if (
        !reset ||
        !stack.health?.ready ||
        (s.id !== reset.step && !reset.satisfiedBy.includes(s.id))
      )
        continue;
      const after = runStack
        .slice(runStack.findIndex((r) => r.id === s.id) + 1)
        .map((r) => r.id);
      if (s.mode === 'run' && after.length) s.ready = stack.health.ready(after);
    }
  }

  // A function `health` is the step `<stack>:health`, before the stack's first run step.
  for (const [name, stack] of Object.entries(config.stacks)) {
    if (!healthFn(stack)) continue;
    const onStack = (s) => cfg(s.id)?.stack === name && s.mode === 'run';
    const at = steps.findIndex(onStack);
    if (at < 0) continue;
    steps.splice(at, 0, {
      id: `${name}:health`,
      when: true,
      why: `the ${name} stack must be healthy before its steps run`,
      cmd: stack.health(steps.filter(onStack).map((s) => s.id)),
      summary: (out) => pick(out, [/.+/]) ?? `${name} stack ok`,
      mode: 'run',
      limitS: 120,
      health: true,
      stack: name,
    });
  }

  // Every non-human step carries its digest; a reused one also says where from.
  const withDigest = (s) => {
    if (!digestOf || s.human || s.health) return s;
    const digest = digestOf(s.id, s.cmd);
    if (s.mode !== 'reuse') return { ...s, digest };
    const last = lastRun(s);
    return {
      ...s,
      digest,
      reusedFrom: last.ranAt,
      reusedSummary: String(last.summary ?? 'passed'),
    };
  };

  return {
    steps: steps.map(withDigest),
    notRun: plan.filter((s) => !s.when),
    notSelected: [...skip].filter(
      (id) => stepIds.includes(id) && !selected.some((s) => s.id === id),
    ),
    unknown,
    stopBefore: stopsOf(config),
  };
}

/**
 * The gate's plan. A plan with no precomputed `opts.units` never calls
 * a units selector (a selector is async; cli.mjs awaits selectUnits() first), so a
 * units step runs its own `cmd`, as before units existed.
 */
export const planSteps = (paths, skipIds, opts = {}) =>
  planFor(GATE, paths, { ...opts, skip: skipIds, units: opts.units ?? {} });
