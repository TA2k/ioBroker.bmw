import { expect } from 'chai';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadAdapterFactory } from './testHelpers.test';
import * as auth from './lib/auth';

const VIN = 'WBY11AA0000000001';
const VIN2 = 'WBY11AA0000000002';
const SRC = __dirname;

interface LogLines {
  info: string[];
  warn: string[];
  error: string[];
  debug: string[];
}

/**
 * Real adapter instance (constructor only) with in-memory states and collected logs.
 *
 * @param config - Adapter configuration.
 */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function createInstance(config: Record<string, unknown> = {}) {
  const logs: LogLines = { info: [], warn: [], error: [], debug: [] };
  const states = new Map<string, { val: unknown; ack: boolean }>();
  const objects = new Map<string, unknown>();
  const scans: string[] = [];
  class MockAdapter {
    config: Record<string, unknown>;
    log: Record<string, (msg: unknown) => void>;
    constructor() {
      this.config = { clientId: 'test-client-id', interval: 0, ...config };
      this.log = {
        info: msg => logs.info.push(String(msg)),
        warn: msg => logs.warn.push(String(msg)),
        error: msg => logs.error.push(String(msg)),
        debug: msg => logs.debug.push(String(msg)),
      };
    }
    on(): void {}
    setState(id: string, val: unknown, ack: boolean): void {
      states.set(id, { val, ack });
    }
    async setStateAsync(id: string, val: unknown, ack: boolean): Promise<void> {
      states.set(id, { val, ack });
    }
    async getStateAsync(id: string): Promise<{ val: unknown; ack: boolean } | null> {
      return states.get(id) ?? null;
    }
    async getStatesAsync(pattern: string): Promise<Record<string, { val: unknown; ack: boolean }>> {
      scans.push(pattern);
      return Object.fromEntries([...states].filter(([id]) => id.endsWith('.spritmonitor.sentLog')));
    }
    async getForeignObjectAsync(): Promise<null> {
      return null;
    }
    async extendObjectAsync(id: string, obj: unknown): Promise<void> {
      objects.set(id, obj);
    }
    async extendObject(id: string, obj: unknown): Promise<void> {
      objects.set(id, obj);
    }
    decrypt(value: string): string {
      return value;
    }
    setTimeout(): undefined {
      return undefined;
    }
    clearTimeout(): void {}
  }
  const createAdapter = loadAdapterFactory({ '@iobroker/adapter-core': { Adapter: MockAdapter } });
  const adapter = createAdapter({});
  adapter.updateQuotaStates = () => ({ used: 0, remaining: 50 });
  adapter.fetchChargingHistory = async () => ({ data: [], totalSessions: 0 });
  return { adapter, logs, states, objects, scans };
}

/** Whether a src/lib module is currently loaded (tests run the TypeScript sources via ts-node). */
function isLoaded(name: string): boolean {
  const target = path.join(SRC, 'lib', name);
  return Object.keys(require.cache).some(file => file === target);
}

describe('Step 3: removed dependencies', () => {
  it('no longer depends on axios-retry or qs (package.json, lockfile, sources, build)', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(SRC, '..', 'package.json'), 'utf8'));
    expect(pkg.dependencies).to.not.have.property('axios-retry');
    expect(pkg.dependencies).to.not.have.property('qs');
    expect(pkg.devDependencies).to.not.have.property('@types/qs');
    const lock = JSON.parse(fs.readFileSync(path.join(SRC, '..', 'package-lock.json'), 'utf8'));
    for (const name of ['node_modules/axios-retry', 'node_modules/qs', 'node_modules/@types/qs', 'node_modules/is-retry-allowed']) {
      expect(Object.keys(lock.packages), name).to.not.include(name);
    }
    const files = [
      path.join(SRC, 'main.ts'),
      path.join(SRC, 'core-logic.test.ts'),
      ...fs.readdirSync(path.join(SRC, 'lib')).map(f => path.join(SRC, 'lib', f)),
      path.join(SRC, '..', 'build', 'main.js'),
      path.join(SRC, '..', 'build', 'lib', 'auth.js'),
    ];
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      expect(text, file).to.not.match(/axios-retry|['"]qs['"]/);
    }
  });

  it('creates the shared request client with the same defaults and without retry interceptors', () => {
    const { adapter } = createInstance();
    expect(adapter.requestClient.defaults.timeout).to.equal(30000);
    expect(adapter.requestClient.defaults.withCredentials).to.equal(true);
    expect(adapter.requestClient.interceptors.request.handlers.filter(Boolean)).to.have.lengthOf(0);
    expect(adapter.requestClient.interceptors.response.handlers.filter(Boolean)).to.have.lengthOf(0);
  });
});

