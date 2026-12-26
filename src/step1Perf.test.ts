import { expect } from 'chai';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Json2iob from 'json2iob';
import { loadAdapterFactory } from './testHelpers.test';
import { handleMQTTMessage } from './lib/mqttStream';
import { reversePosition } from './lib/geocode';

const VIN = 'WBY11AA0000000001';

interface StoredState {
  val: unknown;
  ack: boolean;
  writes: number;
}

/**
 * In-memory states/objects DB with js-controller semantics for setState and setStateChanged:
 * setState always writes, setStateChanged only writes when no state exists or the value differs (strict !==).
 */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function createStateDb() {
  const states = new Map<string, StoredState>();
  const objects = new Map<string, unknown>();
  const objectWrites: string[] = [];
  const stateWrites: string[] = [];
  const write = (id: string, val: unknown, ack: boolean): void => {
    const previous = states.get(id);
    states.set(id, { val, ack, writes: (previous?.writes ?? 0) + 1 });
    stateWrites.push(id);
  };
  const db = {
    log: { info() {}, warn() {}, error() {}, debug() {}, silly() {} },
    setStateAsync: async (id: string, state: unknown, ack?: boolean) => {
      const isObject = state !== null && typeof state === 'object';
      write(id, isObject ? (state as { val: unknown }).val : state, isObject ? !!(state as { ack?: boolean }).ack : !!ack);
    },
    setStateChangedAsync: async (id: string, state: unknown, ack?: boolean) => {
      const isObject = state !== null && typeof state === 'object';
      const val = isObject ? (state as { val: unknown }).val : state;
      const ackValue = isObject ? !!(state as { ack?: boolean }).ack : !!ack;
      const previous = states.get(id);
      if (!previous || previous.val !== val) {
        write(id, val, ackValue);
      }
    },
    extendObjectAsync: async (id: string, obj: unknown) => {
      objects.set(id, obj);
      objectWrites.push(id);
    },
    delObjectAsync: async (id: string) => {
      objects.delete(id);
    },
    getStateAsync: async (id: string) => states.get(id) ?? null,
  };
  return { db, states, objects, objectWrites, stateWrites };
}

/**
 * Construct a real adapter instance (constructor only, no ioBroker start) backed by the in-memory DB.
 */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function createInstance(db: Record<string, unknown>) {
  class MockAdapter {
    log: unknown;
    constructor() {
      this.log = db.log;
    }
    on(): void {}
  }
  const createAdapter = loadAdapterFactory({
    '@iobroker/adapter-core': { Adapter: MockAdapter },
  });
  const adapter = createAdapter({});
  Object.assign(adapter, db);
  adapter.json2iob = new Json2iob(adapter);
  adapter.description = {};
  adapter.states = {};
  return adapter;
}

const SOC = 'vehicle.drivetrain.electricEngine.charging.level';
const telematic = (soc: unknown, timestamp: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  [SOC]: { value: soc, timestamp },
  ...extra,
});

