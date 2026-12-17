import pkg from '../package.json' with { type: 'json' };

/** The engine's version: `package.json` is the only place it is written. */
export const ENGINE_VERSION: string = pkg.version;