describe('Step 3: URLSearchParams instead of qs for the OAuth form bodies', () => {
  /** Decode an application/x-www-form-urlencoded body into key/value pairs. */
  function decode(body: string): Array<[string, string]> {
    return [...new URLSearchParams(body)];
  }

  it('serializes the device-code token request exactly like the flat qs output for BMW values', () => {
    const body = {
      client_id: 'abc-123',
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: 'dc-456',
      code_verifier: 'AbC-_09xyz',
    };
    expect(new URLSearchParams(body).toString()).to.equal(
      'client_id=abc-123&grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code&device_code=dc-456&code_verifier=AbC-_09xyz',
    );
  });

  it('round-trips reserved characters, spaces, unicode and PKCE characters to the same decoded values', () => {
    const body = {
      refresh_token: 'r t+/=&?#%~*',
      client_id: "id!'()ä",
      grant_type: 'refresh_token',
    };
    const encoded = new URLSearchParams(body).toString();
    expect(decode(encoded)).to.deep.equal(Object.entries(body));
    // Characters that would break the form structure are always escaped.
    for (const escaped of ['%2B', '%2F', '%3D', '%26', '%3F', '%23']) {
      expect(encoded).to.include(escaped);
    }
  });

  it('sends the refresh request as a form-encoded string built with URLSearchParams', async () => {
    const requests: any[] = [];
    const adapter: any = {
      config: { clientId: 'test-client-id' },
      authApiBase: 'https://example.invalid/auth',
      session: { refresh_token: 'mock refresh+token', gcid: 'gcid' },
      log: { info() {}, warn() {}, error() {}, debug() {} },
      setState: () => {},
      requestClient: async (request: any) => {
        requests.push(request);
        return { data: { access_token: 'a', refresh_token: 'r', id_token: 'i', gcid: 'gcid' } };
      },
    };
    await auth.refreshToken(adapter);
    expect(requests).to.have.lengthOf(1);
    expect(requests[0].headers['Content-Type']).to.equal('application/x-www-form-urlencoded');
    expect(typeof requests[0].data).to.equal('string');
    expect(requests[0].data).to.equal('grant_type=refresh_token&refresh_token=mock+refresh%2Btoken&client_id=test-client-id');
    expect(decode(requests[0].data)).to.deep.equal([
      ['grant_type', 'refresh_token'],
      ['refresh_token', 'mock refresh+token'],
      ['client_id', 'test-client-id'],
    ]);
  });

  it('sends the device-code token poll as a form-encoded string built with URLSearchParams', async () => {
    const requests: any[] = [];
    let polls = 0;
    const adapter: any = {
      config: { clientId: 'test-client-id' },
      authApiBase: 'https://example.invalid/auth',
      session: null,
      log: { info() {}, warn() {}, error() {}, debug() {} },
      setState: () => {},
      extendObject: async () => {},
      sleep: async () => {},
      requestClient: async (request: any) => {
        requests.push(request);
        if (String(request.url).endsWith('/device/code')) {
          return {
            data: {
              device_code: 'dev code+1',
              user_code: 'USER-CODE',
              verification_uri: 'https://example.invalid/verify',
              expires_in: 300,
              interval: 1,
            },
          };
        }
        polls++;
        if (polls === 1) {
          throw Object.assign(new Error('pending'), { response: { status: 400, data: { error: 'authorization_pending' } } });
        }
        return { data: { access_token: 'a', refresh_token: 'r', id_token: 'i', gcid: 'gcid', expires_in: 3600 } };
      },
    };
    await auth.login(adapter);
    const tokenPolls = requests.filter(r => typeof r.data === 'string');
    expect(tokenPolls.length).to.be.at.least(1);
    for (const poll of tokenPolls) {
      expect(poll.headers['Content-Type']).to.equal('application/x-www-form-urlencoded');
      const fields = Object.fromEntries(decode(poll.data));
      expect(Object.keys(fields)).to.deep.equal(['client_id', 'grant_type', 'device_code', 'code_verifier']);
      expect(fields.client_id).to.equal('test-client-id');
      expect(fields.grant_type).to.equal('urn:ietf:params:oauth:grant-type:device_code');
      expect(fields.device_code).to.equal('dev code+1');
      expect(fields.code_verifier).to.match(/^[A-Za-z0-9\-._~]{43,128}$/);
    }
  });
});

