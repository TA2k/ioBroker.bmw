import { expect } from 'chai';
import { loadAdapterFactory } from './testHelpers.test';
import { checkAndTriggerReverseGeocode } from './lib/geocode';

const VIN = 'WBY11AA0000000001';

/**
 * Construct a real adapter instance (constructor only, no ioBroker start).
 */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function createInstance() {
  const createAdapter = loadAdapterFactory({
    '@iobroker/adapter-core': {
      Adapter: class {
        on(): void {}
      },
    },
  });
  return createAdapter({});
}

describe('HTTP request timeout', () => {
  it('configures a 30 s timeout on the shared request client', () => {
    const adapter = createInstance();
    expect(adapter.requestClient.defaults.timeout).to.equal(30000);
    expect(adapter.requestClient.defaults.withCredentials).to.equal(true);
  });
});

describe('Periodic telematic update overlap guard', () => {
  /**
   * Adapter prototype with the periodic update dependencies stubbed.
   *
   * @param fetch - Implementation of getTelematicContainer.
   */
  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
  function fixture(fetch: (vin: string) => Promise<unknown>) {
    const adapter = Object.create(Object.getPrototypeOf(createInstance()));
    const debug: string[] = [];
    const fetched: string[] = [];
    Object.assign(adapter, {
      log: {
        info() {},
        warn() {},
        error() {},
        debug: (msg: unknown) => debug.push(String(msg)),
      },
      config: { interval: 10 },
      discoverySucceeded: true,
      discoveryInProgress: false,
      discoveryRetryTimeout: null,
      telematicUpdateInProgress: false,
      vinArray: [VIN],
      containerId: 'cont-123',
      reverseGeocodeTimers: {},
      updateQuotaStates: () => ({ used: 0, remaining: 50 }),
      getTelematicContainer: async (vin: string) => {
        fetched.push(vin);
        return await fetch(vin);
      },
      processTelematicData: async () => {},
      setState: () => {},
      clearInterval: () => {},
      clearTimeout: () => {},
    });
    return { adapter, debug, fetched };
  }

  const telematicData = { telematicData: { 'vehicle.drivetrain.electricEngine.charging.level': { value: 80, timestamp: '2026-12-01T00:00:00Z' } } };

  it('skips an overlapping tick while the previous update is still running', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const f = fixture(async () => {
      await gate;
      return telematicData;
    });

    const first = f.adapter.runPeriodicTelematicUpdate();
    await Promise.resolve();
    expect(f.adapter.telematicUpdateInProgress).to.equal(true);

    await f.adapter.runPeriodicTelematicUpdate();
    expect(f.fetched).to.deep.equal([VIN]);
    expect(f.debug).to.include('Previous periodic telematic data update is still running; skipping this tick');

    release();
    await first;
    expect(f.adapter.telematicUpdateInProgress).to.equal(false);

    await f.adapter.runPeriodicTelematicUpdate();
    expect(f.fetched).to.deep.equal([VIN, VIN]);
  });

  it('clears the in-flight flag after a failed update so the next tick runs', async () => {
    let fail = true;
    const f = fixture(async () => {
      if (fail) {
        throw new Error('network down');
      }
      return telematicData;
    });
    // Errors per VIN are logged inside the cycle; make the cycle itself reject instead.
    f.adapter.updateQuotaStates = () => {
      if (fail) {
        throw new Error('quota state failure');
      }
      return { used: 0, remaining: 50 };
    };

    let rejected = false;
    try {
      await f.adapter.runPeriodicTelematicUpdate();
    } catch {
      rejected = true;
    }
    expect(rejected).to.equal(true);
    expect(f.adapter.telematicUpdateInProgress).to.equal(false);

    fail = false;
    await f.adapter.runPeriodicTelematicUpdate();
    expect(f.fetched).to.deep.equal([VIN]);
    expect(f.adapter.telematicUpdateInProgress).to.equal(false);
  });

  it('continues with later ticks when a per-vehicle fetch rejects', async () => {
    const f = fixture(async () => {
      throw new Error('fetch failed');
    });
    await f.adapter.runPeriodicTelematicUpdate();
    expect(f.adapter.telematicUpdateInProgress).to.equal(false);
    await f.adapter.runPeriodicTelematicUpdate();
    expect(f.fetched).to.deep.equal([VIN, VIN]);
  });

  it('resets the in-flight flag on unload', () => {
    const f = fixture(async () => telematicData);
    f.adapter.telematicUpdateInProgress = true;
    let unloaded = false;
    f.adapter.onUnload(() => {
      unloaded = true;
    });
    expect(unloaded).to.equal(true);
    expect(f.adapter.telematicUpdateInProgress).to.equal(false);
  });
});

describe('Reverse-geocode debounce timer cancellation', () => {
  it('cancels the previous debounce timer with adapter.clearTimeout, not the global clearTimeout', () => {
    const adapterTimers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    const clearedByAdapter: unknown[] = [];
    const adapter: any = {
      config: { reverseGeocode: true },
      log: { info() {}, warn() {}, error() {}, debug() {} },
      lastPosition: {},
      reverseGeocodeTimers: {},
      reversePosition: async () => {},
      setTimeout: (fn: () => void, ms: number) => {
        const handle = { fn, ms, cleared: false };
        adapterTimers.push(handle);
        return handle;
      },
      clearTimeout: (handle: any) => {
        clearedByAdapter.push(handle);
        if (handle) {
          handle.cleared = true;
        }
      },
    };

    const realClearTimeout = globalThis.clearTimeout;
    const globalCleared: unknown[] = [];
    globalThis.clearTimeout = ((handle?: any) => {
      if (handle && typeof handle === 'object' && 'cleared' in handle) {
        globalCleared.push(handle);
        handle.cleared = true;
        return;
      }
      realClearTimeout(handle);
    }) as typeof clearTimeout;
    try {
      checkAndTriggerReverseGeocode(adapter, VIN, 52.52, 13.405);
      checkAndTriggerReverseGeocode(adapter, VIN, 52.53, 13.41);
    } finally {
      globalThis.clearTimeout = realClearTimeout;
    }

    expect(adapterTimers).to.have.lengthOf(2);
    expect(clearedByAdapter).to.deep.equal([adapterTimers[0]]);
    expect(globalCleared).to.have.lengthOf(0);
    expect(adapterTimers[0].cleared).to.equal(true);
    expect(adapterTimers[1].cleared).to.equal(false);
    expect(adapter.reverseGeocodeTimers[VIN]).to.equal(adapterTimers[1]);
  });
});
