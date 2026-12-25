# @ticket-gate/react

A React Compiler bailout ratchet for `@ticket-gate/engine`. `reactCompiler(options)` from `compiler.mjs` runs
`babel-plugin-react-compiler` over the `.ts` and `.tsx` files of your scan directories and compares what it could not
compile with a baseline file. A new bailout, a skipped component or hook, or a stale baseline entry fails; `--update`
rewrites the baseline.

Every project value (scan directories, exclude pattern, where `@babel/core` and the plugin resolve from, baseline path,
message texts) is an option. Both `@babel/core` and the plugin are resolved from your project.

```js
ratchets: { 'react-compiler': { check: ({ args }) => reactCompiler(options).run(args) } },
```

Licence: Apache-2.0.
