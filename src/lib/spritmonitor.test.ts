import { expect } from 'chai';
import {
  FETCH_DELAY_MS,
  FETCH_RETRY_DELAYS_MS,
  FUELSORT_GREEN_ELECTRICITY,
  MAX_SERVER_FAILURES,
  PAUSE_MS,
  QUOTA_RESERVE,
  SEND_RETRY_MS,
  SPRITMONITOR_API_URL,
  SPRITMONITOR_APP_ID,
  SentLog,
  SpritmonitorClient,
  SpritmonitorService,
  chargeEntry,
  clientId,
  distanceM,
  isHomeCharge,
  parsePrice,
  dueSessions,
  entryDate,
  normalizeSpritmonitorVehicles,
  parseChargeSession,
  parseVehicleId,
  readPlugState,
  skipReason,
  type ChargeSession,
  type SpritmonitorHttpClient,
  type SpritmonitorStatusEvent,
  type Target,
} from './spritmonitor';

const VIN = 'WBY11AA0000000001';
const TOKEN = 'smtoken-0123456789';
const T0 = Date.parse('2026-12-10T18:00:00Z');

interface FakeTask {
  id: number;
  at: number;
  callback: () => void;
  cancelled: boolean;
}

class FakeClock {
  nowMs: number;
  nextId = 1;
  tasks: FakeTask[] = [];

  constructor(now: number) {
    this.nowMs = now;
  }

  setTimeout(callback: () => void, delay: number): number {
    const task = { id: this.nextId++, at: this.nowMs + delay, callback, cancelled: false };
    this.tasks.push(task);
    return task.id;
  }

  clearTimeout(id: unknown): void {
    const task = this.tasks.find(item => item.id === id);
    if (task) {
      task.cancelled = true;
    }
  }

  pending(): FakeTask[] {
    return this.tasks.filter(task => !task.cancelled).sort((left, right) => left.at - right.at);
  }