describe('Step 1: write-on-change for telemetry (json2iob setStateChanged)', () => {
  it('writes every value on the first telemetry payload after startup', async () => {
    const s = createStateDb();
    const adapter = createInstance(s.db);
    await adapter.processTelematicData(VIN, telematic(80, '2026-12-01T10:00:00Z'));
    expect(s.states.get(`${VIN}.stream.${SOC}.value`)).to.include({ val: 80, ack: true, writes: 1 });
    expect(s.states.get(`${VIN}.stream.${SOC}.timestamp`)).to.include({ val: '2026-12-01T10:00:00Z', ack: true, writes: 1 });
  });

  it('does not rewrite unchanged telemetry values on repeated polls or MQTT messages', async () => {
    const s = createStateDb();
    const adapter = createInstance(s.db);
    await adapter.processTelematicData(VIN, telematic(80, '2026-12-01T10:00:00Z'));
    const writesAfterFirst = s.stateWrites.length;
    expect(writesAfterFirst).to.be.greaterThan(0);

    // Same REST poll result again, and the same data via the MQTT path (with channelName option).
    await adapter.processTelematicData(VIN, telematic(80, '2026-12-01T10:00:00Z'));
    await adapter.processTelematicData(VIN, telematic(80, '2026-12-01T10:00:00Z'), { channelName: 'MQTT Stream Data' });
    expect(s.stateWrites.length).to.equal(writesAfterFirst);
  });

  it('does not recreate objects on repeated payloads (json2iob creation cache)', async () => {
    const s = createStateDb();
    const adapter = createInstance(s.db);
    await adapter.processTelematicData(VIN, telematic(80, '2026-12-01T10:00:00Z'));
    const objectsAfterFirst = s.objectWrites.length;
    expect(objectsAfterFirst).to.be.greaterThan(0);
    await adapter.processTelematicData(VIN, telematic(80, '2026-12-01T10:00:00Z'));
    await adapter.processTelematicData(VIN, telematic(81, '2026-12-01T10:05:00Z'));
    expect(s.objectWrites.length).to.equal(objectsAfterFirst);
  });

  it('writes changed values and keeps ack=true', async () => {
    const s = createStateDb();
    const adapter = createInstance(s.db);
    await adapter.processTelematicData(VIN, telematic(80, '2026-12-01T10:00:00Z'));
    await adapter.processTelematicData(VIN, telematic(75, '2026-12-01T10:00:00Z'));
    expect(s.states.get(`${VIN}.stream.${SOC}.value`)).to.include({ val: 75, ack: true, writes: 2 });
  });

  it('writes a newer BMW timestamp even when the value itself is unchanged', async () => {
    const s = createStateDb();
    const adapter = createInstance(s.db);
    await adapter.processTelematicData(VIN, telematic(80, '2026-12-01T10:00:00Z'));
    await adapter.processTelematicData(VIN, telematic(80, '2026-12-01T10:30:00Z'));
    expect(s.states.get(`${VIN}.stream.${SOC}.value`)).to.include({ val: 80, writes: 1 });
    expect(s.states.get(`${VIN}.stream.${SOC}.timestamp`)).to.include({ val: '2026-12-01T10:30:00Z', ack: true, writes: 2 });
  });

  it('writes when the stored value is null and when the type changes', async () => {
    const s = createStateDb();
    const adapter = createInstance(s.db);
    await adapter.processTelematicData(VIN, telematic(80, '2026-12-01T10:00:00Z'));

    // Stored state exists but has no value (null) -> must be written.
    s.states.set(`${VIN}.stream.${SOC}.value`, { val: null, ack: true, writes: 1 });
    await adapter.processTelematicData(VIN, telematic(80, '2026-12-01T10:00:00Z'));
    expect(s.states.get(`${VIN}.stream.${SOC}.value`)).to.include({ val: 80, writes: 2 });

    // Type transition number -> string is a change.
    await adapter.processTelematicData(VIN, telematic('INVALID', '2026-12-01T10:00:00Z'));
    expect(s.states.get(`${VIN}.stream.${SOC}.value`)).to.include({ val: 'INVALID', writes: 3 });

    // Type transition string -> boolean.
    await adapter.processTelematicData(VIN, telematic(true, '2026-12-01T10:00:00Z'));
    expect(s.states.get(`${VIN}.stream.${SOC}.value`)).to.include({ val: true, writes: 4 });
  });

  it('still forwards unchanged telemetry to ABRP and Spritmonitor', async () => {
    const s = createStateDb();
    const adapter = createInstance(s.db);
    const abrp: unknown[] = [];
    const spritmonitor: unknown[] = [];
    adapter.abrp = { handleTelemetry: (_vin: string, data: unknown) => abrp.push(data) };
    adapter.spritmonitor = { handleTelemetry: (_vin: string, data: unknown) => spritmonitor.push(data) };

    const payload = telematic(80, '2026-12-01T10:00:00Z');
    await adapter.processTelematicData(VIN, payload);
    await adapter.processTelematicData(VIN, payload);
    await adapter.processTelematicData(VIN, payload);

    expect(abrp).to.have.lengthOf(3);
    expect(spritmonitor).to.have.lengthOf(3);
    expect(abrp[2]).to.equal(payload);
    expect(s.states.get(`${VIN}.stream.${SOC}.value`)).to.include({ writes: 1 });
  });

  it('still updates lastStreamUpdate and triggers reverse geocoding for repeated identical MQTT messages', async () => {
    const s = createStateDb();
    const adapter = createInstance(s.db);
    const positions: string[] = [];
    Object.assign(adapter, {
      vinArray: [VIN],
      createVehicleStates: async () => {},
      checkPositionFromData: (vin: string) => positions.push(vin),
      setState: (id: string, val: unknown, ack: boolean) => {
        void s.db.setStateAsync(id, val, ack);
      },
    });
    const message = Buffer.from(JSON.stringify({ vin: VIN, data: telematic(80, '2026-12-01T10:00:00Z') }));

    await handleMQTTMessage(adapter, `gcid/${VIN}`, message);
    const firstUpdate = s.states.get(`${VIN}.lastStreamUpdate`)?.val;
    await new Promise(resolve => setTimeout(resolve, 5));
    await handleMQTTMessage(adapter, `gcid/${VIN}`, message);

    expect(positions).to.deep.equal([VIN, VIN]);
    expect(s.states.get(`${VIN}.lastStreamUpdate`)?.writes).to.equal(2);
    expect(s.states.get(`${VIN}.lastStreamUpdate`)?.val).to.not.equal(undefined);
    expect(firstUpdate).to.be.a('string');
    expect(s.states.get(`${VIN}.stream.${SOC}.value`)).to.include({ val: 80, writes: 1 });
  });

  it('writes reverse-geocoded address values only when they change', async () => {
    const s = createStateDb();
    const adapter = createInstance(s.db);
    // reversePosition uses axios directly; stub the module-level request via the adapter json2iob only.
    const axios = require('axios');
    const originalGet = axios.get;
    let city = 'Berlin';
    axios.get = async () => ({
      data: { display_name: 'x', address: { road: 'Main Street', house_number: '1', postcode: '10115', city, country: 'Germany' } },
    });
    try {
      await reversePosition(adapter, 52.52, 13.405, VIN);
      await reversePosition(adapter, 52.52, 13.405, VIN);
      expect(s.states.get(`${VIN}.position.address.city`)).to.include({ val: 'Berlin', ack: true, writes: 1 });
      city = 'Potsdam';
      await reversePosition(adapter, 52.4, 13.06, VIN);
      expect(s.states.get(`${VIN}.position.address.city`)).to.include({ val: 'Potsdam', writes: 2 });
    } finally {
      axios.get = originalGet;
    }
  });

  it('does not keep an in-memory value cache that would need clearing on unload', async () => {
    const s = createStateDb();
    const adapter = createInstance(s.db);
    Object.assign(adapter, {
      reverseGeocodeTimers: {},
      clearInterval: () => {},
      clearTimeout: () => {},
      setState: () => {},
    });
    await adapter.processTelematicData(VIN, telematic(80, '2026-12-01T10:00:00Z'));
    adapter.onUnload(() => {});
    // After unload/restart the comparison is done against the states DB, so unchanged values stay skipped.
    await adapter.processTelematicData(VIN, telematic(80, '2026-12-01T10:00:00Z'));
    expect(s.states.get(`${VIN}.stream.${SOC}.value`)).to.include({ writes: 1 });
  });
});

