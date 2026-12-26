# ticket-gate

[![CI](https://github.com/dmitry-prohorov/ticket-gate/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/dmitry-prohorov/ticket-gate/actions/workflows/ci.yml)
[![tests](https://img.shields.io/github/check-runs/dmitry-prohorov/ticket-gate/main?nameFilter=tests&label=tests&logo=github)](https://github.com/dmitry-prohorov/ticket-gate/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-5FA04E?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![runtime dependencies](https://img.shields.io/badge/runtime%20dependencies-0-brightgreen)](packages/engine/package.json)
[![licence](https://img.shields.io/badge/licence-Apache--2.0-blue)](LICENSE)

A verification gate for coding agents. It runs the checks a change requires, records the result against the exact
tree, and stops an agent from declaring work done while that result is missing, stale or red. Your steps live in a
`gate.config.mjs`; the engine knows nothing about your stack.

While the version is `0.x`, a minor release may change the configuration; the [changelog](CHANGELOG.md) says what to replace.

## How it works

```
 agent edits code ──► ticket-gate verify ──► .turbo/ticket-verify.json (the receipt)
                        │ runs only the steps     │ bound to the tree hash,
                        │ the diff selects        │ green or red per step
                        ▼                         ▼
                   PR summary + review map   Stop hook: a newly ticked DoD box needs
                                             a green receipt for this exact tree
```

- **`ticket-gate verify`** diffs the branch against `base`, runs each step whose `when` matches a changed path (or reuses
  a pass recorded on identical inputs), writes the receipt and prints a summary to paste into the pull request.
- **The review map** puts each changed file in HUMAN, GATED or MACHINE, so the reviewer knows what to read.
- **The Stop hook** blocks an agent that ticked a Definition of Done checkbox without a green, current receipt.
- **The push guard** (PreToolUse) lets an agent push its branch and denies force pushes, pushes to `main` and merges.

## Set up

```sh
npm install --save-exact --save-dev @ticket-gate/engine
```

Pin exact versions: the engine runs inside your agent's hooks, so a range would run unreviewed code there.

`gate.config.mjs` at the project root:

```js
import { defineGate } from '@ticket-gate/engine';

export default defineGate({
  steps: [
    { id: 'lint', when: ['src/**'], cmd: 'npm run lint', reuse: { deny: ['*.md'] } },
    { id: 'test', when: ['src/**', 'test/**'], cmd: 'npm test' },
  ],
  reviewMap: {
    rules: [{ id: 'src', tier: 'GATED', reason: 'covered by tests', match: ({ path }) => path.startsWith('src/') }],
  },
  dod: { files: ['tickets/*.md'] },
});
```

`.claude/settings.json`:

```json
{
  "hooks": {
    "Stop": [{ "hooks": [{ "type": "command", "command": "npx --no-install ticket-gate hook stop" }] }],
    "SubagentStop": [{ "hooks": [{ "type": "command", "command": "npx --no-install ticket-gate hook stop" }] }],
    "PreToolUse": [
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "npx --no-install ticket-gate hook pre-tool-use" }] }
    ]
  }
}
```

Add `.turbo/` to `.gitignore`, then:

```sh
npx ticket-gate verify --dry-run   # the plan and the review map; runs nothing
npx ticket-gate verify             # run the selected steps, write the receipt
```

Every key is in the [configuration reference](docs/configuration.md). A complete project to copy:
[examples/basic](examples/basic).

One gap: if the engine is not installed (a fresh clone before `npm install`), `npx` exits 1, which Claude Code treats as
non-blocking. To close it, point the hooks at a script of your own that exits 2 when
`node_modules/@ticket-gate/engine` is absent.

## Commands

| Command | What it does |
|---|---|
| `verify [flags]` | Run the steps the diff requires and write the receipt. |
| `review-map [--base=REF] [--full]` | Which changed files a person must read. |
| `ratchet <name>\|--all [--update]` | Metrics that may only improve (`ratchets`). |
| `score --base=REF` | Run Stryker on the changed files and fail on a mutant their tests let live (`score`). |
| `mutate <id>...\|--changed\|--all [--check]` | Put a known defect in and see that its test goes red (`mutations`). |
| `hook stop\|pre-tool-use` | Hook entry points. |

A pack may add its own. `verify` flags:

| Flag | Effect |
|---|---|
| `--dry-run` | Print the plan (RUN, REUSE, SKIP, HUMAN) and the review map. Runs nothing. |
| `--all` | Every step in full, nothing selected or reused: the nightly or weekly run, from any scheduler or CI cron. |
| `--base=REF` | Measure from the merge base with `REF`. The Stop hook accepts the run only when that is the configured base. |
| `--skip=id1,id2` | Skip steps. The receipt is then not green. |
| `--fresh` | Ignore earlier results. |
| `--timeout=<id>:<sec>` | Raise one step's time limit for this run. |
| `--keep-going` | Run stack steps even after a red step before `stopOnRedBefore`. |

A file that changes while the run is going leaves the receipt not ok: edit after the run, not during it. Committing keeps
a receipt valid; merging or rebasing onto a newer base does not, because that combined tree never ran. The same command works as a CI check (`ticket-gate verify --base=origin/main`, with full history).

## Packages

| Package | What it is |
|---|---|
| [`@ticket-gate/engine`](packages/engine) | The CLI, the configuration API and the hooks. No runtime dependencies. |
| [`@ticket-gate/react`](packages/react) | A React Compiler bailout ratchet. |
| [`@ticket-gate/supabase-next`](packages/supabase-next) | Is the local Supabase stack up for the steps about to run? |

All need Node.js 22 or newer.

## Limits

- **Local trust.** Without CI, a receipt proves the gate passed on the developer's machine.
- **The push guard is not a sandbox.** It stops a well-meaning agent, not an adversary; a server-side branch policy is
  the real lock. It recognises `git` and `gh` only.
- The hooks make no network call and collect no telemetry. Nothing updates itself.

## Contributing

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm test               # every test, offline
pnpm run check          # the tests, then the scrub
```

The scrub (`scripts/scrub.mjs`) scans the tree and every commit for material that does not belong in a public repository
(tokens, project references, user paths, non-public author emails), plus the private denylist named by
`TICKET_GATE_DENYLIST`, if set. Commit with a public noreply address.

Maintainers release with `pnpm run release <version>` (add `--dry-run` to check only) from a clean `main` with `gitleaks`,
`trufflehog` and `TICKET_GATE_DENYLIST`, after writing `## Unreleased` in `CHANGELOG.md`. It commits and tags; pushing the
tag runs the `publish` workflow, which publishes with provenance after a reviewer approves.

## Licence

Apache-2.0. See `LICENSE`.
