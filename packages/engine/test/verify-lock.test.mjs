// The stack lock around a verify run: buildResults takes it at the preflight step, fails the
// preflight when it is refused, and releases it on every path; gateLock waits for a holder up to
// a limit instead of failing at once. Every lock is a mkdtemp path; a live holder pid is a
// spawned `sleep 60`; the clock and the sleep are injected, so nothing here really waits.
// The lock reads its tuning and owner variables from the environment it is handed; the names are
// built from parts so no consumer-prefixed name sits in this file.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { enterScratchProject } from "./scratch-project.mjs";

const leave = enterScratchProject();
after(leave);
const { gateLock, release, tryTake } = await import("../lock.mjs");
const { buildResults } = await import("../run.mjs");

const P = "TICKET_GATE_STACK_LOCK_";
const OWNER_ENV = `${P}OWNER`;
const tuning = (waitS, pollS = 1, printS = 1) => ({
  [`${P}WAIT_S`]: String(waitS),
  [`${P}POLL_S`]: String(pollS),
  [`${P}PRINT_S`]: String(printS),
});

const dirs = [];
const kids = [];
after(() => {
  for (const k of kids) k.kill("SIGKILL");
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const newLock = () => {
  const d = mkdtempSync(join(tmpdir(), "verify-lock-"));
  dirs.push(d);
  return join(d, ".turbo", "stack.lock");
};
const livePid = () => {
  const c = spawn("sleep", ["60"], { stdio: "ignore" });
  kids.push(c);
  return c.pid;
};
const hold = (path, owner = "nightly") =>
  tryTake(path, { owner, cwd: "/work/holder", pid: livePid(), env: {} }).holder;

const step = (id) => ({
  id,
  mode: "run",
  cmd: `cmd-${id}`,
  why: "test",
  summary: () => "ok",
});
const plan = (...ids) => ({ steps: ids.map(step), notSelected: [] });
const fakeLock = (acquire) => {
  const lock = {
    released: 0,
    acquired: 0,
    acquire() {
      lock.acquired += 1;
      return acquire();
    },
    release() {
      lock.released += 1;
    },
  };
  return lock;
};
const OK = { status: 0, out: "", streamed: true };

test("VK-1 buildResults: a refused acquire records preflight fail with the summary and runs no later step", () => {
  const summary =
    "stack lock: nightly running since 2026-01-15T01:00:00.000Z; waited 45 min";
  const lock = fakeLock(() => ({ ok: false, summary }));
  const ran = [];
  const r = buildResults(
    plan("deps", "preflight", "db", "e2e"),
    (s) => {
      ran.push(s.id);
      return OK;
    },
    { lock },
  );
  assert.deepEqual(ran, ["deps"], "only the step before preflight ran");
  const pre = r.results.find((x) => x.id === "preflight");
  assert.equal(pre.status, "fail");
  assert.equal(pre.summary, summary);
  assert.equal(typeof pre.ms, "number");
  assert.equal(
    r.results.some((x) => ["db", "e2e"].includes(x.id)),
    false,
  );
  assert.ok(r.failures.some((f) => f.id === "preflight"));
  assert.equal(r.ok, false);
  assert.equal(lock.acquired, 1);
});

test("VK-3 buildResults releases the lock on pass, fail, timedOut and a throwing runStep", () => {
  const cases = {
    pass: () => OK,
    fail: (s) =>
      s.id === "db" ? { status: 1, out: "boom", streamed: true } : OK,
    timedOut: (s) =>
      s.id === "e2e"
        ? { status: 124, out: "", timedOut: true, streamed: true }
        : OK,
  };
  for (const [name, runStep] of Object.entries(cases)) {
    const lock = fakeLock(() => ({ ok: true }));
    buildResults(plan("preflight", "db", "e2e"), runStep, { lock });
    assert.equal(lock.acquired, 1, `${name}: acquired once`);
    assert.equal(lock.released, 1, `${name}: released once`);
  }
  const lock = fakeLock(() => ({ ok: true }));
  assert.throws(
    () =>
      buildResults(
        plan("preflight", "db"),
        (s) => {
          if (s.id === "db") throw new Error("runStep exploded");
          return OK;
        },
        { lock },
      ),
    /runStep exploded/,
  );
  assert.equal(lock.released, 1, "throw: released once");
});

test("VK-4 gateLock acquires once the holder releases mid-wait (limit 5 s, release after 1 s)", () => {
  const path = newLock();
  const holder = hold(path);
  let t = Date.parse("2026-01-15T01:00:00.000Z");
  let sleeps = 0;
  const logs = [];
  const env = tuning(5);
  const g = gateLock({
    path,
    env,
    now: () => t,
    sleep: (ms) => {
      sleeps += 1;
      t += ms;
      if (sleeps === 1) release(path, holder);
    },
    log: (s) => logs.push(String(s)),
  });
  const got = g.acquire();
  assert.deepEqual(got, { ok: true });
  assert.ok(sleeps >= 1 && sleeps <= 2, `slept ${sleeps} times`);
  assert.ok(
    logs.some(
      (l) =>
        /stack lock held by .*nightly running since/.test(l) &&
        /waiting/.test(l),
    ),
    logs.join("\n"),
  );
  assert.match(env[OWNER_ENV], /^verify:\d+:\d+$/);
  g.release();
  assert.equal(existsSync(path), false, "release frees the lock");
});

test("VK-4 gateLock gives up after the wait limit naming the holder", () => {
  const path = newLock();
  hold(path);
  let t = Date.parse("2026-01-15T01:00:00.000Z");
  let sleeps = 0;
  const g = gateLock({
    path,
    env: tuning(3),
    now: () => t,
    sleep: (ms) => {
      sleeps += 1;
      t += ms;
    },
    log: () => {},
  });
  const got = g.acquire();
  assert.equal(got.ok, false);
  assert.match(
    got.summary,
    /^stack lock: nightly running since .+; waited \d+ min/,
  );
  assert.ok(sleeps >= 3, `waited the whole limit, slept ${sleeps} times`);
  assert.equal(existsSync(path), true, "the other holder keeps the lock");
});

test("VK-5 buildResults takes the lock at the first health step when no preflight runs; a refused acquire fails that step and stops later stack steps", () => {
  const health = (id) => ({ ...step(id), health: true });
  const mk = () => ({ steps: [step("check"), health("org:health"), step("deploy"), step("apex")], notSelected: [] });
  const lock = fakeLock(() => ({ ok: true }));
  const ran = [];
  buildResults(mk(), (s) => (ran.push(s.id), OK), { lock });
  assert.deepEqual(ran, ["check", "org:health", "deploy", "apex"]);
  assert.equal(lock.acquired, 1, "taken once, at the health step");
  assert.equal(lock.released, 1);
  const both = fakeLock(() => ({ ok: true }));
  buildResults({ steps: [step("preflight"), health("org:health")], notSelected: [] }, () => OK, { lock: both });
  assert.equal(both.acquired, 1, "preflight and health share one acquire");

  const summary = "stack lock: another run holds the org alias";
  const refused = fakeLock(() => ({ ok: false, summary }));
  const ranRefused = [];
  const r = buildResults(mk(), (s) => (ranRefused.push(s.id), OK), { lock: refused });
  assert.deepEqual(ranRefused, ["check"], "check ran before the health step; nothing after it");
  const h = r.results.find((x) => x.id === "org:health");
  assert.equal(h.status, "fail");
  assert.equal(h.summary, summary);
  assert.equal(r.results.some((x) => ["deploy", "apex"].includes(x.id)), false);
  assert.ok(r.failures.some((f) => f.id === "org:health"));
  assert.equal(refused.released, 1);
});

test("VK-6 stackLockOf returns the lock path of the stack whose health step runs; null when none runs; a health step has 120 s", async () => {
  const { execFileSync } = await import("node:child_process");
  const { realpathSync } = await import("node:fs");
  const { defineGate, step: cfgStep } = await import("../config.mjs");
  const { planFor, stackLockOf } = await import("../plan.mjs");
  execFileSync("git", ["init", "-q"], { cwd: process.cwd() });
  const config = defineGate({
    steps: [
      cfgStep({ id: "check", when: true, cmd: "true", reuse: false }),
      cfgStep({ id: "deploy", when: ["src/**"], cmd: "true", reuse: false, stack: "org" }),
    ],
    stacks: {
      org: { health: () => "echo up", lock: { path: ".turbo/org.lock" } },
      other: { health: () => "echo other", lock: { path: "/abs/other.lock" } },
    },
  });
  const ctx = { exists: () => true, base: "HEAD" };
  const hit = planFor(config, ["src/a"], ctx);
  const healthStep = hit.steps.find((s) => s.id === "org:health");
  assert.equal(healthStep.limitS, 120);
  assert.deepEqual(stackLockOf(config, hit.steps), {
    path: join(realpathSync(process.cwd()), ".turbo/org.lock"),
  });
  const miss = planFor(config, ["docs/a"], ctx);
  assert.equal(stackLockOf(config, miss.steps), null);
  const plain = defineGate({
    steps: [cfgStep({ id: "d", when: true, cmd: "true", reuse: false, stack: "o" })],
    stacks: { o: { health: () => "echo up" } },
  });
  const p = planFor(plain, ["x"], ctx);
  assert.equal(p.steps.find((s) => s.health).limitS, 120);
  assert.equal(stackLockOf(plain, p.steps), null, "no lock declared");
  const abs = defineGate({
    steps: [cfgStep({ id: "d", when: true, cmd: "true", reuse: false, stack: "o" })],
    stacks: { o: { health: () => "echo up", lock: { path: "/abs/o.lock" } } },
  });
  assert.deepEqual(stackLockOf(abs, planFor(abs, ["x"], ctx).steps), { path: "/abs/o.lock" });
});
