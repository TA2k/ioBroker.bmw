/**
 * Test helpers (no tests in here). Loads src/main.ts with selected modules
 * replaced, so the adapter can be exercised without ioBroker, MQTT broker or network.
 */
import Module from 'node:module';
import * as path from 'node:path';

type ModuleLoad = (request: string, parent: unknown, isMain: boolean) => unknown;

/** Constructor-like factory exported by src/main.ts in compact mode. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tests poke at internals
export type AdapterFactory = (options?: Record<string, unknown>) => any;

/**
 * Load a fresh copy of src/main.ts. Every `require(name)` with `name` in `mocks`
 * returns the mock instead of the real module (only while main.ts is loading).
 * All non-test modules below src/ are reloaded as well, so modules that main.ts
 * delegates to (src/lib/*) also see the mocks of this fixture.
 *
 * @param mocks - Replacement modules keyed by module name.
 * @returns The adapter factory exported by main.ts.
 */
export function loadAdapterFactory(mocks: Record<string, unknown>): AdapterFactory {
  const moduleInternals = Module as unknown as { _load: ModuleLoad };
  const originalLoad = moduleInternals._load;
  moduleInternals._load = function (this: unknown, request: string, parent: unknown, isMain: boolean): unknown {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const mainPath = require.resolve('./main');
    for (const cached of Object.keys(require.cache)) {
      if (cached.startsWith(`${__dirname}${path.sep}`) && !cached.endsWith('.test.ts')) {
        delete require.cache[cached];
      }
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require(mainPath) as AdapterFactory;
  } finally {
    moduleInternals._load = originalLoad;
  }
}
