// The supabase-next pack: the `stack-preflight` command, present when its option is given. The
// version is a digest input: bump it when the command changes behaviour, and every reusable step
// re-runs once.
const isText = (v) => typeof v === 'string' && v !== '';

/**
 * `stackPreflight: { webEnv: { file, missing }, anonKey: { file, name } }`: the web app's env file
 * with the text to print when it is absent, and where the local anon key is.
 */
export function supabaseNext({ stackPreflight: options } = {}) {
  if (options !== undefined) {
    const { webEnv, anonKey } = options;
    if (![webEnv?.file, webEnv?.missing, anonKey?.file, anonKey?.name].every(isText))
      throw new TypeError(
        'supabase-next: stackPreflight needs webEnv { file, missing } and anonKey { file, name }',
      );
  }
  const run = async (args, { root, gate }) => {
    const { stackPreflight } = await import('./checks/stack-preflight.mjs');
    const services = gate.stacks?.supabase?.services ?? {};
    return stackPreflight({
      usage: `usage: ticket-gate stack-preflight --steps=<${Object.keys(services).join(',')}> [--wait=<sec>]`,
      ...options,
      services,
      root,
    }).main(args);
  };
  return {
    name: 'supabase-next',
    version: '0.1.0',
    packCommands: options === undefined ? {} : { 'stack-preflight': run },
  };
}
