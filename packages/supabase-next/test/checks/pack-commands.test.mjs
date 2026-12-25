// SNC-*: the commands the pack adds through packCommands. Scratch projects import the pack and the
// engine config by file URL and run the real bin, so the exit status is the one a script sees.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { defineGate } from '../../../engine/config.mjs';
import { ENGINE_COMMANDS } from '../../../engine/commands-config.mjs';
import { supabaseNext } from '../../index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PACK = join(HERE, '..', '..');
const BIN = join(PACK, '..', 'engine', 'bin', 'ticket-gate.mjs');
const CONFIG_URL = pathToFileURL(join(PACK, '..', 'engine', 'config.mjs')).href;
const PACK_URL = pathToFileURL(join(PACK, 'index.mjs')).href;
const PREFLIGHT = {
  webEnv: { file: 'web/.env.local', missing: 'copy web/.env.example to web/.env.local' },
  anonKey: { file: 'functions/.env', name: 'ANON_KEY' },
};
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function scratch(config) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gate-snc-')));
  dirs.push(dir);
  writeFileSync(join(dir, 'gate.config.mjs'), config);
  return dir;
}
const run = (cwd, ...args) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8' });

test('SNC-1 supabaseNext gives stack-preflight when its option is given, no engine command, and defineGate accepts the pack', () => {
  const pack = supabaseNext({ stackPreflight: PREFLIGHT });
  assert.deepEqual(Object.keys(pack.packCommands), ['stack-preflight']);
  assert.ok(!ENGINE_COMMANDS.includes('stack-preflight'));
  assert.deepEqual(Object.keys(defineGate({ steps: [], packs: [pack] }).packCommands), ['stack-preflight']);
  assert.deepEqual(supabaseNext().packCommands, {});
});

test("SNC-3 ticket-gate stack-preflight --steps=bogus exits 2 naming the gate's services (unknown step id bogus: use db, e2e) and the default usage", () => {
  const step = (id) =>
    `{ id: ${JSON.stringify(id)}, when: true, cmd: 'run ${id}', why: 'why', summary: () => 'ok', limitS: 10, reuse: { deny: [] }, stack: 'supabase' }`;
  const dir = scratch(`import { defineGate } from ${JSON.stringify(CONFIG_URL)};
import { supabaseNext } from ${JSON.stringify(PACK_URL)};
export default defineGate({
  steps: [${step('db')}, ${step('e2e')}],
  stacks: { supabase: { health: { step: 'db', preflight: () => 'a', ready: () => 'b' }, services: { db: ['db'], e2e: ['db', 'kong'] } } },
  stopOnRedBefore: 'db',
  packs: [supabaseNext({ stackPreflight: ${JSON.stringify(PREFLIGHT)} })],
});
`);
  const r = run(dir, 'stack-preflight', '--steps=bogus');
  assert.equal(r.status, 2, r.stderr);
  assert.equal(
    r.stderr,
    'unknown step id bogus: use db, e2e\nusage: ticket-gate stack-preflight --steps=<db,e2e> [--wait=<sec>]\n',
  );
});

test('SNC-4 stackPreflight without webEnv or anonKey throw TypeError at factory time', () => {
  assert.throws(() => supabaseNext({ stackPreflight: {} }), TypeError);
  assert.throws(
    () => supabaseNext({ stackPreflight: { webEnv: PREFLIGHT.webEnv } }),
    /stackPreflight needs webEnv/,
  );
  assert.throws(
    () => supabaseNext({ stackPreflight: { anonKey: PREFLIGHT.anonKey } }),
    /stackPreflight needs webEnv/,
  );
  assert.throws(
    () => supabaseNext({ stackPreflight: { ...PREFLIGHT, anonKey: { file: 'f', name: '' } } }),
    TypeError,
  );
});
