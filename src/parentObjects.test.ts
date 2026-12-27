import { expect } from 'chai';
import Json2iob from 'json2iob';
import { loadAdapterFactory } from './testHelpers.test';
import { reversePosition } from './lib/geocode';
import { createVehicleStates } from './lib/vehicles';
import {
  installParentObjectHooks,
  parentObjectType,
  repairMissingParentObjects,
} from './lib/parentObjects';

const VIN = 'WBY11AA0000000001';
const NS = 'bmw.0';

interface StoredObject {
  type: string;
  common: Record<string, unknown>;
  native: Record<string, unknown>;
}

/**
 * In-memory object DB with js-controller semantics for extendObject and setObjectNotExists.
 * Object ids are stored as full ids (bmw.0...), like getAdapterObjectsAsync returns them.
 */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function createObjectDb() {
  const objects = new Map<string, StoredObject>();
  const parentWrites: string[] = [];
  const full = (id: string): string => (id === NS || id.startsWith(`${NS}.`) ? id : `${NS}.${id}`);
  const db = {
    namespace: NS,
    log: { info() {}, warn() {}, error() {}, debug() {}, silly() {} },
    extendObjectAsync: async (id: string, obj: StoredObject) => {
      const key = full(id);
      const prev = objects.get(key);
      objects.set(
        key,
        prev
          ? { ...prev, ...obj, common: { ...prev.common, ...obj.common }, native: { ...prev.native, ...obj.native } }
          : { type: obj.type, common: { ...obj.common }, native: { ...obj.native } },
      );
    },
    extendObject: async (id: string, obj: StoredObject) => db.extendObjectAsync(id, obj),
    setObjectNotExistsAsync: async (id: string, obj: StoredObject) => {
      const key = full(id);
      parentWrites.push(key);
      if (!objects.has(key)) {
        objects.set(key, { type: obj.type, common: { ...obj.common }, native: { ...obj.native } });
      }
    },
    getAdapterObjectsAsync: async () => Object.fromEntries(objects),
    getObjectAsync: async (id: string) => objects.get(full(id)) ?? null,
    setStateAsync: async () => {},
    setStateChangedAsync: async () => {},
    setState: async () => {},
    delObjectAsync: async (id: string) => {
      objects.delete(full(id));
    },
    getStateAsync: async () => null,
  };
  return { db, objects, parentWrites, full };
}

/**
 * Construct a real adapter instance (constructor only) backed by the in-memory DB, with hooks installed.
 */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function createInstance(db: Record<string, unknown>, hooks = true) {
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
  adapter.config = {};
  if (hooks) {
    installParentObjectHooks(adapter);
  }
  return adapter;
}

/** Same walk as the Admin health check "missingParents": every missing parent id above the objects. */
function missingParents(objects: Map<string, StoredObject>): string[] {
  const missing = new Set<string>();
  for (const id of objects.keys()) {
    for (let end = id.lastIndexOf('.'); end > NS.length; end = id.lastIndexOf('.', end - 1)) {
      const parent = id.slice(0, end);
      if (objects.has(parent)) {
        break;
      }
      missing.add(parent);
    }
  }
  return [...missing].sort();
}

const DOOR = 'vehicle.cabin.door.row1.driver.isOpen';
const SOC = 'vehicle.powertrain.electric.battery.stateOfCharge.displayed';
const telemetry = (soc: number): Record<string, unknown> => ({
  [DOOR]: { value: 'CLOSED', timestamp: '2026-12-01T10:00:00Z' },
  [SOC]: { value: soc, timestamp: '2026-12-01T10:00:00Z', unit: '%' },
});

