# Configuration reference

A project's gate is the default export of `gate.config.mjs` at the repository root:

```js
import { defineGate } from '@ticket-gate/engine';

export default defineGate({ /* keys below */ });
```

It may also be a one-line re-export (`export { default } from './tools/gate/config.mjs';`); paths inside stay relative to
the project root. `defineGate` validates the object: an unknown key or a bad value throws
`gate.config: <key>: <what is wrong>`. Only `steps` is needed for `verify` and the hooks.

| Key | Default |
|---|---|
| [`steps`](#steps) | required |
| [`reviewMap`](#reviewmap) | every file HUMAN |
| [`dod`](#dod) | none: the Stop hook approves |
| `base` | `main`, else `master`: the branch this one is compared with, from their merge base. Local first, then on `origin`; with neither, `verify` stops. |
| `pushGuard` | `{ protected: ['main', 'master'] }` |
| [`stacks`, `stopOnRedBefore`, `stackHint`](#stacks) | none |
| [`ratchets`, `score`, `mutations`, `commands`, `packs`](#other-keys) | none |

## steps

An ordered array.

```js
{
  id: 'test',                          // unique; used by --skip, --timeout and the receipt
  when: ['src/**', 'test/**'],         // which changed paths select the step
  cmd: 'npm test',                     // run in a shell at the project root
  reuse: { deny: ['*.md', 'docs/'] },  // omit to rerun every time
  summary: { pick: [/^ℹ pass \d+/] },  // the line kept in the receipt and the PR summary
}
```

| Field | Meaning |
|---|---|
| `id`, `cmd` | Required. `cmd` is a string or `(ctx) => string`. |
| `when` | Required. `true`, a glob list, or `(ctx) => boolean`. `ctx` is `{ paths, base, all, exists(path), touched(prefix) }`; `all` is true under `verify --all`; `base` is the full sha of the merge base. |
| `reuse` | `false` (default) or `{ deny: string[] }`: reuse the last pass recorded on the same inputs. `deny` lists paths that cannot affect the step: `'dir/'` a prefix, `'*.md'` a suffix, `'a/**/*.x'` a suffix under a prefix, anything else an exact path. |
| `summary` | `(out) => string` or `{ pick: RegExp[] }`, the last line that matches. Default: the last output line. For Turborepo pass `allTasksLines` from the package root: it keeps every `Tasks:` line. |
| `failSummary` | `(out) => string` for a red step. Default: the first line that looks like an error. |
| `limitS` | Time limit in seconds, default 600. |
| `why` | Text in the plan. |
| `writes` | Globs of files the step generates outside `.gitignore` (types, a schema dump). They may change during the run; any other path that does leaves the receipt not ok. Put the step before the ones that read those files. |
| `human: true` | A step a person runs. Printed and recorded, never run; no `reuse` or `limitS`. |
| `stack` | A key of `stacks`. |
| `units` | `{ select(ctx), cmd(units, sel), results?({ sel }) }`: run a subset, for example the affected tests. `select` returns `{ mode: 'affected' \| 'full', units: [{ id, inputs }], why }`; an affected selection with no unit skips the step, and a full one calls `cmd([], sel)`. With `results` returning `[{ id, status: 'pass' \| 'fail' }]`, a unit that passed on identical inputs is not run again. |

### Affected end-to-end specs

When the full end-to-end run is too slow for every ticket, `affectedSpecs` is a ready `units` that runs the specs a change
can reach:

```js
import { affectedSpecs } from '@ticket-gate/engine/affected.mjs';

const e2e = (files) => ['npx playwright test', ...files].join(' ');   // an empty list is the full run

{
  id: 'e2e',
  when: ['src/**', 'e2e/**', 'package-lock.json'],
  cmd: e2e([]),
  units: affectedSpecs({
    specs: ['e2e/**/*.spec.ts'],
    areas: {
      cart: { entries: ['src/app/cart/**'], specs: ['e2e/cart*.spec.ts'] },
      login: { entries: ['src/app/login/**'], specs: ['e2e/login.spec.ts'] },
    },
    full: ['package-lock.json', 'playwright.config.ts', 'src/app/layout.tsx'],
    ignore: ['docs/**', '**/*.test.ts'],
    alias: { '@/': 'src/' },
    cmd: e2e,
    report: '.turbo/e2e.json',        // optional: the file of Playwright's JSON reporter
  }),
}
```

A changed path selects each area whose entry files import it, directly or not, and each spec that imports it. A spec in no
area always runs. A path no area reaches, a deleted file, an unresolved import or a `full` path selects every spec, so a
gap in the map costs time, not a missed test. With `report`, a rerun after one red spec runs only that spec. What the
imports do not show (an API another area calls, seed data) belongs in `full`; run `ticket-gate verify --all` on a schedule
to catch the rest.

Globs: `**` crosses directories (`a/**/b` also matches `a/b`), `*` and `?` stay within one segment, `{a,b}` alternates.

## reviewMap

Every changed path goes into one tier: `HUMAN` (a person reads every line), `GATED` (a person reads only what a gate
flags) or `MACHINE` (the gates cover it).

```js
reviewMap: {
  rules: [
    { id: 'eval', tier: 'HUMAN', reason: 'adds eval',
      match: ({ addedLines }) => addedLines.some(({ text }) => text.includes('eval(')) },
    { id: 'src', tier: 'GATED', reason: 'covered by tests', match: ({ path }) => path.startsWith('src/') },
    { id: 'tests', tier: 'MACHINE', reason: 'tests', match: ({ path }) => path.startsWith('test/') },
  ],
  sizeExcluded: ['tests', 'docs/**'],
  humanLines: [{ match: 'migrations/**', line: 'run the migration on a copy of production first' }],
}
```

| Field | Meaning |
|---|---|
| `rules` | `{ id, tier, reason, match(file) }`. The first match wins, so put HUMAN rules first; an unmatched path is HUMAN. `reason` is a string or `(file) => string`. `file` is `{ path, added, removed, addedLines: [{ line, text }], removedLines: [text], lines, depsChanged }`; `lines` is both together, and `depsChanged` is about a `package.json`. [examples/basic](../examples/basic/gate.config.mjs) has a rule for a test that lost an assertion. |
| `sizeExcluded` | Rule ids or globs whose lines do not count toward the diff size. |
| `humanLines` | `{ match: glob or RegExp, line }`: an instruction printed for the reviewer. |
| `warn` | Changed lines above which `verify` suggests splitting (default 800). |

## dod

```js
dod: { files: ['tickets/phase-*.md'] }
```

The Markdown files that hold Definition of Done checkboxes. A box is **newly ticked** when its text was not ticked at the
merge base. With a newly ticked box, the Stop hook requires `.turbo/ticket-verify.json` to exist, be green and describe
the current tree (and each reused result's inputs to be unchanged). A tick committed on a tree that an earlier green run
recorded needs no new receipt. A glob that matches no file blocks, so a typo cannot switch the check off.

## pushGuard

```js
pushGuard: { protected: ['main', 'master', 'release'] }
```

The PreToolUse hook denies a push to a protected branch (including a bare `git push` while one is checked out), a force
push, `--mirror`, `--all`, `--prune`, deleting a remote branch, `gh pr merge`, `gh pr close`, `gh repo sync`, a writing
`gh api` call and the MCP `git_push` tool. Pushing a feature branch and editing its pull request stay allowed.

It sees one Bash string, so a push hidden in a script is not seen. With an unreadable config it denies pushes.

## stacks

A service some steps need running: a local database, a dev server. One lock per stack keeps two runs off it.

```js
stacks: {
  db: {
    health: (stepIds) => 'pg_isready -h localhost',   // planned as step `db:health` before the first db step
    reset: { step: 'db-reset', before: ['e2e'], satisfiedBy: ['migrate'] },
    services: { e2e: ['db', 'api'] },                 // services each step needs, for a preflight
  },
},
stopOnRedBefore: ['migrate'],   // a red earlier step stops the stack steps from here on
```

- `health` is a function of the step ids (returning a command) or `{ step, preflight(ids), ready?(ids) }`.
- `lock: { path }` moves the lock.
- `reset.step` runs before a step in `reset.before`, unless one in `reset.satisfiedBy` runs.
- `stackHint: (stepId) => string` prints a diagnosis command when a stack step is red.

## Other keys

**`ratchets`**: metrics that may only improve.

```js
ratchets: {
  'max-lines': {
    baseline: 'gate/max-lines.json',   // optional, passed to check
    check: async ({ root, args, update, baseline }) => ({ code: 0, lines: ['max-lines: ok'] }),
  },
},
```

Ready-made: `duplication` in `@ticket-gate/engine/checks/duplication.mjs` (needs `jscpd`) and `reactCompiler` in
`@ticket-gate/react/compiler.mjs`.

**`score`**: a mutation score gate on the changed files: no surviving mutant on a changed line, a new file at the floor,
no mutant the base killed now surviving. It compares against a base worktree. It is a command, not a step; add it as a
step (`cmd: (ctx) => 'ticket-gate score --base=' + ctx.base`) if every run should pay for it.

```js
import { stryker } from '@ticket-gate/engine/score/adapters/stryker.mjs';

score: {
  scope: /^src\//,                 // files that may be mutated: JavaScript and TypeScript, never a test file
  adapter: stryker({ branchCmd: ['npx', 'stryker', 'run'], config: 'stryker.config.json',
                     reportPath: '.turbo/mutation/report.json' }),   // where Stryker's json reporter writes
  baseInstall: 'npm ci',           // run once in the base worktree
  newFileMin: 80,                  // floor for a new file; the default
}
```

Optional: `extra` (paths outside `scope`), `excluded` (a RegExp), and `packageDir`, also given to `stryker()`, for a package
below the repository root. The surviving mutants are in `.turbo/mutation-survivors.md`.

**`mutations`**: defects written by hand, each with the test that must catch it. For what a generated-mutant tool does not
reach: UI, SQL, end-to-end specs, scripts.

```js
mutations: {
  dir: 'mutations',                                                       // *.json, subfolders too; entries below
  rebuild: [{ files: ['supabase/migrations/**'], cmd: 'supabase db reset' }],   // run with the defect in, and after it is out
  defer: /playwright/,                                                    // tests `--changed` leaves to `--all`
  limitS: 300,                                                            // per command
  lock: true,                                                             // hold the stack lock
}
```

```json
{ "CART-3/total": {
    "file": "src/cart/total.ts", "find": "sum + item.price * item.qty", "replace": "sum + item.price",
    "test": "npx vitest run src/cart/total.test.ts -t 'multiplies by quantity'" } }
```

`ticket-gate mutate CART-3` proves each test green, puts the defect in, expects red, and puts the file back (after Ctrl-C
too; a killed run is cleaned up by the next `mutate` or `verify`). `find` must occur exactly once; `--check` only tests that.
`--changed[=REF]` takes the entries whose code, test or text the branch changed; a name filter in `test`
(`-t`, `-g`, `--grep`, `--test-name-pattern`) narrows the test to its own block of the file. As a step:
`{ id: 'mutate', when: ['src/**', 'mutations/**'], cmd: ({ all }) => 'ticket-gate mutate ' + (all ? '--all' : '--changed') }`.
Do not edit or verify in the same checkout while it runs.

**`commands`**: `{ verify: 'npm run verify' }`, what messages tell a reader to run.

**`packs`**: `[supabaseNext({ ... })]`. A pack has a `name`, a `version` and optionally `packCommands` (name to
`(args, { root, gate }) => code`). See the [package READMEs](../packages).

## Environment variables

| Variable | Effect |
|---|---|
| `TICKET_GATE_ROOT` | The project root, instead of searching upward for `gate.config.mjs`. |
| `TICKET_GATE_CONFIG_DIR` | Load `gate.config.mjs` from this directory, root unchanged. |
| `TICKET_GATE_STACK_LOCK_{PATH,WAIT_S,POLL_S,PRINT_S}` | Where the stack lock is and how long a run waits for it. |

## Files

`.ticket-gate/tree.json` (`{ "exclude": ["docs/tasks"] }`) leaves directories out of the tree hash, so editing them does
not make a receipt stale.

Everything the gate writes is under `.turbo/`, which belongs in `.gitignore`:

| File | What it holds |
|---|---|
| `ticket-verify.json` | The receipt: `treeHash`, `ranAt`, `base`, `ok`, `results`, `size`; `moved` when files changed during the run. |
| `ticket-verify-failures.md` | Which tests failed, where, and the message. |
| `verify-steps/<id>.log` | Each step's full output. |
| `ticket-verify-history.jsonl`, `-steps.jsonl`, `-units.jsonl` | Earlier green trees and results that `reuse` draws on. |
| `review-map.json` | The last review map. |