describe('Step 1: narrowed state subscriptions', () => {
  const CONTROL_PATTERNS = ['*.remote.*', '*.abrp.sendNow', '*.spritmonitor.checkNow'];

  /**
   * Match an ioBroker subscription pattern the way js-controller does
   * (pattern2RegEx: `*` -> `.*`, anchored unless the pattern starts/ends with `*`).
   *
   * @param pattern - Subscription pattern relative to the adapter namespace.
   * @param id - State id relative to the adapter namespace.
   */
  function matches(pattern: string, id: string): boolean {
    const escaped = pattern.replace(/[-/\\^$+?.()|[\]{}]/g, '\\$&').replace(/\*/g, '.*');
    const regex = new RegExp((pattern.startsWith('*') ? '' : '^') + escaped + (pattern.endsWith('*') ? '' : '$'));
    return regex.test(id);
  }

  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
  function createReadyFixture() {
    const subscriptions: string[] = [];
    class MockAdapter {
      config: Record<string, unknown>;
      log: Record<string, () => void>;
      constructor() {
        this.config = { clientId: 'test-client-id', interval: 0 };
        this.log = { info() {}, warn() {}, error() {}, debug() {} };
      }
      on(): void {}
      subscribeStates(pattern: string): void {
        subscriptions.push(pattern);
      }
      setState(): void {}
      async setStateAsync(): Promise<void> {}
      async getStateAsync(): Promise<null> {
        return null;
      }
    }
    const createAdapter = loadAdapterFactory({ '@iobroker/adapter-core': { Adapter: MockAdapter } });
    const adapter = createAdapter({});
    adapter.initializeAbrp = async () => {};
    adapter.initializeSpritmonitor = async () => {};
    adapter.initializeTelematicData = () => {};
    adapter.updateQuotaStates = () => ({ used: 0, remaining: 50 });
    adapter.login = async () => false;
    adapter.refreshToken = async () => false;
    return { adapter, subscriptions };
  }

  it('subscribes only the control state patterns instead of all states', async () => {
    const f = createReadyFixture();
    await f.adapter.onReady();
    expect(f.subscriptions).to.not.include('*');
    expect(f.subscriptions).to.deep.equal(CONTROL_PATTERNS);
  });

  it('covers every writable control state handled by onStateChange', () => {
    const handled = [
      `${VIN}.remote.fetchViaAPI`,
      `${VIN}.remote.basicData`,
      `${VIN}.remote.chargingHistory`,
      `${VIN}.remote.image`,
      `${VIN}.remote.locationBasedChargingSettings`,
      `${VIN}.remote.smartMaintenanceTyreDiagnosis`,
      `${VIN}.abrp.sendNow`,
      `${VIN}.spritmonitor.checkNow`,
    ];
    for (const id of handled) {
      expect(CONTROL_PATTERNS.some(pattern => matches(pattern, id)), id).to.equal(true);
    }
    for (const id of [`${VIN}.stream.${SOC}.value`, `${VIN}.lastStreamUpdate`, 'info.connection', `${VIN}.abrp.status`]) {
      expect(CONTROL_PATTERNS.some(pattern => matches(pattern, id)), id).to.equal(false);
    }
  });

  it('defines write: true only for the remote buttons and the ABRP/Spritmonitor buttons', () => {
    const libDir = path.join(__dirname, 'lib');
    const sources = [path.join(__dirname, 'main.ts'), ...fs.readdirSync(libDir).filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts')).map(f => path.join(libDir, f))];
    const writableFiles: string[] = [];
    let literalButtons = 0;
    for (const file of sources) {
      const text = fs.readFileSync(file, 'utf8');
      const count = (text.match(/write:\s*true/g) ?? []).length;
      if (count > 0) {
        writableFiles.push(`${path.basename(file)}:${count}`);
      }
      literalButtons += (text.match(/role: 'button',\s*read: false,\s*write: true/g) ?? []).length;
    }
    // vehicles.ts: one literal for all `${vin}.remote.${endpoint.name}` buttons; abrpStates/spritmonitorStates: sendNow/checkNow.
    expect(writableFiles.sort()).to.deep.equal(['abrpStates.ts:1', 'spritmonitorStates.ts:1', 'vehicles.ts:1']);
    expect(literalButtons).to.equal(3);
    // The dynamic ABRP/Spritmonitor definitions pass the per-state flag through.
    expect(fs.readFileSync(path.join(libDir, 'abrpStates.ts'), 'utf8')).to.include('write: state.write');
    expect(fs.readFileSync(path.join(libDir, 'spritmonitorStates.ts'), 'utf8')).to.include('write: state.write');
  });

  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
  function createChangeFixture() {
    const adapter = Object.create(Object.getPrototypeOf(createReadyFixture().adapter));
    const writes: Array<{ id: string; val: unknown; ack: boolean }> = [];
    const remoteCalls: string[] = [];
    const abrpCalls: string[] = [];
    const spritmonitorCalls: string[] = [];
    Object.assign(adapter, {
      log: { info() {}, warn() {}, error() {}, debug() {} },
      setState: (id: string, val: unknown, ack: boolean) => writes.push({ id, val, ack }),
      setStateAsync: async (id: string, val: unknown, ack: boolean) => {
        writes.push({ id, val, ack });
      },
      handleRemoteApiCall: async (vin: string, button: string) => {
        remoteCalls.push(`${vin}/${button}`);
      },
      abrp: {
        sendNow: (vin: string) => {
          abrpCalls.push(vin);
          return { queued: true };
        },
      },
      spritmonitor: {
        checkNow: (vin: string) => {
          spritmonitorCalls.push(vin);
          return true;
        },
      },
    });
    return { adapter, writes, remoteCalls, abrpCalls, spritmonitorCalls };
  }

  it('still handles remote buttons, ABRP sendNow and Spritmonitor checkNow', async () => {
    const f = createChangeFixture();
    await f.adapter.onStateChange(`bmw.0.${VIN}.remote.fetchViaAPI`, { val: true, ack: false });
    await f.adapter.onStateChange(`bmw.0.${VIN}.abrp.sendNow`, { val: true, ack: false });
    await f.adapter.onStateChange(`bmw.0.${VIN}.spritmonitor.checkNow`, { val: true, ack: false });
    expect(f.remoteCalls).to.deep.equal([`${VIN}/fetchViaAPI`]);
    expect(f.abrpCalls).to.deep.equal([VIN]);
    expect(f.spritmonitorCalls).to.deep.equal([VIN]);
    expect(f.writes).to.deep.equal([
      { id: `bmw.0.${VIN}.remote.fetchViaAPI`, val: false, ack: true },
      { id: `bmw.0.${VIN}.abrp.sendNow`, val: false, ack: true },
      { id: `bmw.0.${VIN}.spritmonitor.checkNow`, val: false, ack: true },
    ]);
  });

  it('ignores acknowledged state changes (telemetry writes never trigger controls)', async () => {
    const f = createChangeFixture();
    await f.adapter.onStateChange(`bmw.0.${VIN}.remote.fetchViaAPI`, { val: true, ack: true });
    await f.adapter.onStateChange(`bmw.0.${VIN}.abrp.sendNow`, { val: true, ack: true });
    await f.adapter.onStateChange(`bmw.0.${VIN}.stream.${SOC}.value`, { val: 80, ack: true });
    await f.adapter.onStateChange(`bmw.0.${VIN}.abrp.sendNow`, null);
    expect(f.remoteCalls).to.deep.equal([]);
    expect(f.abrpCalls).to.deep.equal([]);
    expect(f.writes).to.deep.equal([]);
  });
});
