# Changelog

## Unreleased

## 0.1.0 - 2026-12-26

The tool is about a third of the size of `0.1.0-rc.1`. Removed, with no replacement unless one is named:

- **Mutation registry**: `mutations check|select`, the served and SQL harnesses, filing and field-order rules, `within`. `ticket-gate mutate` is now one small command with the same JSON entries: delete the `retired` ones, turn a `kind: "sql"` entry into a find/replace on its migration with `mutations.rebuild: [{ files, cmd: 'supabase db reset' }]`, and use `mutate --check` and `mutate --changed`.
- **Nightly**: `nightly run|install|status`, the `nightly` key, `nightlyUnits`, the nightly payloads and suite runners. Run `ticket-gate verify --all` from cron, launchd or a CI schedule.
- **Affected end-to-end selection**: `select`, `select check`, the `selection` key, the graph sources, value rules and test runners. Replace the key with `units: affectedSpecs({ specs, areas, full, ignore, alias, cmd, report })` on the step (`@ticket-gate/engine/affected.mjs`); areas move from spec file headers into that object. `verify --dry-run` prints the selection.
- **React render profiler**: `ticket-gate profile`, `reactPack`, `reactProfile`.
- **Ratchets and reports**: the assertions (see `removedLines` below), surface and docs-stale ratchets, `cache-report`, `docs-stale`, the `group` ratchet field (`ratchet --all` runs every ratchet). The duplication and React Compiler ratchets stay.
- **Process rules**: the move-only proof (`move-check`) and the oversize block (`reviewMap.oversize`, `dod.oversize`); the `(human)` tick rule (`dod.human`); the ticket contract (`dod.contract`); a required reason on a Stryker disable.
- **Follow-up register**: `ticket-gate fu` and `followUps`. The files are plain Markdown and stay readable: `grep -l 'status: open' followups/*.md` lists the open ones.
- **Precheck**: `verify --precheck` and `precheck`. Make the quick checks a script of your own (`"precheck": "eslint . && tsc --noEmit"`).
- **Config keys**: `dataPaths`, `toolPrefixes`, `registryFile`, `roles`, `skills`, `docs`, `commands` other than `verify`, `reviewMap.splitHint`, `stacks.*.reset.note`, a step's `notRun`. An unknown top-level key is an error.
- **Imports**: `runAs` of `bin/ticket-gate.mjs` (call `ticket-gate <command>`), `refuseIfHeld` of `lock.mjs`, `ratchet.mjs`, `pack-hooks.mjs`, `runners/*`, `graph/*`, `selection/*`, `nightly/*` and every `checks/*` but `duplication.mjs`.
- **Flags**: `verify --ticket=`, `verify --review-map=full` (use `review-map --full`).
- **Environment**: the old project-specific variable names. Use `TICKET_GATE_*`.

Changed:

- `score.baseInstall` is the install command as a string (`'npm ci'`), and `packageDir` defaults to `.`. The keys `survivors`, `worktreeDir`, `handoff`, `commands` and `noTargets` are gone with fixed values, and so is `pnpmFilterInstall` (write `pnpm install --frozen-lockfile --filter '<package>...'`). Every JavaScript and TypeScript file in `scope` is judged, not `.ts` only, so narrow `scope` or `excluded` if it is too wide.
- `defineGate` fills in step defaults, so `step()` is optional; `reuse` defaults to `false`. `dod` and `reviewMap` are optional: without `dod` the Stop hook approves.
- `@ticket-gate/supabase-next` is the stack preflight: `supabaseNext({ stackPreflight })`, importable from the package root. Gone: `dbSchema` and `db-schema` (`supabase db dump --local -f supabase/schema.sql` writes the same schema to one file), `checks/env-keys.mjs`, `checks/kill-group.mjs`, `runBounded`, `httpAnswers`, `commands.mjs`, the selection, mutation and profile modules, `stack.mjs` (a list of service names) and `step-defaults.mjs`: write those values in your config; and the `mutation-registry` step of the preflight.
- The version of Deno is no longer an input of the steps called `deno-check` and `functions`. After an upgrade of a tool that is not in `package.json`, run `verify --fresh`.
- Messages start with `ticket-gate verify:` instead of `verify:ticket`: change a script that greps for `verify:ticket OK`.
- A step's command finds `node_modules/.bin`, like an npm script.

Fixed:

- `verify` hashed the tree after its steps ran, so a file edited during a long run was recorded as verified. The receipt is now bound to the tree the run started on; if files changed meanwhile it is not ok, lists them in `moved`, and the run exits 1. A step that generates files names them in the new `writes`.
- A green receipt stayed valid after a newer base was merged in or rebased onto, although the combined tree never ran. The tree hash now includes the merge base. Receipts and history of an earlier version are stale once.
- The Stop hook ignored the `base` key when it hashed the tree: with a base branch not called `main`, a commit made after a green run still counted as verified. `master` is now a default too, and `treeHash(base)` takes the base.
- `--base=REF` measures from the merge base with `REF`; an unknown `REF` is an error. A run measured from another base no longer satisfies the Stop hook (`verify --base=HEAD` verified nothing and did).
- With no base branch to compare with (another name than `main` or `master`, a misspelled `base`, a CI clone of one commit) `verify` measured from HEAD, found no committed change and passed. It now exits 2 and says what to set; `base: 'develop'` also finds `origin/develop`.
- `verify` ignored an argument it did not know, so `--dryrun` started the full run. It now exits 2.
- A unit of a `units` step is no longer reused after `gate.config.mjs` changed.

Added:

- `ticket-gate verify --all`: every step in full.
- Review map rules see `removedLines`, for example to send a test that lost an assertion to a person ([examples/basic](examples/basic/gate.config.mjs)).
- `affectedSpecs` (`@ticket-gate/engine/affected.mjs`): the end-to-end specs a change can reach, by import.

## 0.1.0-rc.1 - 2026-11-05

- `@ticket-gate/engine`: first release candidate of the CLI, the configuration API, the Stop and PreToolUse hooks, the receipt and ledger code, the review map and the follow-up register.
- `@ticket-gate/supabase-next`: first release candidate of the Supabase and Next.js pack (stack handling, SQL and end-to-end test selection, ratchets).
