// The diff the review map parses must not depend on repo or user git config:
// `diff.noprefix` and `diff.mnemonicPrefix` change the `diff --git a/.. b/..` header the parser
// reads, so the calls force `--src-prefix=a/ --dst-prefix=b/`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { enterScratchProject } from "./scratch-project.mjs";

const leave = enterScratchProject();
const { collect } = await import("../review-map.mjs");
after(leave);

const repo = (key) => {
  const dir = mkdtempSync(join(tmpdir(), "gate-diff-"));
  const git = (...a) => {
    const r = spawnSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a],
      { cwd: dir, encoding: "utf8" },
    );
    assert.equal(r.status, 0, `git ${a.join(" ")}: ${r.stderr}`);
  };
  git("init", "-q", "-b", "main");
  if (key) git("config", key, "true");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/a.mjs"), "const a = 1;\nconst b = 2;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  writeFileSync(join(dir, "src/a.mjs"), "const a = 1;\nconst b = 3;\n");
  return dir;
};

for (const key of [null, "diff.noprefix", "diff.mnemonicPrefix"]) {
  test(`DF-1 changed lines survive ${key ?? "default config"}`, () => {
    const dir = repo(key);
    try {
      const file = collect("HEAD", dir).find((f) => f.path === "src/a.mjs");
      assert.deepEqual(file.addedLines, [{ line: 2, text: "const b = 3;" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