describe('Step 3: lazy ABRP loading', () => {
  it('does not load the ABRP modules when ABRP is disabled', async () => {
    const f = createInstance({ abrpEnabled: false, abrpVehicles: [{ enabled: true, vin: VIN, token: 'x' }] });
    expect(isLoaded('abrp.ts')).to.equal(false);
    expect(isLoaded('abrpStates.ts')).to.equal(false);
    await f.adapter.initializeAbrp();
    await f.adapter.seedAbrpFromStoredStates();
    await f.adapter.createAbrpStates(VIN);
    expect(isLoaded('abrp.ts')).to.equal(false);
    expect(isLoaded('abrpStates.ts')).to.equal(false);
    expect(f.adapter.abrp).to.equal(null);
    expect(f.objects.size).to.equal(0);
    expect(f.logs.debug).to.include('ABRP live telemetry is disabled');
  });

  it('treats a missing abrpEnabled flag like disabled', async () => {
    const f = createInstance({});
    await f.adapter.initializeAbrp();
    expect(isLoaded('abrpStates.ts')).to.equal(false);
    expect(f.adapter.abrp).to.equal(null);
  });

  it('loads ABRP and creates its states when enabled', async () => {
    const f = createInstance({
      abrpEnabled: true,
      abrpApiKey: 'key',
      abrpVehicles: [{ enabled: true, vin: VIN, token: 'generic-token' }],
    });
    await f.adapter.initializeAbrp();
    expect(isLoaded('abrp.ts')).to.equal(true);
    expect(isLoaded('abrpStates.ts')).to.equal(true);
    expect(f.adapter.abrp).to.not.equal(null);
    expect(f.adapter.abrp.hasVehicle(VIN)).to.equal(true);
    expect([...f.objects.keys()]).to.include.members([VIN + '.abrp', VIN + '.abrp.sendNow']);
    await f.adapter.createAbrpStates(VIN);
    await f.adapter.seedAbrpFromStoredStates();
    expect(f.logs.info.some(line => line.includes('ABRP live telemetry enabled for 1 vehicle'))).to.equal(true);
  });

  it('answers sendNow with the unchanged warning while ABRP is disabled', async () => {
    const f = createInstance({ abrpEnabled: false });
    await f.adapter.initializeAbrp();
    await f.adapter.onStateChange('bmw.0.' + VIN + '.abrp.sendNow', { val: true, ack: false });
    expect(f.logs.warn).to.deep.equal(['ABRP sendNow for ' + VIN + ' was not queued: not-configured']);
    expect(f.states.get('bmw.0.' + VIN + '.abrp.sendNow')).to.deep.equal({ val: false, ack: true });
    expect(isLoaded('abrpStates.ts')).to.equal(false);
  });

  it('handles sendNow through the loaded service while ABRP is enabled', async () => {
    const f = createInstance({
      abrpEnabled: true,
      abrpApiKey: 'key',
      abrpVehicles: [{ enabled: true, vin: VIN, token: 'generic-token' }],
    });
    await f.adapter.initializeAbrp();
    await f.adapter.onStateChange('bmw.0.' + VIN + '.abrp.sendNow', { val: true, ack: false });
    // No cached SoC yet, so the enabled service reports no-fresh-soc instead of not-configured.
    expect(f.logs.warn).to.deep.equal(['ABRP sendNow for ' + VIN + ' was not queued: no-fresh-soc']);
    expect(f.states.get('bmw.0.' + VIN + '.abrp.sendNow')).to.deep.equal({ val: false, ack: true });
  });
});

