// INFRA-53 UL-1..5: per-unit reuse for a units step with `units.results`. The digest is injected
// (a string per unit, changed by the test), the ledger is a temp file, runStep is a fake.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { enterScratchProject } from "./scratch-project.mjs";

const leave = enterScratchProject();
after(leave);
const { defineGate, step } = await import("../config.mjs");
const { planFor, selectUnits } = await import("../plan.mjs");
const { appendUnitLedger, readLedger } = await import("../ledger.mjs");
const { planUnitReuse, recordUnitResults, unitLedgerLines } = await import(
  "../unit-reuse.mjs"
);

const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmpLedger = () => {
  const d = mkdtempSync(join(tmpdir(), "unit-ledger-"));
  dirs.push(d);
  return join(d, "units.jsonl");
};

const SEL = {
  mode: "affected",
  why: "changed classes",
  units: [
    { id: "A", inputs: ["a.cls"] },
    { id: "B", inputs: ["b.cls"] },
  ],
};
const digests = { A: "a1", B: "b1" };
const digestOf = (id) => digests[id];

// One run through the engine's own pieces: plan reuse, plan the step, run it with a fake runStep
// that passes A and fails B, then file the ledger lines the way cli.mjs does.
async function gateRun({ path, sel = SEL, fresh = false, digestNow = digestOf }) {
  const config = defineGate({
    steps: [
      step({
        id: "u",
        when: true,
        cmd: "never",
        reuse: false,
        units: {
          select: () => sel,
          cmd: (us) => `run ${us.map((u) => u.id).join(" ")}`,
          results: () => [
            { id: "A", status: "pass" },
            { id: "B", status: "fail" },
          ],
        },
      }),
    ],
  });
  const units = await selectUnits(config, { paths: ["x"], base: "HEAD", exists: () => true, touched: () => true });
  const planned = planUnitReuse(units.u, { stepId: "u", digestOf, ledger: readLedger(path), fresh });
  units.u = planned.sel;
  const plan = planFor(config, ["x"], { units, base: "HEAD", exists: () => true });
  const ran = plan.steps.filter((s) => s.mode === "run").map((s) => s.cmd);
  if (ran.length) {
    const lines = await recordUnitResults(config.steps[0], {
      sel: planned.sel,
      digests: planned.digests,
      ranAt: "2026-01-01T00:00:00.000Z",
      digestNow,
    });
    appendUnitLedger(path, lines);
  }
  return { plan, planned, ran };
}

test("UL-1 a passing unit is reused on an identical digest, a failed or changed one re-runs", async () => {
  const path = tmpLedger();
  const first = await gateRun({ path });
  assert.deepEqual(first.ran, ["run A B"]);
  assert.deepEqual(
    readLedger(path).map((l) => [l.id, l.unit, l.status, l.digest]),
    [["u", "A", "pass", "a1"], ["u", "B", "fail", "b1"]],
  );
  const second = await gateRun({ path });
  assert.deepEqual(second.ran, ["run B"], "A reused, failed B re-runs");
  assert.deepEqual(second.planned.reused.map((r) => r.id), ["A"]);
  assert.match(second.planned.sel.why, /1 reused \(identical digests\)/);
  digests.A = "a2";
  const third = await gateRun({ path });
  assert.deepEqual(third.ran, ["run A B"], "A's digest changed: it runs");
  digests.A = "a1";
});

test("UL-2 full mode and --fresh never reuse", async () => {
  const path = tmpLedger();
  await gateRun({ path });
  const fresh = await gateRun({ path, fresh: true });
  assert.deepEqual(fresh.ran, ["run A B"]);
  assert.deepEqual(fresh.planned.reused, []);
  const full = { mode: "full", why: "needs everything", units: [] };
  const r = planUnitReuse(full, { stepId: "u", digestOf, ledger: readLedger(path) });
  assert.equal(r.sel, full);
  assert.deepEqual(r.reused, []);
  assert.equal(r.digests.size, 0);
});

test("UL-3 every unit reused: the step is not run", async () => {
  const path = tmpLedger();
  appendUnitLedger(path, [
    { id: "u", unit: "A", digest: "a1", status: "pass", ranAt: "t" },
    { id: "u", unit: "B", digest: "b1", status: "pass", ranAt: "t" },
  ]);
  const r = await gateRun({ path });
  assert.deepEqual(r.ran, []);
  assert.equal(r.plan.steps.length, 0);
  assert.equal(r.planned.reused.length, 2);
});

test("UL-4 a throwing results() records nothing; a unit whose digest moved during the run is not recorded", async () => {
  const logs = [];
  const boom = { id: "u", units: { results: () => { throw new Error("no file"); } } };
  const got = await recordUnitResults(boom, { sel: SEL, digests: new Map([["A", "a1"]]), ranAt: "t", digestNow: digestOf, log: (l) => logs.push(l) });
  assert.deepEqual(got, []);
  assert.deepEqual(logs, ["ledger: u units not recorded (no file)"]);
  const lines = unitLedgerLines(
    "u",
    [{ id: "A", status: "pass" }, { id: "B", status: "pass" }, { id: "C", status: "skipped" }],
    { digests: new Map([["A", "a1"], ["B", "b1"], ["C", "c1"]]), ranAt: "t", digestNow: (id) => (id === "B" ? "moved" : digests[id] ?? "c1") },
  );
  assert.deepEqual(lines.map((l) => l.unit), ["A"], "B moved, C did not pass or fail");
});

test("UL-5 config rejects a non-function results, a lock on a stack without a function health", () => {
  const base = (units) => step({ id: "u", when: true, cmd: "x", reuse: false, units });
  const sel = () => SEL;
  const cmd = () => "x";
  assert.throws(() => defineGate({ steps: [base({ select: sel, cmd, results: "nope" })] }), /units\.results must be a function/);
  const withStack = (stack) =>
    defineGate({ steps: [step({ id: "u", when: true, cmd: "x", reuse: false })], stacks: { s: stack } });
  assert.throws(() => withStack({ lock: { path: "p" }, health: { step: "u", preflight: () => "x" } }), /needs a function health/);
  assert.doesNotThrow(() => withStack({ lock: { path: "p" }, health: () => "x" }));
});

test("UL-6 unitDigest moves with the unit's inputs, gate.config.mjs, the base, node, a pack and an env file, and with nothing else", async () => {
  const { unitDigest } = await import("../digest.mjs");
  const state = {
    base: "b1",
    versions: { node: "v22" },
    packs: ["p@1"],
    env: [[".env.local", "e1"]],
    entries: [["a.cls", "1"], ["b.cls", "1"], ["gate.config.mjs", "1"]],
  };
  const of = (over = {}) => unitDigest("u", "A", ["a.cls"], { state: { ...state, ...over } });
  const entries = (path) => ({ entries: state.entries.map(([p, s]) => [p, p === path ? "2" : s]) });
  assert.equal(of(), of());
  assert.equal(of(entries("b.cls")), of(), "another unit's input");
  for (const [what, over] of Object.entries({
    input: entries("a.cls"),
    config: entries("gate.config.mjs"),
    base: { base: "b2" },
    node: { versions: { node: "v24" } },
    pack: { packs: ["p@2"] },
    env: { env: [[".env.local", "e2"]] },
  }))
    assert.notEqual(of(over), of(), what);
});
