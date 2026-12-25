// The packs' `packCommands` (a name -> function map each pack contributes to the CLI). No import of
// the loaded gate, so config.mjs may import this file while it validates one.

/** Every command the engine CLI itself answers to; a pack may not give one of these names. */
export const ENGINE_COMMANDS = Object.freeze([
  'verify',
  'hook',
  'review-map',
  'ratchet',
  'score',
  'mutate',
]);

const NAME = /^[a-z][a-z0-9-]*$/;

/** The pack commands of a config as `{ [name]: { by, run } }`; `{}` with no pack. */
export function packCommandsOf(config, fail) {
  const out = {};
  for (const { name: by, packCommands } of config.packs ?? []) {
    if (packCommands === undefined || packCommands === null) continue;
    if (typeof packCommands !== 'object' || Array.isArray(packCommands))
      fail('packs', `${by}: packCommands must be an object of name -> function`);
    for (const [name, run] of Object.entries(packCommands)) {
      if (!NAME.test(name) || typeof run !== 'function')
        fail('packs', `${by}: packCommands.${name} must be a function named /^[a-z][a-z0-9-]*$/`);
      if (ENGINE_COMMANDS.includes(name)) fail('packs', `${by} names the engine command "${name}"`);
      if (Object.hasOwn(out, name)) fail('packs', `command "${name}" is given by ${out[name].by} and ${by}`);
      out[name] = { by, run };
    }
  }
  return out;
}