  /** Advance the clock, running due timers and letting their promises settle. */
  async advance(ms: number): Promise<void> {
    const until = this.nowMs + ms;
    for (;;) {
      const next = this.pending().find(task => task.at <= until);
      if (!next) {
        break;
      }
      next.cancelled = true;
      this.nowMs = Math.max(this.nowMs, next.at);
      next.callback();
      await settle();
    }
    this.nowMs = until;
    await settle();
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

/** A BMW chargingHistory session. */
function bmwSession(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const start = Math.floor(T0 / 1000) - 3 * 3600;
  return {
    startTime: start,
    endTime: start + 2 * 3600,
    timeZone: 'Europe/Berlin',
    totalChargingDurationSec: 7000,
    energyConsumedFromPowerGridKwh: 21.437,
    displayedSoc: 80,
    displayedStartSoc: 52,
    mileage: 12345,
    mileageUnits: 'MileageUnits.KM',
    chargingBlocks: [
      { startTime: start, endTime: start + 3600, averagePowerGridKw: 10.84 },
      { startTime: start + 3600, endTime: start + 7000, averagePowerGridKw: 11.06 },
    ],
    chargingLocation: {
      mapMatchedLatitude: 48.13715,
      mapMatchedLongitude: 11.57612,
      streetAddress: 'Marienplatz 8',
      municipality: 'München',
      formattedAddress: 'Marienplatz 8, 80331 München, Deutschland',
    },
    publicChargingPoint: { potentialChargingPointMatches: [{ providerName: 'SWM' }, { providerName: 'SWM' }] },
    ...overrides,
  };
}

interface StoredEntry {
  form: Record<string, string>;
  id: number;
}

/** In-memory Spritmonitor API. */
class FakeSpritmonitor implements SpritmonitorHttpClient {
  vehicles: Array<Record<string, unknown>> = [{ id: 1768388, make: 'BMW', model: 'i4', sign: 'M-BD 4711', tripunit: 'km' }];
  tanks: Record<number, Array<Record<string, unknown>>> = { 1768388: [{ id: 1, name: 'Strom', fuelsorttype: 5 }] };
  entries: StoredEntry[] = [];
  existing: Array<Record<string, unknown>> = [];
  nextId = 900;
  /** Status codes to answer the next add requests with. */
  addStatus: number[] = [];
  /** Form errors to answer the next add requests with. */
  addErrors: unknown[] = [];
  /** Refuse `percent` (a BEV without battery capacity). */
  refusePercent = false;
  /** Status for every request. */
  status = 200;
  requests: Array<{ method: string; url: string; headers: Record<string, string>; data?: string }> = [];

  async request(config: {
    method: 'get' | 'post';
    url: string;
    headers: Record<string, string>;
    params?: Record<string, string>;
    data?: string;
  }): Promise<{ status: number; data: unknown }> {
    this.requests.push({ method: config.method, url: config.url, headers: config.headers, data: config.data });
    if (this.status !== 200) {
      return { status: this.status, data: '' };
    }
    const path = config.url.slice(SPRITMONITOR_API_URL.length);
    if (path === 'currencies.json') {
      return {
        status: 200,
        data: [
          { id: 0, name: 'EUR' },
          { id: 1, name: 'CHF' },
        ],
      };
    }
    if (path === 'vehicles.json') {
      return { status: 200, data: this.vehicles };
    }
    let match = /^vehicle\/(\d+)\/tanks\.json$/.exec(path);
    if (match) {
      return { status: 200, data: this.tanks[Number(match[1])] ?? [] };
    }
    match = /^vehicle\/(\d+)\/tank\/(\d+)\/fuelings\.json$/.exec(path);
    if (match) {
      const all = [...this.existing, ...this.entries.map(entry => ({ id: entry.id, fuelsortid: Number(entry.form.fuelsortid) }))];
      return { status: 200, data: all.slice(-1) };
    }
    match = /^vehicle\/(\d+)\/tank\/(\d+)\/fueling\.json$/.exec(path);
    if (match && config.method === 'post') {
      const status = this.addStatus.shift();
      if (status !== undefined && status !== 200) {
        return { status, data: '' };
      }
      if (!this.vehicles.some(vehicle => vehicle.id === Number(match?.[1]))) {
        return { status: 200, data: { errors: 1, errormessages: ['Invalid vehicle'] } };
      }
      const form = Object.fromEntries(new URLSearchParams(config.data));
      const errors = this.addErrors.shift();
      if (errors) {
        return { status: 200, data: { errors: 1, errormessages: errors } };
      }
      if (this.refusePercent && form.percent) {
        return { status: 200, data: { errors: 1, errormessages: { percent: { refused: 'Battery capacity missing' } } } };
      }
      const known = this.entries.find(entry => entry.form.clientid === form.clientid);
      if (known) {
        known.form = form;
        return { status: 200, data: { errors: 0, id: known.id } };
      }
      const entry = { form, id: this.nextId++ };
      this.entries.push(entry);
      return { status: 200, data: { errors: 0, id: entry.id } };
    }
    return { status: 404, data: '' };
  }
}

function target(overrides: Partial<Target> = {}): Target {
  return { vehicle: 1768388, tank: 1, label: 'BMW i4 (M-BD 4711)', tripUnit: 'km', fuelsort: 19, empty: false, ...overrides };
}

function session(overrides: Record<string, unknown> = {}): ChargeSession {
  const parsed = parseChargeSession(bmwSession(overrides));
  if (!parsed) {
    throw new Error('unparsable session');
  }
  return parsed;
}

describe('lib/spritmonitor', () => {
  describe('configuration', () => {
    it('reads a vehicle id from a number, a text or a pasted vehicle URL', () => {
      expect(parseVehicleId('1768388')).to.equal(1768388);
      expect(parseVehicleId(' https://www.spritmonitor.de/en/detail/1768388.html ')).to.equal(1768388);
      expect(parseVehicleId(1768388)).to.equal(1768388);
      expect(parseVehicleId('')).to.equal(null);
      expect(parseVehicleId('abc')).to.equal(null);
      expect(parseVehicleId(0)).to.equal(null);
    });

    it('keeps enabled rows with a VIN and a token', () => {
      const vehicles = normalizeSpritmonitorVehicles([
        { enabled: true, vin: ' wby11aa0000000001 ', token: ' t1 ', vehicle: '' },
        { enabled: false, vin: 'WBY11AA0000000002', token: 't2' },
        { enabled: true, vin: 'WBY11AA0000000003', token: '' },
        { vin: 'WBY11AA0000000004', token: 't4', vehicle: '42' },
        null,
      ]);
      expect([...vehicles.keys()]).to.deep.equal([VIN, 'WBY11AA0000000004']);
      expect(vehicles.get(VIN)).to.deep.equal({ token: 't1', vehicle: null, homePrice: null, sendLocation: false });
      expect(vehicles.get('WBY11AA0000000004')?.vehicle).to.equal(42);
      expect(normalizeSpritmonitorVehicles(undefined).size).to.equal(0);
    });
  });

  describe('home price and location', () => {
    it('reads a price with a point or a comma', () => {
      expect(parsePrice('0.32')).to.equal(0.32);
      expect(parsePrice('0,329')).to.equal(0.329);
      expect(parsePrice(0.3)).to.equal(0.3);
      expect(parsePrice('')).to.equal(null);
      expect(parsePrice('-1')).to.equal(null);
      expect(parsePrice('0')).to.equal(null);
      expect(parsePrice('abc')).to.equal(null);
      expect(normalizeSpritmonitorVehicles([{ vin: VIN, token: 't', price: '0,30', location: true }]).get(VIN)).to.deep.include({
        homePrice: 0.3,
        sendLocation: true,
      });
    });

    it("tells a home charge by its distance to ioBroker's location", () => {
      expect(distanceM(48.13715, 11.57612, 48.13715, 11.57612)).to.equal(0);
      expect(distanceM(48.0, 11.0, 48.001, 11.0)).to.be.closeTo(111.2, 0.5);
      const parsed = session();
      expect(isHomeCharge(parsed, { latitude: 48.1381, longitude: 11.5762 })).to.equal(true);
      expect(isHomeCharge(parsed, { latitude: 48.14, longitude: 11.5762 })).to.equal(false);
      expect(isHomeCharge(parsed, null)).to.equal(false);
      expect(isHomeCharge(session({ chargingLocation: null }), { latitude: 48.13715, longitude: 11.57612 })).to.equal(false);
    });

    it('reads a short address and an operator all candidates agree on', () => {
      const parsed = session();
      expect(parsed.address).to.equal('Marienplatz 8, München');
      expect(parsed.operator).to.equal('SWM');
      const long = session({
        chargingLocation: {
          streetAddress: 'Sehr lange Straße mit einem wirklich langen Namen 123',
          municipality: 'Garmisch-Partenkirchen',
          formattedAddress: '',
        },
        publicChargingPoint: { potentialChargingPointMatches: [{ providerName: 'EnBW' }, { providerName: 'Ionity' }] },
      });
      expect([...(long.address ?? '')].length).to.be.at.most(50);
      expect(long.address).to.equal('Garmisch-Partenkirchen');
      expect(long.operator).to.equal(null);
      expect(session({ chargingLocation: { mapMatchedLatitude: 0, mapMatchedLongitude: 0 } }).latitude).to.equal(null);
    });

    it('prices a home charge in total and sends the location only when asked', () => {
      const parsed = session();
      const priced = chargeEntry(parsed, { vin: VIN, salt: 's', target: target(), first: false, price: { perKwh: 0.32, currencyId: 0 }, home: true });
      expect(priced).to.deep.include({ price: '6.86', currencyid: '0', pricetype: '0' });
      expect(priced).to.not.have.property('position');
      const located = chargeEntry(parsed, { vin: VIN, salt: 's', target: target(), first: false, location: true });
      expect(located).to.deep.include({ position: '48.13715,11.57612', location: 'Marienplatz 8, München', stationname: 'SWM' });
      // The server's own position check.
      expect(located.position).to.match(/^(-?\d{1,3}(?:\.\d{1,10})?),(-?\d{1,3}(?:\.\d{1,10})?)$/);
      const atHome = chargeEntry(parsed, { vin: VIN, salt: 's', target: target(), first: false, location: true, home: true });
      expect(atHome).to.not.have.property('stationname');
      expect(atHome.location).to.equal('Marienplatz 8, München');
    });
  });

  describe('BMW sessions', () => {
    it('maps a closed session', () => {
      const parsed = session();
      expect(parsed.gridKwh).to.equal(21.437);
      expect(parsed.socEnd).to.equal(80);
      expect(parsed.mileageKm).to.equal(12345);
      expect(parsed.durationS).to.equal(7000);
      expect(parsed.peakKw).to.equal(11.06);
      expect(parsed.timeZone).to.equal('Europe/Berlin');
      expect(skipReason(parsed)).to.equal(null);
    });

    it('converts miles and falls back to the session span for the duration', () => {
      const parsed = session({ mileage: 1000, mileageUnits: 'MileageUnits.MI', totalChargingDurationSec: null });
      expect(parsed.mileageKm).to.be.closeTo(1609.344, 0.001);
      expect(parsed.durationS).to.equal(7200);
    });

    it('never sends an open session, one without energy or one without odometer', () => {
      expect(skipReason(session({ endTime: null }))).to.equal('open');
      expect(skipReason(session({ energyConsumedFromPowerGridKwh: 0.004 }))).to.equal('no energy');
      expect(skipReason(session({ energyConsumedFromPowerGridKwh: null }))).to.equal('no energy');
      expect(skipReason(session({ mileage: null }))).to.equal('no odometer');
      expect(parseChargeSession({ endTime: 5 })).to.equal(null);
      expect(parseChargeSession('x')).to.equal(null);
    });
  });

  describe('the entry', () => {
    it('files a partial charge with its level, measured at the charger', () => {
      const entry = chargeEntry(session(), { vin: VIN, salt: 'a'.repeat(32), target: target(), first: false });
      expect(entry).to.deep.include({
        date: '10.12.2026',
        odometer: '12345',
        quantity: '21.44',
        quantityunitid: '5',
        fuelsortid: '19',
        type: 'notfull',
        percent: '80',
        charge_info: 'source_wallbox',
        charging_duration: '117',
        charging_power: '11.1',
      });
      expect(entry.clientid).to.match(/^[0-9a-f]{32}$/);
      expect(entry).to.not.have.property('price');
    });

    it('files a full charge without a level, and the first entry as first', () => {
      const full = chargeEntry(session({ displayedSoc: 100 }), { vin: VIN, salt: 's', target: target(), first: false });
      expect(full.type).to.equal('full');
      expect(full).to.not.have.property('percent');
      const first = chargeEntry(session({ displayedSoc: 100 }), { vin: VIN, salt: 's', target: target(), first: true });
      expect(first.type).to.equal('first');
      expect(first.percent).to.equal('100');
    });

    it('leaves out a missing level, refused level or out-of-range power, and uses the vehicle unit', () => {
      const noSoc = chargeEntry(session({ displayedSoc: null, chargingBlocks: [{ averagePowerGridKw: 0.4 }] }), {
        vin: VIN,
        salt: 's',
        target: target({ tripUnit: 'mi', fuelsort: FUELSORT_GREEN_ELECTRICITY }),
        first: false,
      });
      expect(noSoc.type).to.equal('notfull');
      expect(noSoc).to.not.have.property('percent');
      expect(noSoc).to.not.have.property('charging_power');
      expect(noSoc.odometer).to.equal('7671');
      expect(noSoc.fuelsortid).to.equal(String(FUELSORT_GREEN_ELECTRICITY));
      const refused = chargeEntry(session(), { vin: VIN, salt: 's', target: target(), first: false, withPercent: false });
      expect(refused).to.not.have.property('percent');
    });

    it('dates the charge in its own time zone', () => {
      // 23:30 UTC on 10 Dec is already 11 Dec in Berlin.
      const end = Date.parse('2026-12-10T23:30:00Z') / 1000;
      expect(entryDate(end, 'Europe/Berlin')).to.equal('11.12.2026');
      expect(entryDate(end, 'America/New_York')).to.equal('10.12.2026');
      expect(entryDate(end, 'Not/AZone')).to.match(/^\d\d\.12\.2026$/);
    });

    it('derives a stable, salted client id', () => {
      expect(clientId('s1', VIN, 100)).to.equal(clientId('s1', VIN, 100));
      expect(clientId('s1', VIN, 100)).to.not.equal(clientId('s2', VIN, 100));
      expect(clientId('s1', VIN, 100)).to.not.equal(clientId('s1', VIN, 101));
    });
  });

  describe('SentLog', () => {
    it('survives a round trip through its state', () => {
      const log = SentLog.create(T0);
      log.target = '1768388:1';
      log.note(session(), 901);
      log.noteAttempt(session({ startTime: 5, endTime: 10 }), true, true);
      const restored = SentLog.fromJSON(log.toJSON());
      expect(restored?.since).to.equal(T0);
      expect(restored?.salt).to.equal(log.salt);
      expect(restored?.target).to.equal('1768388:1');
      expect(restored?.has(session())).to.equal(true);
      expect(restored?.attempts.get(5)).to.deep.equal({ failures: 1, first: true });
      expect(SentLog.fromJSON('')).to.equal(null);
      expect(SentLog.fromJSON('{broken')).to.equal(null);
      expect(SentLog.fromJSON('{"since":1,"salt":"short"}')).to.equal(null);
    });

    it('only sends sessions that ended after the switch-on and were not sent', () => {
      const log = SentLog.create(T0 - 2 * 3600 * 1000);
      const before = session({ startTime: Math.floor(T0 / 1000) - 10 * 3600, endTime: Math.floor(T0 / 1000) - 9 * 3600 });
      const later = session({ startTime: Math.floor(T0 / 1000) - 600, endTime: Math.floor(T0 / 1000) - 60 });
      const done = session();
      log.note(done, 900);
      expect(dueSessions([later, before, done, session({ endTime: null, startTime: 1 })], log)).to.deep.equal([later]);
    });

    it('starts again from now when the charges go to another tank', () => {
      const log = SentLog.create(T0);
      expect(log.retarget('1:1', T0)).to.equal('first');
      log.note(session(), 900);
      expect(log.retarget('1:1', T0 + 5)).to.equal('same');
      expect(log.retarget('2:1', T0 + 10)).to.equal('changed');
      expect(log.since).to.equal(T0 + 10);
      expect(log.sent.size).to.equal(0);
    });
  });

  describe('SpritmonitorClient', () => {
    it('sends the application id, the token and its own user agent', async () => {
      const server = new FakeSpritmonitor();
      const client = new SpritmonitorClient(server);
      await client.call(TOKEN, 'vehicles.json');
      expect(server.requests[0].headers).to.deep.include({ 'Application-Id': SPRITMONITOR_APP_ID, Authorization: `Bearer ${TOKEN}` });
      expect(server.requests[0].headers['User-Agent']).to.match(/^ioBroker\.bmw/);
    });

    it('tells a refused token from a refused application and from silence', async () => {
      const server = new FakeSpritmonitor();
      const client = new SpritmonitorClient(server);
      server.status = 401;
      expect((await client.call(TOKEN, 'vehicles.json')).result).to.equal('token_refused');
      server.status = 403;
      expect((await client.call(TOKEN, 'vehicles.json')).result).to.equal('app_refused');
      server.status = 502;
      expect(await client.call(TOKEN, 'vehicles.json')).to.deep.equal({ result: 'unreachable', body: 502 });
      const failing = new SpritmonitorClient({ request: () => Promise.reject(new Error('ECONNRESET')) });
      expect(await failing.call(TOKEN, 'vehicles.json')).to.deep.equal({ result: 'unreachable', body: null });
    });

    it("picks the token's only electric vehicle and reads its newest fuel sort", async () => {
      const server = new FakeSpritmonitor();
      server.existing = [{ id: 1, fuelsortid: FUELSORT_GREEN_ELECTRICITY }];
      const found = await new SpritmonitorClient(server).target(TOKEN, null);
      expect(found.result).to.equal('ok');
      expect(found.target).to.deep.equal({
        vehicle: 1768388,
        tank: 1,
        label: 'BMW i4 (M-BD 4711)',
        tripUnit: 'km',
        fuelsort: FUELSORT_GREEN_ELECTRICITY,
        empty: false,
      });
    });

    it('asks for an id when the token has several electric vehicles, and finds none on a petrol car', async () => {
      const server = new FakeSpritmonitor();
      server.vehicles.push({ id: 7, make: 'MINI', model: 'Cooper SE', sign: '' });
      server.tanks[7] = [{ id: 1, fuelsorttype: 5 }];
      const several = await new SpritmonitorClient(server).target(TOKEN, null);
      expect(several.result).to.equal('no_vehicle');
      expect(several.message).to.contain('1768388 = BMW i4 (M-BD 4711)').and.contain('7 = MINI Cooper SE');
      const chosen = await new SpritmonitorClient(server).target(TOKEN, 7);
      expect(chosen.target?.vehicle).to.equal(7);
      expect(chosen.target?.empty).to.equal(true);
      server.tanks[7] = [{ id: 1, fuelsorttype: 1 }];
      expect((await new SpritmonitorClient(server).target(TOKEN, 7)).result).to.equal('no_vehicle');
    });

    it('tells form errors from a refused vehicle', async () => {
      const server = new FakeSpritmonitor();
      const client = new SpritmonitorClient(server);
      server.addErrors = [{ odometer: { tooSmall: 'Odometer too small' } }];
      const invalid = await client.add(TOKEN, target(), { quantity: '1' });
      expect(invalid).to.deep.include({ result: 'invalid', percentRefused: false });
      expect(invalid.messages).to.deep.equal(['odometer.tooSmall: Odometer too small']);
      const gone = await client.add(TOKEN, target({ vehicle: 5 }), { quantity: '1' });
      expect(gone).to.deep.equal({ result: 'no_vehicle', messages: ['Invalid vehicle'] });
      server.refusePercent = true;
      expect((await client.add(TOKEN, target(), { quantity: '1', percent: '50' })).percentRefused).to.equal(true);
    });
  });

  describe('SpritmonitorService', () => {
    interface Fixture {
      clock: FakeClock;
      server: FakeSpritmonitor;
      service: SpritmonitorService;
      history: unknown[];
      historyCalls: Array<{ from: Date; to: Date }>;
      stored: Map<string, string>;
      events: SpritmonitorStatusEvent[];
      logs: { info: string[]; warn: string[]; debug: string[] };
      quota: { remaining: number; blocked: boolean };
      historyFails: boolean;
    }

    async function fixture(
      options: {
        since?: number;
        stored?: Map<string, string>;
        server?: FakeSpritmonitor;
        vehicle?: string;
        price?: string;
        location?: boolean;
        home?: { latitude: number; longitude: number } | null;
        currency?: string;
      } = {},
    ): Promise<Fixture> {
      const clock = new FakeClock(T0);
      const f: Fixture = {
        clock,
        server: options.server ?? new FakeSpritmonitor(),
        service: null as unknown as SpritmonitorService,
        history: [],
        historyCalls: [],
        stored: options.stored ?? new Map(),
        events: [],
        logs: { info: [], warn: [], debug: [] },
        quota: { remaining: 40, blocked: false },
        historyFails: false,
      };
      f.service = new SpritmonitorService({
        enabled: true,
        vehicles: [{ enabled: true, vin: VIN, token: TOKEN, vehicle: options.vehicle ?? '', price: options.price ?? '', location: options.location === true }],
        home: options.home ?? null,
        currency: options.currency,
        fetchHistory: async (_vin, from, to) => {
          f.historyCalls.push({ from, to });
          return f.historyFails ? null : f.history;
        },
        quota: () => f.quota,
        loadLog: async vin => f.stored.get(vin) ?? null,
        saveLog: async (vin, json) => {
          f.stored.set(vin, json);
        },
        onStatus: (_vin, event) => {
          f.events.push(event);
        },
        log: {
          info: message => f.logs.info.push(message),
          warn: message => f.logs.warn.push(message),
          debug: message => f.logs.debug.push(message),
        },
        client: new SpritmonitorClient(f.server),
        now: () => clock.nowMs,
        setTimeoutFn: (callback, delay) => clock.setTimeout(callback, delay),
        clearTimeoutFn: timer => clock.clearTimeout(timer),
      });
      if (options.since !== undefined) {
        const log = new SentLog(options.since, 'b'.repeat(32));
        f.stored.set(VIN, log.toJSON());
      }
      await f.service.start();
      return f;
    }

    function plug(f: Fixture, value: string, charging?: string): void {
      const at = new Date(f.clock.nowMs).toISOString();
      const data: Record<string, unknown> = { 'vehicle.body.chargingPort.combinedStatus': { value, timestamp: at } };
      if (charging) {
        data['vehicle.drivetrain.electricEngine.charging.hvStatus'] = { value: charging, timestamp: at };
      }
      f.service.handleTelemetry(VIN, data);
    }

    /** Plug in, charge for two hours, unplug; BMW's history then holds that charge. */
    async function chargeAndUnplug(f: Fixture, overrides: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
      plug(f, 'CONNECTED');
      const start = Math.floor(f.clock.nowMs / 1000) + 60;
      await f.clock.advance(60 * 1000);
      plug(f, 'CONNECTED', 'CHARGING');
      await f.clock.advance(2 * 3600 * 1000);
      const record = bmwSession({ startTime: start, endTime: start + 7200, ...overrides });
      plug(f, 'DISCONNECTED', 'NOT_CHARGING');
      return record;
    }

    it('starts a new log from now, so nothing older is sent', async () => {
      const f = await fixture();
      const log = SentLog.fromJSON(f.stored.get(VIN));
      expect(log?.since).to.equal(T0);
      expect(f.logs.info[0]).to.contain('from now on');
    });

    it('files a charge a few minutes after the unplug, once', async () => {
      const f = await fixture({ since: T0 - 1000 });
      f.history = [await chargeAndUnplug(f)];
      await f.clock.advance(FETCH_DELAY_MS - 1000);
      expect(f.historyCalls).to.have.length(0);
      await f.clock.advance(1000);
      expect(f.historyCalls).to.have.length(1);
      expect(f.server.entries).to.have.length(1);
      expect(f.server.entries[0].form).to.deep.include({ type: 'first', percent: '80', quantity: '21.44' });
      expect(f.events.at(-1)).to.deep.include({ status: 'ok', entryId: 900 });
      expect(f.logs.info.at(-1)).to.contain('filed the charge').and.contain('21.44 kWh');

      // Another unplug without a charge: BMW is asked once, nothing is sent twice.
      plug(f, 'CONNECTED');
      await f.clock.advance(60 * 1000);
      plug(f, 'DISCONNECTED');
      await f.clock.advance(FETCH_DELAY_MS);
      expect(f.historyCalls).to.have.length(2);
      expect(f.server.entries).to.have.length(1);
      expect(f.clock.pending()).to.have.length(0);
    });

    it('sends the next charge as a normal one with its own level', async () => {
      const server = new FakeSpritmonitor();
      server.existing = [{ id: 5, fuelsortid: 19 }];
      const f = await fixture({ since: T0 - 1000, server });
      f.history = [await chargeAndUnplug(f, { displayedSoc: 100 })];
      await f.clock.advance(FETCH_DELAY_MS);
      expect(f.server.entries[0].form.type).to.equal('full');
    });

    it('asks BMW again while its history lacks the charge, then gives up', async () => {
      const f = await fixture({ since: T0 - 1000 });
      const record = await chargeAndUnplug(f);
      f.history = [{ ...record, endTime: null }];
      await f.clock.advance(FETCH_DELAY_MS);
      expect(f.historyCalls).to.have.length(1);
      await f.clock.advance(FETCH_RETRY_DELAYS_MS[0]);
      expect(f.historyCalls).to.have.length(2);
      f.history = [record];
      await f.clock.advance(FETCH_RETRY_DELAYS_MS[1]);
      expect(f.historyCalls).to.have.length(3);
      expect(f.server.entries).to.have.length(1);
      expect(f.clock.pending()).to.have.length(0);

      const g = await fixture({ since: T0 - 1000 });
      await chargeAndUnplug(g);
      await g.clock.advance(FETCH_DELAY_MS + FETCH_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0));
      expect(g.historyCalls).to.have.length(1 + FETCH_RETRY_DELAYS_MS.length);
      expect(g.clock.pending()).to.have.length(0);
      expect(g.logs.info.at(-1)).to.contain('has no charge');
    });

    it('makes the first fetch while any call is left, and keeps retries off a nearly used-up quota', async () => {
      const f = await fixture({ since: T0 - 1000 });
      f.history = [await chargeAndUnplug(f)];
      f.quota.remaining = 0;
      await f.clock.advance(FETCH_DELAY_MS);
      expect(f.historyCalls).to.have.length(0);
      f.quota.remaining = QUOTA_RESERVE - 1;
      await f.clock.advance(FETCH_RETRY_DELAYS_MS[0]);
      expect(f.historyCalls).to.have.length(0);
      f.quota.remaining = 40;
      await f.clock.advance(FETCH_RETRY_DELAYS_MS[1]);
      expect(f.historyCalls).to.have.length(1);
      expect(f.server.entries).to.have.length(1);

      const g = await fixture({ since: T0 - 1000 });
      g.history = [await chargeAndUnplug(g)];
      g.quota.remaining = 1;
      await g.clock.advance(FETCH_DELAY_MS);
      expect(g.historyCalls).to.have.length(1);
      g.quota.blocked = true;
      g.service.checkNow(VIN);
      await g.clock.advance(0);
      expect(g.historyCalls).to.have.length(1);
    });

    it('does not cancel a waiting retry when checkNow is pressed', async () => {
      const f = await fixture({ since: T0 - 1000 });
      const record = await chargeAndUnplug(f);
      f.history = [{ ...record, endTime: null }];
      await f.clock.advance(FETCH_DELAY_MS);
      expect(f.clock.pending()).to.have.length(1);
      f.service.checkNow(VIN);
      await f.clock.advance(0);
      expect(f.historyCalls).to.have.length(2);
      expect(f.clock.pending()).to.have.length(1);
      f.history = [record];
      await f.clock.advance(FETCH_RETRY_DELAYS_MS[0]);
      expect(f.server.entries).to.have.length(1);
    });

    it('does not expect a charge from a charging reading older than the plug-in', async () => {
      const f = await fixture({ since: T0 - 1000 });
      plug(f, 'CONNECTED');
      f.service.handleTelemetry(VIN, {
        'vehicle.drivetrain.electricEngine.charging.hvStatus': { value: 'CHARGING', timestamp: new Date(T0 - 86400 * 1000).toISOString() },
      });
      await f.clock.advance(60 * 1000);
      plug(f, 'DISCONNECTED');
      await f.clock.advance(FETCH_DELAY_MS + FETCH_RETRY_DELAYS_MS[0]);
      expect(f.historyCalls).to.have.length(1);
      expect(f.clock.pending()).to.have.length(0);
    });

    it('does not send a charge again after a restart', async () => {
      const f = await fixture({ since: T0 - 1000 });
      const record = await chargeAndUnplug(f);
      f.history = [record];
      await f.clock.advance(FETCH_DELAY_MS);
      f.service.stop();

      const g = await fixture({ stored: f.stored, server: f.server });
      g.history = [record];
      expect(g.service.checkNow(VIN)).to.equal(true);
      await g.clock.advance(0);
      expect(g.historyCalls).to.have.length(1);
      expect(g.server.entries).to.have.length(1);
    });

    it('sees an unplug that arrives as the first message after a restart', async () => {
      const f = await fixture({ since: T0 - 1000 });
      f.service.seedPlug(VIN, { 'vehicle.body.chargingPort.combinedStatus': { value: 'CONNECTED', timestamp: new Date(T0 - 3600 * 1000).toISOString() } });
      f.history = [bmwSession({ startTime: Math.floor(T0 / 1000) - 1800, endTime: Math.floor(T0 / 1000) })];
      plug(f, 'DISCONNECTED');
      await f.clock.advance(FETCH_DELAY_MS);
      expect(f.server.entries).to.have.length(1);
    });

    it('sends the charge without its level when Spritmonitor refuses the level, and warns once', async () => {
      const server = new FakeSpritmonitor();
      server.refusePercent = true;
      const f = await fixture({ since: T0 - 1000, server });
      f.history = [await chargeAndUnplug(f)];
      await f.clock.advance(FETCH_DELAY_MS);
      expect(f.server.entries).to.have.length(1);
      expect(f.server.entries[0].form).to.not.have.property('percent');
      expect(f.logs.warn.filter(line => line.includes('battery capacity'))).to.have.length(1);
    });

    it('pauses on a refused token and keeps the charge', async () => {
      const f = await fixture({ since: T0 - 1000 });
      f.history = [await chargeAndUnplug(f)];
      f.server.status = 401;
      await f.clock.advance(FETCH_DELAY_MS);
      expect(f.events.at(-1)?.status).to.equal('token_refused');
      expect(f.logs.warn.at(-1)).to.contain('API token');
      f.server.status = 200;
      await f.clock.advance(PAUSE_MS);
      expect(f.server.entries).to.have.length(1);
      expect(f.events.at(-1)?.status).to.equal('ok');
    });

    it('says "update the adapter" when the application id is refused', async () => {
      const f = await fixture({ since: T0 - 1000 });
      f.history = [await chargeAndUnplug(f)];
      f.server.status = 403;
      await f.clock.advance(FETCH_DELAY_MS);
      expect(f.events.at(-1)?.status).to.equal('app_refused');
      expect(f.events.at(-1)?.message).to.contain('update the adapter');
    });

    it('lists the choices when the token has several electric vehicles', async () => {
      const server = new FakeSpritmonitor();
      server.vehicles.push({ id: 7, make: 'MINI', model: 'Cooper SE', sign: '' });
      server.tanks[7] = [{ id: 1, fuelsorttype: 5 }];
      const f = await fixture({ since: T0 - 1000, server });
      f.history = [await chargeAndUnplug(f)];
      await f.clock.advance(FETCH_DELAY_MS);
      expect(f.events.at(-1)?.status).to.equal('no_vehicle');
      expect(f.logs.warn.at(-1)).to.contain('7 = MINI Cooper SE');
    });

    it('resends with the same client id after a lost reply, and gives up after repeated server errors', async () => {
      const f = await fixture({ since: T0 - 1000 });
      f.history = [await chargeAndUnplug(f)];
      f.server.addStatus = [502];
      await f.clock.advance(FETCH_DELAY_MS);
      expect(f.events.at(-1)?.status).to.equal('waiting');
      await f.clock.advance(SEND_RETRY_MS);
      expect(f.server.entries).to.have.length(1);
      const sent = f.server.requests.filter(request => request.method === 'post').map(request => new URLSearchParams(request.data).get('clientid'));
      expect(sent).to.have.length(2);
      expect(sent[0]).to.equal(sent[1]);

      const g = await fixture({ since: T0 - 1000 });
      g.history = [await chargeAndUnplug(g)];
      g.server.addStatus = Array<number>(MAX_SERVER_FAILURES).fill(500);
      await g.clock.advance(FETCH_DELAY_MS + MAX_SERVER_FAILURES * SEND_RETRY_MS);
      expect(g.server.entries).to.have.length(0);
      expect(g.logs.warn.at(-1)).to.contain('gave up');
      expect(SentLog.fromJSON(g.stored.get(VIN))?.sent.get(Math.floor((T0 + 60 * 1000) / 1000))).to.equal(null);
    });

    it('keeps a charge filed as first the first one on a resend', async () => {
      const f = await fixture({ since: T0 - 1000 });
      f.history = [await chargeAndUnplug(f)];
      // The first send is stored, but its reply is lost.
      const original = f.server.request.bind(f.server);
      let lost = false;
      f.server.request = async config => {
        const response = await original(config);
        if (config.method === 'post' && !lost) {
          lost = true;
          return { status: 504, data: '' };
        }
        return response;
      };
      await f.clock.advance(FETCH_DELAY_MS + SEND_RETRY_MS);
      expect(f.server.entries).to.have.length(1);
      expect(f.server.entries[0].form.type).to.equal('first');
    });

    it('skips a charge whose values Spritmonitor refuses', async () => {
      const f = await fixture({ since: T0 - 1000 });
      f.history = [await chargeAndUnplug(f)];
      f.server.addErrors = [{ odometer: { tooSmall: 'Odometer too small' } }];
      await f.clock.advance(FETCH_DELAY_MS);
      expect(f.server.entries).to.have.length(0);
      expect(f.events.at(-1)).to.deep.include({ status: 'error' });
      expect(f.logs.warn.at(-1)).to.contain('Odometer too small');
      expect(f.clock.pending()).to.have.length(0);
    });

    it('does not back-fill old charges into a newly chosen tank', async () => {
      const server = new FakeSpritmonitor();
      const f = await fixture({ since: T0 - 1000, server });
      f.history = [await chargeAndUnplug(f)];
      await f.clock.advance(FETCH_DELAY_MS);
      expect(server.entries).to.have.length(1);
      f.service.stop();

      server.vehicles = [{ id: 7, make: 'BMW', model: 'i5', sign: '' }];
      server.tanks[7] = [{ id: 1, fuelsorttype: 5 }];
      const g = await fixture({ stored: f.stored, server });
      // A charge that was due for the old tank but not sent yet.
      g.history = [...f.history, bmwSession({ startTime: Math.floor(T0 / 1000) + 30, endTime: Math.floor(T0 / 1000) + 50 })];
      g.service.checkNow(VIN);
      await g.clock.advance(0);
      expect(server.entries).to.have.length(1);
      expect(SentLog.fromJSON(g.stored.get(VIN))?.target).to.equal('7:1');
    });

    it('prices home charges only, in the configured currency', async () => {
      const home = { latitude: 48.13715, longitude: 11.57612 };
      const f = await fixture({ since: T0 - 1000, price: '0,30', home, currency: 'chf' });
      f.history = [await chargeAndUnplug(f)];
      await f.clock.advance(FETCH_DELAY_MS);
      expect(f.server.entries[0].form).to.deep.include({ price: '6.43', currencyid: '1', pricetype: '0' });
      expect(f.logs.info.at(-1)).to.contain('6.43 at home');

      const away = await fixture({ since: T0 - 1000, price: '0,30', home: { latitude: 52.52, longitude: 13.405 } });
      away.history = [await chargeAndUnplug(away)];
      await away.clock.advance(FETCH_DELAY_MS);
      expect(away.server.entries[0].form).to.not.have.property('price');
      expect(away.server.requests.some(request => request.url.endsWith('currencies.json'))).to.equal(false);

      const unknown = await fixture({ since: T0 - 1000, price: '0.30', home, currency: 'XYZ' });
      unknown.history = [await chargeAndUnplug(unknown)];
      await unknown.clock.advance(FETCH_DELAY_MS);
      expect(unknown.server.entries[0].form).to.not.have.property('price');
      expect(unknown.logs.warn.at(-1)).to.contain('currency XYZ');
    });

    it('sends the location only when switched on', async () => {
      const f = await fixture({ since: T0 - 1000, location: true });
      f.history = [await chargeAndUnplug(f)];
      await f.clock.advance(FETCH_DELAY_MS);
      expect(f.server.entries[0].form).to.deep.include({ position: '48.13715,11.57612', stationname: 'SWM' });
      const g = await fixture({ since: T0 - 1000 });
      g.history = [await chargeAndUnplug(g)];
      await g.clock.advance(FETCH_DELAY_MS);
      expect(g.server.entries[0].form).to.not.have.any.keys('position', 'location', 'stationname');
    });

    it('ignores vehicles that are not configured, and does nothing when disabled', async () => {
      const f = await fixture();
      expect(f.service.hasVehicle('WBY11AA0000000009')).to.equal(false);
      expect(f.service.checkNow('WBY11AA0000000009')).to.equal(false);
      f.service.handleTelemetry('WBY11AA0000000009', {});
      const disabled = new SpritmonitorService({
        enabled: false,
        vehicles: [{ enabled: true, vin: VIN, token: TOKEN }],
        fetchHistory: async () => [],
        quota: () => ({ remaining: 50, blocked: false }),
        loadLog: async () => null,
        saveLog: async () => {},
      });
      expect(disabled.hasVehicle(VIN)).to.equal(false);
    });

    it('ignores a plug reading older than the last one', async () => {
      const f = await fixture({ since: T0 - 1000 });
      plug(f, 'DISCONNECTED');
      f.service.handleTelemetry(VIN, {
        'vehicle.body.chargingPort.combinedStatus': { value: 'CONNECTED', timestamp: new Date(T0 - 3600 * 1000).toISOString() },
      });
      await f.clock.advance(60 * 1000);
      plug(f, 'DISCONNECTED');
      await f.clock.advance(FETCH_DELAY_MS);
      expect(f.historyCalls).to.have.length(0);
    });

    it('reads the plug state, ignoring unusable values', () => {
      expect(
        readPlugState({ 'vehicle.body.chargingPort.combinedStatus': { value: 'INVALID' }, 'vehicle.body.chargingPort.status': { value: 'CONNECTED' } }),
      ).to.deep.equal({
        plug: 'connected',
        at: null,
      });
      expect(readPlugState({})).to.equal(null);
    });
  });
});
