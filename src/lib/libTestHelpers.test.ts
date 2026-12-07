/**
 * Shared fakes for the direct unit tests of the src/lib modules (no tests in here).
 * The fakes only implement the adapter members a module declares in its host type.
 */

/** Collected log lines per level. */
export interface FakeLogs {
  info: string[];
  warn: string[];
  error: string[];
  debug: string[];
}

/** Minimal adapter fake: logs, states and objects kept in memory. */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
export function createFakeAdapter(config: Record<string, unknown> = {}) {
  const logs: FakeLogs = { info: [], warn: [], error: [], debug: [] };
  const states = new Map<string, { val: unknown; ack: boolean }>();
  const objects = new Map<string, unknown>();
  const deleted: Array<{ id: string; options?: unknown }> = [];
  const adapter: any = {
    config: { clientId: 'test-client-id', interval: 10, ignorelist: '', reverseGeocode: false, ...config },
    log: {
      info: (msg: unknown) => logs.info.push(String(msg)),
      warn: (msg: unknown) => logs.warn.push(String(msg)),
      error: (msg: unknown) => logs.error.push(String(msg)),
      debug: (msg: unknown) => logs.debug.push(String(msg)),
    },
    setState: (id: string, val: unknown, ack: boolean) => {
      states.set(id, { val, ack });
    },
    setStateAsync: async (id: string, val: unknown, ack: boolean) => {
      states.set(id, { val, ack });
    },
    getStateAsync: async (id: string) => states.get(id) ?? null,
    extendObject: async (id: string, obj: unknown) => {
      objects.set(id, obj);
    },
    getObjectAsync: async (id: string) => objects.get(id) ?? null,
    delObjectAsync: async (id: string, options?: unknown) => {
      deleted.push({ id, options });
      objects.delete(id);
    },
    sleep: async () => {},
  };
  return { adapter, logs, states, objects, deleted };
}

/**
 * Axios-like HTTP error with a response.
 *
 * @param status - HTTP status.
 * @param data - Response body.
 */
export function httpError(status: number, data: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
}
