# @ticket-gate/engine

A verification gate for coding agents: the `ticket-gate` command (`verify`, `review-map`, `ratchet`, `score`,
`mutate`, `hook`), the `defineGate` API that `gate.config.mjs` is written against, and the Claude Code Stop and PreToolUse hooks.
No runtime dependencies; Node.js 22 or newer. The hooks make no network call and collect no telemetry.

```sh
npm install --save-exact --save-dev @ticket-gate/engine@0.1.0-rc.1
```

- Setup and commands: https://github.com/dmitry-prohorov/ticket-gate#readme
- Configuration reference: https://github.com/dmitry-prohorov/ticket-gate/blob/main/docs/configuration.md
- A complete example project: https://github.com/dmitry-prohorov/ticket-gate/tree/main/examples/basic

Licence: Apache-2.0.