describe('Missing parent objects (Admin health check)', () => {
  it('without the fix, dotted telemetry keys and the geocoded address leave parent objects missing', async () => {
    const s = createObjectDb();
    const adapter = createInstance(s.db, false);
    await createVehicleStates(adapter, VIN);
    await adapter.json2iob.parse(`${VIN}.stream`, telemetry(80), { autoCast: true, forceIndex: true });
    await adapter.json2iob.parse(`${VIN}.position.address`, { displayName: 'x', city: 'y' }, {});
    const missing = missingParents(s.objects);
    expect(missing).to.include(`${NS}.${VIN}.stream.vehicle.cabin.door.row1.driver`);
    expect(missing).to.include(`${NS}.${VIN}.position`);
    expect(missing.length).to.be.greaterThan(5);
  });

  it('creates the vehicle device, channels and all intermediate folders for dotted telemetry keys', async () => {
    const s = createObjectDb();
    const adapter = createInstance(s.db);
    await createVehicleStates(adapter, VIN);
    await adapter.processTelematicData(VIN, telemetry(80));

    expect(missingParents(s.objects)).to.deep.equal([]);
    for (const id of [
      `${VIN}.stream.vehicle`,
      `${VIN}.stream.vehicle.cabin`,
      `${VIN}.stream.vehicle.cabin.door`,
      `${VIN}.stream.vehicle.cabin.door.row1`,
      `${VIN}.stream.vehicle.cabin.door.row1.driver`,
      `${VIN}.stream.vehicle.powertrain.electric.battery.stateOfCharge`,
    ]) {
      expect(s.objects.get(`${NS}.${id}`)?.type, id).to.equal('folder');
    }
    // The data point channel created by json2iob and its states are unchanged.
    expect(s.objects.get(`${NS}.${VIN}.stream.${DOOR}`)?.type).to.equal('channel');
    expect(s.objects.get(`${NS}.${VIN}.stream.${DOOR}.value`)?.type).to.equal('state');
    expect(s.objects.get(`${NS}.${VIN}`)?.type).to.equal('device');
    expect(s.objects.get(`${NS}.${VIN}.stream`)).to.include({ type: 'channel' });
  });

  it('creates ${vin}.position as channel for the reverse-geocoded address', async () => {
    const s = createObjectDb();
    const adapter = createInstance(s.db);
    await createVehicleStates(adapter, VIN);
    await adapter.json2iob.parse(
      `${VIN}.position.address`,
      { displayName: 'x', road: 'r', house_number: '1', postcode: '2', city: 'c', country: 'd', latitude: 1, longitude: 2 },
      { channelName: 'Reverse Geocoded Address' },
    );
    expect(s.objects.get(`${NS}.${VIN}.position`)?.type).to.equal('channel');
    expect(s.objects.get(`${NS}.${VIN}.position.address`)?.type).to.equal('channel');
    expect(missingParents(s.objects)).to.deep.equal([]);
    expect(typeof reversePosition).to.equal('function');
  });

  it('creates static channels cardataauth, containerInfo and the vehicle channels with correct types', async () => {
    const s = createObjectDb();
    const adapter = createInstance(s.db);
    // Simulate objects whose parents were never created.
    await adapter.extendObjectAsync('cardataauth.session', { type: 'state', common: {}, native: {} });
    await adapter.extendObjectAsync('containerInfo.containerId', { type: 'state', common: {}, native: {} });
    await adapter.extendObjectAsync(`${VIN}.abrp.status`, { type: 'state', common: {}, native: {} });
    await adapter.extendObjectAsync(`${VIN}.spritmonitor.status`, { type: 'state', common: {}, native: {} });
    await adapter.extendObjectAsync(`${VIN}.remote.basicData`, { type: 'state', common: {}, native: {} });
    await adapter.extendObjectAsync(`${VIN}.api.image`, { type: 'state', common: {}, native: {} });

    expect(s.objects.get(`${NS}.cardataauth`)?.type).to.equal('channel');
    expect(s.objects.get(`${NS}.containerInfo`)?.type).to.equal('channel');
    expect(s.objects.get(`${NS}.${VIN}`)?.type).to.equal('device');
    for (const channel of ['abrp', 'spritmonitor', 'remote', 'api']) {
      expect(s.objects.get(`${NS}.${VIN}.${channel}`)?.type, channel).to.equal('channel');
    }
    expect(missingParents(s.objects)).to.deep.equal([]);
  });

  it('checks every parent id at most once: repeated telemetry updates cause no extra object writes', async () => {
    const s = createObjectDb();
    const adapter = createInstance(s.db);
    await createVehicleStates(adapter, VIN);
    await adapter.processTelematicData(VIN, telemetry(80));
    const writesAfterFirst = s.parentWrites.length;
    expect(writesAfterFirst).to.be.greaterThan(0);
    expect(new Set(s.parentWrites).size).to.equal(writesAfterFirst);

    await adapter.processTelematicData(VIN, telemetry(80));
    await adapter.processTelematicData(VIN, telemetry(75));
    await adapter.processTelematicData(VIN, telemetry(70), { channelName: 'MQTT Stream Data' });
    expect(s.parentWrites.length).to.equal(writesAfterFirst);
  });

  it('never overwrites existing parent objects (setObjectNotExists semantics)', async () => {
    const s = createObjectDb();
    const adapter = createInstance(s.db);
    s.objects.set(`${NS}.${VIN}.stream.vehicle.cabin`, {
      type: 'channel',
      common: { name: 'My cabin' },
      native: { custom: true },
    });
    await createVehicleStates(adapter, VIN);
    await adapter.processTelematicData(VIN, telemetry(80));
    expect(s.objects.get(`${NS}.${VIN}.stream.vehicle.cabin`)).to.deep.equal({
      type: 'channel',
      common: { name: 'My cabin' },
      native: { custom: true },
    });
    expect(missingParents(s.objects)).to.deep.equal([]);
  });

  it('repairs objects stored by earlier adapter versions once at startup', async () => {
    const s = createObjectDb();
    // Stored objects as an older version left them: no hooks active.
    const old = createInstance(s.db, false);
    for (const id of ['info', `${VIN}`, `${VIN}.stream`, `${VIN}.api`, `${VIN}.remote`]) {
      s.objects.set(`${NS}.${id}`, { type: id === VIN ? 'device' : 'channel', common: { name: id }, native: {} });
    }
    s.objects.set(`${NS}.info.connection`, { type: 'state', common: {}, native: {} });
    await old.json2iob.parse(`${VIN}.stream`, telemetry(80), { autoCast: true, forceIndex: true });
    await old.json2iob.parse(`${VIN}.position.address`, { displayName: 'x' }, {});
    const before = missingParents(s.objects);
    expect(before.length).to.be.greaterThan(5);

    const adapter = createInstance(s.db);
    const repaired = await repairMissingParentObjects(adapter);
    expect(repaired).to.equal(before.length);
    expect(missingParents(s.objects)).to.deep.equal([]);
    expect(s.objects.get(`${NS}.${VIN}.position`)?.type).to.equal('channel');

    // Second pass finds nothing and writes nothing.
    const writes = s.parentWrites.length;
    expect(await repairMissingParentObjects(adapter)).to.equal(0);
    expect(s.parentWrites.length).to.equal(writes);

    // Later telemetry updates do not re-check the repaired parents.
    await adapter.processTelematicData(VIN, telemetry(60));
    expect(s.parentWrites.length).to.equal(writes);
  });

  it('chooses device, channel and folder types per ioBroker conventions', () => {
    const adapter = { namespace: NS } as never;
    expect(parentObjectType(adapter, `${NS}.${VIN}`)).to.equal('device');
    expect(parentObjectType(adapter, `${NS}.cardataauth`)).to.equal('channel');
    expect(parentObjectType(adapter, `${NS}.containerInfo`)).to.equal('channel');
    expect(parentObjectType(adapter, `${NS}.info`)).to.equal('channel');
    expect(parentObjectType(adapter, `${NS}.${VIN}.position`)).to.equal('channel');
    expect(parentObjectType(adapter, `${NS}.${VIN}.stream.vehicle`)).to.equal('folder');
  });
});
