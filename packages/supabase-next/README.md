# @ticket-gate/supabase-next

Local Supabase stack handling for `@ticket-gate/engine`, for projects on Supabase and Next.js.

```sh
npm install --save-exact --save-dev @ticket-gate/engine@0.1.0-rc.1 @ticket-gate/supabase-next@0.1.0-rc.1
```

```js
import { supabaseNext } from '@ticket-gate/supabase-next';
import { supabaseStack } from '@ticket-gate/supabase-next/checks/stack.mjs';

const stackPreflight = {
  webEnv: { file: '.env.local', missing: '.env.local is missing: cp .env.example .env.local' },
  anonKey: { file: '.env.local', name: 'NEXT_PUBLIC_SUPABASE_ANON_KEY' },
};

export default defineGate({
  steps: [
    { id: 'preflight', when: false, cmd: 'ticket-gate stack-preflight' },   // the engine fills in the step ids
    { id: 'e2e', when: ['app/**', 'supabase/**'], cmd: 'npx playwright test', stack: 'supabase' },
  ],
  stacks: {
    supabase: supabaseStack({
      cmd: 'ticket-gate stack-preflight',
      services: { e2e: ['db', 'kong', 'auth', 'rest', 'realtime', 'inbucket'] },
    }),
  },
  packs: [supabaseNext({ stackPreflight })],
});
```

`ticket-gate stack-preflight --steps=<ids> [--wait=<sec>]` answers in seconds whether the local stack can carry the steps
about to run, and every problem line names the command that fixes it. `services` says which containers each step needs. The
step ids `db` and `seed` (the Postgres port), `integration` (the API and REST with the anon key) and `e2e` (Mailpit, a
stranger on port 3000, the web app's env file) get those extra checks, so use these names.

Licence: Apache-2.0.
