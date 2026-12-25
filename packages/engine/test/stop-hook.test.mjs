// The Stop hook (`ticket-gate hook stop`) in a synthetic project: a DoD box ticked on the working
// tree, a receipt written by the project's own tree hash, an optional history file. Each case
// spawns the hook and reads its verdict (null = approve, else the block).
import assert from "node:assert/strict";
import { test } from "node:test";

import { PHASE, stopHookProject } from "./stop-hook-project.mjs";

test("GS-1 a tick committed on a tree in the history approves although the receipt is now stale", () => {
  const r = stopHookProject();
  r.history(r.commitWork());
  r.receipt();
  r.put("src/a.txt", "changed\n");
  assert.equal(r.gate(), null);
});

test("GS-3 a tick committed together with unverified code is not settled", () => {
  const r = stopHookProject();
  r.put("src/a.txt", "a\n");
  r.git("add", "src");
  r.git("commit", "-qm", "code");
  r.history(r.hashNow());
  r.receipt();
  r.put("src/b.txt", "b\n");
  r.git("add", "-A");
  r.git("commit", "-qm", "tick and more code");
  const out = r.gate();
  assert.equal(out?.decision, "block");
  assert.match(out.reason, /stale/);
});

test("GS-9 a corrupt history line does not fail settlement", () => {
  const r = stopHookProject();
  r.history("not json", r.commitWork());
  r.receipt();
  r.put("src/a.txt", "changed\n");
  assert.equal(r.gate(), null);
});

test("GS-10 a blame failure leaves the tick unsettled", () => {
  const r = stopHookProject();
  r.history(r.commitWork());
  r.receipt();
  r.put("plans/phase-8.md", "## X-03 other\n\n- [x] eight\n");
  r.put("src/a.txt", "changed\n");
  const out = r.gate();
  assert.equal(out?.decision, "block");
  assert.match(out.reason, /^1 DoD checkbox\(es\)/);
  assert.match(out.reason, /phase-8\.md: eight/);
  assert.doesNotMatch(out.reason, /do it/);
});

const REUSE_MSG =
  /reused step coverage no longer matches its inputs \(an env file or a tool version changed\): re-run `ticket-gate verify`/;
const COVERAGE = "run coverage";

function reusedProject() {
  const r = stopHookProject();
  r.put("src/new.txt", "hello\n");
  r.put(".env.local", "A=1\n");
  const base = r.git("rev-parse", "main").toString().trim();
  r.receipt({
    base,
    results: [
      { id: "check", cmd: "run check", status: "pass" },
      {
        id: "coverage",
        cmd: COVERAGE,
        status: "reused",
        summary: "reused from earlier",
        digest: r.digestOf("coverage", COVERAGE, base),
      },
    ],
  });
  return r;
}

test("GR-2 a gitignored env file changed after the run blocks with the reuse message", () => {
  const r = reusedProject();
  assert.equal(r.gate(), null); // control: untouched inputs approve
  r.put(".env.local", "A=2\n");
  const out = r.gate();
  assert.equal(out?.decision, "block");
  assert.match(out.reason, REUSE_MSG);
});

test("GR-3 an unknown result status blocks and names it", () => {
  const r = stopHookProject();
  r.put("src/new.txt", "hello\n");
  r.receipt({
    ok: true,
    results: [
      { id: "check", cmd: "run check", status: "pass" },
      { id: "e2e", cmd: "run e2e", status: "weird", summary: "s" },
    ],
  });
  const out = r.gate();
  assert.equal(out?.decision, "block");
  assert.match(out.reason, /\[WEIRD\] run e2e/);
});