describe('Step 3: lazy Spritmonitor loading', () => {
  const storedLog = '{"since":1,"salt":"' + 'a'.repeat(32) + '"}';

  it('does not load the Spritmonitor modules when disabled, but still resets stored sent logs', async () => {
    const f = createInstance({ spritmonitorEnabled: false, spritmonitorVehicles: [{ enabled: true, vin: VIN, token: 't' }] });
    f.states.set(VIN + '.spritmonitor.sentLog', { val: storedLog, ack: true });
    f.states.set(VIN2 + '.spritmonitor.sentLog', { val: '', ack: true });
    expect(isLoaded('spritmonitor.ts')).to.equal(false);
    await f.adapter.initializeSpritmonitor();
    expect(isLoaded('spritmonitor.ts')).to.equal(false);
    expect(isLoaded('spritmonitorStates.ts')).to.equal(false);
    expect(f.adapter.spritmonitor).to.equal(null);
    expect(f.scans).to.deep.equal(['*.spritmonitor.sentLog']);
    expect(f.states.get(VIN + '.spritmonitor.sentLog')).to.deep.equal({ val: '', ack: true });
    expect(f.logs.debug).to.include('Spritmonitor: ' + VIN + ' no longer sends; its sent log was reset');
    expect(f.logs.debug).to.include('Spritmonitor charging log is disabled');
    expect(f.objects.size).to.equal(0);
    await f.adapter.createSpritmonitorStates(VIN);
    expect(isLoaded('spritmonitorStates.ts')).to.equal(false);
    expect(f.objects.size).to.equal(0);
  });

  it('loads Spritmonitor, keeps the sent log of a sending vehicle and resets others when enabled', async () => {
    const f = createInstance({
      spritmonitorEnabled: true,
      spritmonitorVehicles: [{ enabled: true, vin: VIN, token: 't', vehicle: '' }],
    });
    f.states.set(VIN + '.spritmonitor.sentLog', { val: storedLog, ack: true });
    f.states.set(VIN2 + '.spritmonitor.sentLog', { val: storedLog, ack: true });
    await f.adapter.initializeSpritmonitor();
    expect(isLoaded('spritmonitor.ts')).to.equal(true);
    expect(isLoaded('spritmonitorStates.ts')).to.equal(true);
    expect(f.adapter.spritmonitor.hasVehicle(VIN)).to.equal(true);
    expect(JSON.parse(String(f.states.get(VIN + '.spritmonitor.sentLog')?.val)).since).to.equal(1);
    expect(f.states.get(VIN2 + '.spritmonitor.sentLog')?.val).to.equal('');
    expect([...f.objects.keys()]).to.include.members([VIN + '.spritmonitor', VIN + '.spritmonitor.checkNow']);
    f.adapter.spritmonitor.stop();
  });

  it('ignores checkNow with the unchanged warning while Spritmonitor is disabled', async () => {
    const f = createInstance({ spritmonitorEnabled: false });
    await f.adapter.initializeSpritmonitor();
    await f.adapter.onStateChange('bmw.0.' + VIN + '.spritmonitor.checkNow', { val: true, ack: false });
    expect(f.logs.warn).to.deep.equal(['Spritmonitor checkNow for ' + VIN + ' ignored: the vehicle is not configured for Spritmonitor']);
    expect(f.states.get('bmw.0.' + VIN + '.spritmonitor.checkNow')).to.deep.equal({ val: false, ack: true });
    expect(isLoaded('spritmonitorStates.ts')).to.equal(false);
  });

  it('runs checkNow through the loaded service while Spritmonitor is enabled', async () => {
    const f = createInstance({
      spritmonitorEnabled: true,
      spritmonitorVehicles: [{ enabled: true, vin: VIN, token: 't', vehicle: '' }],
    });
    await f.adapter.initializeSpritmonitor();
    const calls: string[] = [];
    const original = f.adapter.spritmonitor.checkNow.bind(f.adapter.spritmonitor);
    f.adapter.spritmonitor.checkNow = (vin: string) => {
      calls.push(vin);
      return original(vin);
    };
    await f.adapter.onStateChange('bmw.0.' + VIN + '.spritmonitor.checkNow', { val: true, ack: false });
    await f.adapter.onStateChange('bmw.0.' + VIN2 + '.spritmonitor.checkNow', { val: true, ack: false });
    expect(calls).to.deep.equal([VIN, VIN2]);
    expect(f.logs.warn).to.deep.equal(['Spritmonitor checkNow for ' + VIN2 + ' ignored: the vehicle is not configured for Spritmonitor']);
    expect(f.states.get('bmw.0.' + VIN + '.spritmonitor.checkNow')).to.deep.equal({ val: false, ack: true });
    f.adapter.spritmonitor.stop();
  });
});
