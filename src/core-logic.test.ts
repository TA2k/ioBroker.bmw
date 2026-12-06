/// <reference types="mocha" />
/* global describe, it */
'use strict';

const { expect } = require('chai');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const qs = require('qs');

const VIN = 'WBY11AA0000000001';
const SECOND_VIN = 'WBY11AA0000000002';
const LAT_KEY = 'vehicle.cabin.infotainment.navigation.currentLocation.latitude';
const LON_KEY = 'vehicle.cabin.infotainment.navigation.currentLocation.longitude';
const TOKEN_URL = 'https://customer.bmwgroup.com/gcdm/oauth/token';
const CONTAINERS_URL = 'https://api-cardata.bmwgroup.com/customers/containers';
const GEOCODE_DEBOUNCE_MS = 30 * 1000;
const REFRESH_INTERVAL_MS = 56 * 60 * 1000;
const FULL_DESCRIPTOR_COUNT = 287;
// Placeholder MQTT credentials used by the mocked client (not real secrets).
const MOCK_MQTT_ID_TOKEN = 'mock-id';
const OLD_MQTT_ID_TOKEN = 'old-id';
const STREAMING_DESCRIPTOR_COUNT = 245;
const REDUCED_DESCRIPTOR_COUNT = 78;

/**
 * Load main.js in a VM sandbox (same approach as main.test.js) and construct a Bmw
 * instance without starting an ioBroker adapter or touching the network.
 *
 * @param {{
 *   config?: Record<string, unknown>,
 *   storedStates?: Record<string, any>,
 *   requestHandler?: (config: any, count: number) => Promise<any>,
 *   nominatimHandler?: (url: string, config: any) => Promise<any>,
 *   mqttClient?: any,
 * }} [options]
 */
function createCoreFixture(options = {}) {
  const {
    config = {},
    storedStates = {},
    requestHandler = async request => {
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    },
    nominatimHandler = async () => {
      throw new Error('Unexpected Nominatim request');
    },
    mqttClient,
  } = options;

  /** @type {Array<{ id: string, fn: (...args: any[]) => any, ms: number, cleared: boolean }>} */
  const intervals = [];
  /** @type {Array<{ id: string, fn: (...args: any[]) => any, ms: number, cleared: boolean }>} */
  const timeouts = [];
  /** @type {{ info: string[], warn: string[], error: string[], debug: string[] }} */
  const logs = { info: [], warn: [], error: [], debug: [] };
  const states = new Map(Object.entries(storedStates));
  const objects = new Map();
  /** @type {any[]} */
  const requests = [];
  /** @type {any[]} */
  const nominatimRequests = [];
  /** @type {Array<{ id: string, data: any, options: any }>} */
  const parsed = [];
  /** @type {string[]} */
  const loginCalls = [];

  const mockClient = mqttClient || {
    connected: false,
    disconnecting: false,
    options: {},
    on() {},
    subscribe() {},
    end() {},
  };

  class MockAdapter {
    constructor() {
      this.config = {
        clientId: 'test-client-id',
        interval: 10,
        ignorelist: '',
        abrpEnabled: false,
        reverseGeocode: false,
        reducedContainer: false,
        ...config,
      };
      this.log = {
        /** @param {unknown} msg */
        info: msg => logs.info.push(String(msg)),
        /** @param {unknown} msg */
        warn: msg => logs.warn.push(String(msg)),
        /** @param {unknown} msg */
        error: msg => logs.error.push(String(msg)),
        /** @param {unknown} msg */
        debug: msg => logs.debug.push(String(msg)),
      };
    }
    on() {}
    subscribeStates() {}
    /**
     * @param {string} id
     * @param {unknown} val
     * @param {boolean} ack
     */
    setState(id, val, ack) {
      states.set(id, { val, ack });
    }
    /**
     * @param {string} id
     * @param {unknown} val
     * @param {boolean} ack
     */
    async setStateAsync(id, val, ack) {
      states.set(id, { val, ack });
    }
    /** @param {string} id */
    async getStateAsync(id) {
      return states.get(id) ?? null;
    }
    /**
     * @param {string} id
     * @param {unknown} obj
     */
    async extendObject(id, obj) {
      objects.set(id, obj);
    }
    /** @param {string} id */
    async getObjectAsync(id) {
      return objects.get(id) ?? null;
    }
    /** @param {string} id */
    async delObjectAsync(id) {
      objects.delete(id);
      states.delete(id);
    }
    /**
     * @param {() => any} fn
     * @param {number} ms
     */
    setInterval(fn, ms) {
      const handle = { id: `interval-${intervals.length + 1}`, fn, ms, cleared: false };
      intervals.push(handle);
      return handle;
    }
    /** @param {any} handle */
    clearInterval(handle) {
      if (handle) {
        handle.cleared = true;
      }
    }
    /**
     * @param {() => any} fn
     * @param {number} ms
     */
    setTimeout(fn, ms) {
      const handle = { id: `timeout-${timeouts.length + 1}`, fn, ms, cleared: false };
      timeouts.push(handle);
      return handle;
    }
    /** @param {any} handle */
    clearTimeout(handle) {
      if (handle) {
        handle.cleared = true;
      }
    }
  }

  const actualAxios = require('axios');
  const axiosStub = Object.assign(
    /** @param {any} config */
    function axiosRequest(config) {
      return actualAxios(config);
    },
    actualAxios,
    {
      create: actualAxios.create.bind(actualAxios),
      /**
       * @param {string} url
       * @param {any} requestConfig
       */
      get: async (url, requestConfig) => {
        nominatimRequests.push({ url, config: requestConfig });
        return await nominatimHandler(url, requestConfig);
      },
    },
  );

  const sandbox = {
    __dirname,
    module: { exports: /** @type {any} */ ({}) },
    // Production code in checkAndTriggerReverseGeocode uses the global clearTimeout
    // rather than this.clearTimeout. Mirror Node: cancel the same handle objects.
    clearTimeout: /** @param {any} handle */ handle => {
      if (handle) {
        handle.cleared = true;
      }
    },
    require: /** @param {string} name */ name => {
      if (name === '@iobroker/adapter-core') {
        return { Adapter: MockAdapter };
      }
      if (name === 'mqtt') {
        return { connect: () => mockClient };
      }
      if (name === 'axios') {
        return axiosStub;
      }
      return require(name);
    },
  };

  vm.runInNewContext(`${readFileSync(require.resolve('./main'), 'utf8')}\nmodule.exports = Bmw;`, sandbox);
  const BmwClass = /** @type {new (opts: Record<string, unknown>) => any} */ (sandbox.module.exports);
  const adapter = new BmwClass({});

  adapter.sleep = async () => {};
  adapter.json2iob = {
    /**
     * @param {string} id
     * @param {unknown} data
     * @param {unknown} parseOptions
     */
    parse: async (id, data, parseOptions) => {
      parsed.push({ id, data, options: parseOptions });
    },
  };
  adapter.requestClient = /** @param {any} requestConfig */ async requestConfig => {
    requests.push(requestConfig);
    return await requestHandler(requestConfig, requests.length);
  };
  adapter.login = async () => {
    loginCalls.push('login');
  };

  return {
    adapter,
    intervals,
    timeouts,
    logs,
    states,
    objects,
    requests,
    nominatimRequests,
    parsed,
    loginCalls,
    mockClient,
  };
}

/** @param {Record<string, any>} [extra] */
function storedSession(extra = {}) {
  return {
    'cardataauth.session': {
      val: JSON.stringify({
        access_token: 'mock-access',
        refresh_token: 'mock-refresh',
        id_token: 'mock-id',
        gcid: 'test-gcid',
        scope: 'cardata:api:read authenticate_user',
        expires_in: 3600,
        ...extra,
      }),
      ack: true,
    },
  };
}

function httpError(status, data = {}) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status, data },
  });
}

function tokenRequest(request) {
  return request.method === 'post' && request.url === TOKEN_URL;
}

function containerPost(request) {
  return request.method === 'post' && request.url === CONTAINERS_URL;
}

function containerList(request) {
  return request.method === 'get' && request.url === CONTAINERS_URL;
}

function descriptorCount(request) {
  return request.data?.technicalDescriptors?.length ?? 0;
}

function purposeOf(request) {
  return request.data?.purpose ?? '';
}

describe('Session token refresh', () => {
  it('starts a new login when no refresh token is stored and does not call the token endpoint', async () => {
    const f = createCoreFixture({
      requestHandler: async request => {
        throw new Error(`Unexpected request: ${request.url}`);
      },
    });
    f.adapter.session = { access_token: 'expired-access', gcid: 'test-gcid' };

    await f.adapter.refreshToken();

    expect(f.loginCalls).to.deep.equal(['login']);
    expect(f.requests).to.have.lengthOf(0);
  });

  it('refreshes tokens, stores the new session and updates the MQTT password', async () => {
    const f = createCoreFixture();
    f.adapter.session = {
      access_token: 'old-access',
      refresh_token: 'mock-refresh',
      id_token: 'old-id',
      gcid: 'test-gcid',
    };
    f.adapter.mqtt = { options: { password: OLD_MQTT_ID_TOKEN } };
    f.adapter.requestClient = async request => {
      f.requests.push(request);
      expect(tokenRequest(request)).to.equal(true);
      expect(request.headers['Content-Type']).to.equal('application/x-www-form-urlencoded');
      expect(request.data).to.equal(
        qs.stringify({
          grant_type: 'refresh_token',
          refresh_token: 'mock-refresh',
          client_id: 'test-client-id',
        }),
      );
      return {
        data: {
          access_token: 'new-access',
          refresh_token: 'new-refresh',
          id_token: 'new-id',
          gcid: 'new-gcid',
          expires_in: 3600,
        },
      };
    };

    await f.adapter.refreshToken();

    expect(f.adapter.session.access_token).to.equal('new-access');
    expect(f.adapter.session.refresh_token).to.equal('new-refresh');
    expect(f.adapter.session.id_token).to.equal('new-id');
    expect(f.adapter.session.gcid).to.equal('new-gcid');
    expect(f.states.get('cardataauth.session')?.val).to.include('new-access');
    expect(f.states.get('info.connection')).to.deep.equal({ val: true, ack: true });
    expect(f.adapter.mqtt.options.password).to.equal('new-id');
    expect(f.loginCalls).to.have.lengthOf(0);
  });

  it('keeps the existing gcid when the refresh response omits it', async () => {
    const f = createCoreFixture();
    f.adapter.session = {
      access_token: 'old-access',
      refresh_token: 'mock-refresh',
      id_token: 'old-id',
      gcid: 'test-gcid',
    };
    f.adapter.requestClient = async () => ({
      data: {
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        id_token: 'new-id',
        expires_in: 3600,
      },
    });

    await f.adapter.refreshToken();

    expect(f.adapter.session.gcid).to.equal('test-gcid');
    expect(f.adapter.session.access_token).to.equal('new-access');
  });

  it('starts a new login when refresh fails with an HTTP 4xx auth error', async () => {
    const f = createCoreFixture();
    f.adapter.session = { refresh_token: 'expired-refresh', gcid: 'test-gcid' };
    f.adapter.requestClient = async () => {
      throw httpError(401, { error: 'invalid_grant' });
    };

    await f.adapter.refreshToken();

    expect(f.loginCalls).to.deep.equal(['login']);
    expect(f.states.get('info.connection')).to.deep.equal({ val: false, ack: true });
    expect(f.logs.error.some(msg => msg.includes('HTTP 401'))).to.equal(true);
  });

  it('does not start a new login when refresh fails with a server or network error', async () => {
    const f = createCoreFixture();
    f.adapter.session = {
      access_token: 'old-access',
      refresh_token: 'mock-refresh',
      gcid: 'test-gcid',
    };
    f.adapter.requestClient = async () => {
      throw httpError(503, { error: 'temporarily_unavailable' });
    };

    await f.adapter.refreshToken();

    expect(f.loginCalls).to.have.lengthOf(0);
    expect(f.adapter.session.access_token).to.equal('old-access');
    expect(f.states.get('info.connection')).to.deep.equal({ val: false, ack: true });
    expect(f.logs.warn.some(msg => msg.includes('will retry on next refresh cycle'))).to.equal(true);
  });

  it('refreshes a stored session on startup and schedules a 56-minute refresh interval', async () => {
    const f = createCoreFixture({
      storedStates: storedSession(),
      requestHandler: async request => {
        if (tokenRequest(request)) {
          return {
            data: {
              access_token: 'new-access',
              refresh_token: 'new-refresh',
              id_token: 'new-id',
              gcid: 'test-gcid',
              expires_in: 3600,
            },
          };
        }
        throw new Error(`Unexpected request: ${request.url}`);
      },
    });
    f.adapter.getVehiclesv2 = async () => {
      f.adapter.discoverySucceeded = true;
    };
    f.adapter.seedAbrpFromStoredStates = async () => {};
    f.adapter.setupTelematicContainer = async () => true;
    f.adapter.connectMQTT = async () => true;
    f.adapter.initializeAbrp = async () => {};
    f.adapter.initializeTelematicData = () => {};

    await f.adapter.onReady();

    expect(f.requests.filter(tokenRequest)).to.have.lengthOf(1);
    expect(f.loginCalls).to.have.lengthOf(0);
    expect(f.adapter.session.access_token).to.equal('new-access');
    expect(f.intervals.some(interval => interval.ms === REFRESH_INTERVAL_MS)).to.equal(true);
  });

  it('starts a new login on startup when no stored session exists', async () => {
    const f = createCoreFixture({
      requestHandler: async request => {
        throw new Error(`Unexpected request: ${request.url}`);
      },
    });
    f.adapter.initializeAbrp = async () => {};
    f.adapter.initializeTelematicData = () => {};

    await f.adapter.onReady();

    expect(f.loginCalls).to.deep.equal(['login']);
    expect(f.requests).to.have.lengthOf(0);
    expect(f.intervals).to.have.lengthOf(0);
    expect(f.logs.error.some(msg => msg.includes('authentication failed'))).to.equal(true);
  });

  it('does not continue startup when refresh fails and no access token remains', async () => {
    const f = createCoreFixture({
      storedStates: storedSession({ access_token: undefined }),
      requestHandler: async request => {
        if (tokenRequest(request)) {
          throw Object.assign(new Error('getaddrinfo EAI_AGAIN customer.bmwgroup.com'), { code: 'EAI_AGAIN' });
        }
        throw new Error(`Unexpected request: ${request.url}`);
      },
    });
    f.adapter.initializeAbrp = async () => {};
    f.adapter.initializeTelematicData = () => {};

    await f.adapter.onReady();

    expect(f.loginCalls).to.have.lengthOf(0);
    expect(f.intervals).to.have.lengthOf(0);
    expect(f.logs.error.some(msg => msg.includes('authentication failed'))).to.equal(true);
  });

  it('refreshes the token when MQTT reports an authentication error', async () => {
    const client = Object.assign(new EventEmitter(), {
      connected: true,
      disconnecting: false,
      options: { password: MOCK_MQTT_ID_TOKEN },
      subscribe() {},
    });
    let refreshed = false;
    const f = createCoreFixture({ mqttClient: client });
    f.adapter.session = {
      access_token: 'old-access',
      refresh_token: 'mock-refresh',
      id_token: 'mock-id',
      gcid: 'test-gcid',
    };
    f.adapter.requestClient = async request => {
      f.requests.push(request);
      if (!tokenRequest(request)) {
        throw new Error(`Unexpected request: ${request.url}`);
      }
      refreshed = true;
      return {
        data: {
          access_token: 'new-access',
          refresh_token: 'new-refresh',
          id_token: 'new-id',
          gcid: 'test-gcid',
        },
      };
    };

    const connected = await f.adapter.connectMQTT();
    expect(connected).to.not.equal(false);
    client.emit('error', new Error('Bad username or password'));
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));

    expect(refreshed).to.equal(true);
    expect(f.adapter.session.access_token).to.equal('new-access');
    expect(f.logs.warn.some(msg => msg.includes('MQTT authentication failed') && msg.includes('refreshing token'))).to.equal(true);
  });
});

describe('Reverse-geocode debounce', () => {
  function positionPayload(latitude, longitude) {
    return {
      [LAT_KEY]: { value: String(latitude) },
      [LON_KEY]: { value: String(longitude) },
    };
  }

  it('does nothing when reverse geocoding is disabled', () => {
    const f = createCoreFixture({ config: { reverseGeocode: false } });
    f.adapter.checkAndTriggerReverseGeocode(VIN, 52.52, 13.405);
    expect(f.timeouts).to.have.lengthOf(0);
  });

  it('schedules a 30s timer on the first position and geocodes only after it elapses', async () => {
    const f = createCoreFixture({
      config: { reverseGeocode: true },
      nominatimHandler: async () => ({ data: { display_name: 'Unter den Linden 1, 10117 Berlin', address: {} } }),
    });

    f.adapter.checkAndTriggerReverseGeocode(VIN, 52.52, 13.405);

    expect(f.timeouts).to.have.lengthOf(1);
    expect(f.timeouts[0].ms).to.equal(GEOCODE_DEBOUNCE_MS);
    expect(f.nominatimRequests).to.have.lengthOf(0);

    await f.timeouts[0].fn();

    expect(f.nominatimRequests).to.have.lengthOf(1);
    expect(f.nominatimRequests[0].url).to.equal('https://nominatim.openstreetmap.org/reverse');
    expect(f.nominatimRequests[0].config.params).to.deep.include({ lat: 52.52, lon: 13.405, format: 'json', zoom: 18 });
  });

  it('resets the timer when the position changes and geocodes only the latest coordinates', async () => {
    const f = createCoreFixture({
      config: { reverseGeocode: true },
      nominatimHandler: async () => ({ data: { display_name: 'Alexanderplatz, Berlin', address: {} } }),
    });

    f.adapter.checkAndTriggerReverseGeocode(VIN, 52.52, 13.405);
    f.adapter.checkAndTriggerReverseGeocode(VIN, 52.53, 13.41);

    expect(f.timeouts).to.have.lengthOf(2);
    expect(f.timeouts[0].cleared).to.equal(true);
    expect(f.timeouts[1].cleared).to.equal(false);

    await f.timeouts[1].fn();

    expect(f.nominatimRequests).to.have.lengthOf(1);
    expect(f.nominatimRequests[0].config.params.lat).to.equal(52.53);
    expect(f.nominatimRequests[0].config.params.lon).to.equal(13.41);
  });

  it('does not reset the timer when the same position is reported again', () => {
    const f = createCoreFixture({ config: { reverseGeocode: true } });

    f.adapter.checkAndTriggerReverseGeocode(VIN, 52.52, 13.405);
    f.adapter.checkAndTriggerReverseGeocode(VIN, 52.52, 13.405);

    expect(f.timeouts).to.have.lengthOf(1);
    expect(f.timeouts[0].cleared).to.equal(false);
  });

  it('keeps independent debounce timers per VIN', () => {
    const f = createCoreFixture({ config: { reverseGeocode: true } });

    f.adapter.checkAndTriggerReverseGeocode(VIN, 52.52, 13.405);
    f.adapter.checkAndTriggerReverseGeocode(SECOND_VIN, 48.14, 11.58);
    f.adapter.checkAndTriggerReverseGeocode(VIN, 52.53, 13.41);

    expect(f.timeouts).to.have.lengthOf(3);
    expect(f.timeouts[0].cleared).to.equal(true);
    expect(f.timeouts[1].cleared).to.equal(false);
    expect(f.timeouts[2].cleared).to.equal(false);
  });

  it('ignores missing or invalid coordinates from telematic data', () => {
    const f = createCoreFixture({ config: { reverseGeocode: true } });

    f.adapter.checkPositionFromData(VIN, {});
    f.adapter.checkPositionFromData(VIN, { [LAT_KEY]: { value: '52.52' } });
    f.adapter.checkPositionFromData(VIN, {
      [LAT_KEY]: { value: 'not-a-number' },
      [LON_KEY]: { value: '13.405' },
    });

    expect(f.timeouts).to.have.lengthOf(0);
  });

  it('starts the debounce timer from checkPositionFromData when both coordinates are present', () => {
    const f = createCoreFixture({ config: { reverseGeocode: true } });

    f.adapter.checkPositionFromData(VIN, positionPayload(48.137, 11.575));

    expect(f.timeouts).to.have.lengthOf(1);
    expect(f.adapter.lastPosition[VIN]).to.deep.equal({ lat: 48.137, lon: 11.575 });
  });

  it('writes a parsed address via json2iob and skips empty Nominatim results', async () => {
    let calls = 0;
    const f = createCoreFixture({
      config: { reverseGeocode: true },
      nominatimHandler: async () => {
        calls += 1;
        if (calls === 1) {
          return { data: {} };
        }
        return {
          data: {
            display_name: 'Unter den Linden 1, 10117 Berlin, Deutschland',
            address: {
              road: 'Unter den Linden',
              house_number: '1',
              postcode: '10117',
              city: 'Berlin',
              country: 'Deutschland',
            },
          },
        };
      },
    });

    await f.adapter.reversePosition(52.52, 13.405, VIN);
    expect(f.parsed).to.have.lengthOf(0);

    await f.adapter.reversePosition(52.52, 13.405, VIN);
    expect(f.parsed).to.have.lengthOf(1);
    expect(f.parsed[0].id).to.equal(`${VIN}.position.address`);
    expect(f.parsed[0].data).to.deep.include({
      displayName: 'Unter den Linden 1, 10117 Berlin, Deutschland',
      road: 'Unter den Linden',
      house_number: '1',
      postcode: '10117',
      city: 'Berlin',
      country: 'Deutschland',
      latitude: 52.52,
      longitude: 13.405,
    });
  });

  it('logs a Nominatim error and does not throw', async () => {
    const f = createCoreFixture({
      nominatimHandler: async () => {
        throw new Error('Nominatim timeout');
      },
    });

    await f.adapter.reversePosition(52.52, 13.405, VIN);

    expect(f.parsed).to.have.lengthOf(0);
    expect(f.logs.error.some(msg => msg.includes('Nominatim timeout'))).to.equal(true);
  });
});

describe('Telematic container creation fallback', () => {
  /**
   * @param {(request: any, posts: any[]) => Promise<any>|any} onPost
   */
  function containerFixture(onPost) {
    const posts = [];
    const f = createCoreFixture({
      requestHandler: async request => {
        if (containerList(request)) {
          return { data: { containers: [] } };
        }
        if (containerPost(request)) {
          posts.push(request);
          return await onPost(request, posts);
        }
        throw new Error(`Unexpected request: ${request.method} ${request.url}`);
      },
    });
    f.adapter.session = {
      access_token: 'mock-access',
      gcid: 'test-gcid',
      scope: 'cardata:api:read authenticate_user',
    };
    f.adapter.vinArray = [];
    f.adapter.containerId = null;
    return { f, posts };
  }

  it('creates the full retrievable set on the first attempt', async () => {
    const { f, posts } = containerFixture(() => ({ data: { containerId: 'cont-full' } }));

    const success = await f.adapter.createTelematicContainer();

    expect(success).to.equal(true);
    expect(posts).to.have.lengthOf(1);
    expect(descriptorCount(posts[0])).to.equal(FULL_DESCRIPTOR_COUNT);
    expect(purposeOf(posts[0])).to.include('Full container [v5]');
    expect(f.adapter.containerId).to.equal('cont-full');
    expect(f.states.get('containerInfo.containerId')?.val).to.equal('cont-full');
  });

  it('falls back to the streaming set after the full set is refused with CU-403', async () => {
    const { f, posts } = containerFixture((_request, currentPosts) => {
      if (currentPosts.length === 1) {
        throw httpError(403, { exveErrorId: 'CU-403' });
      }
      return { data: { containerId: 'cont-stream' } };
    });

    const success = await f.adapter.createTelematicContainer();

    expect(success).to.equal(true);
    expect(posts).to.have.lengthOf(2);
    expect(descriptorCount(posts[0])).to.equal(FULL_DESCRIPTOR_COUNT);
    expect(descriptorCount(posts[1])).to.equal(STREAMING_DESCRIPTOR_COUNT);
    expect(purposeOf(posts[1])).to.include('Streaming container (auto-fallback) [v5]');
    expect(f.adapter.containerId).to.equal('cont-stream');
    expect(f.logs.warn.some(msg => msg.includes('Trying a smaller set') && msg.includes(String(STREAMING_DESCRIPTOR_COUNT)))).to.equal(
      true,
    );
  });

  it('falls back to the reduced set after the full and streaming sets are refused with HTTP 403', async () => {
    const { f, posts } = containerFixture((_request, currentPosts) => {
      if (currentPosts.length < 3) {
        throw httpError(403, { exveErrorId: 'CU-403' });
      }
      return { data: { containerId: 'cont-reduced' } };
    });

    const success = await f.adapter.createTelematicContainer();

    expect(success).to.equal(true);
    expect(posts).to.have.lengthOf(3);
    expect(descriptorCount(posts[0])).to.equal(FULL_DESCRIPTOR_COUNT);
    expect(descriptorCount(posts[1])).to.equal(STREAMING_DESCRIPTOR_COUNT);
    expect(descriptorCount(posts[2])).to.equal(REDUCED_DESCRIPTOR_COUNT);
    expect(purposeOf(posts[2])).to.include('Reduced container (auto-fallback) [v5]');
    expect(f.adapter.containerId).to.equal('cont-reduced');
  });

  it('rethrows a non-403 error without trying a smaller set', async () => {
    const { f, posts } = containerFixture(() => {
      throw httpError(500, { exveErrorId: 'CU-500' });
    });

    const success = await f.adapter.createTelematicContainer();

    expect(success).to.equal(false);
    expect(posts).to.have.lengthOf(1);
    expect(descriptorCount(posts[0])).to.equal(FULL_DESCRIPTOR_COUNT);
    expect(f.adapter.containerId).to.equal(null);
    expect(f.logs.error.some(msg => msg.includes('Failed to create telematic container'))).to.equal(true);
  });

  it('rethrows when the last (reduced) tier is also refused with CU-403', async () => {
    const { f, posts } = containerFixture(() => {
      throw httpError(403, { exveErrorId: 'CU-403' });
    });

    const success = await f.adapter.createTelematicContainer();

    expect(success).to.equal(false);
    expect(posts).to.have.lengthOf(3);
    expect(descriptorCount(posts[0])).to.equal(FULL_DESCRIPTOR_COUNT);
    expect(descriptorCount(posts[1])).to.equal(STREAMING_DESCRIPTOR_COUNT);
    expect(descriptorCount(posts[2])).to.equal(REDUCED_DESCRIPTOR_COUNT);
    expect(f.adapter.containerId).to.equal(null);
    expect(f.logs.error.some(msg => msg.includes('CU-403') && msg.includes('BMW-side authorization refusal'))).to.equal(true);
  });
});

describe('Charging history paging', () => {
  const fromDate = '2026-10-31T00:00:00.000Z';
  const toDate = '2026-11-30T00:00:00.000Z';
  const historyUrl = `https://api-cardata.bmwgroup.com/customers/vehicles/${VIN}/chargingHistory`;

  /**
   * @param {(request: any, count: number) => Promise<any>|any} handler
   */
  function historyFixture(handler) {
    const f = createCoreFixture({
      requestHandler: async (request, count) => handler(request, count),
    });
    f.adapter.session = { access_token: 'mock-access', gcid: 'test-gcid' };
    return f;
  }

  it('returns a single page when no next_token is present', async () => {
    const f = historyFixture(request => {
      expect(request.method).to.equal('get');
      expect(request.url).to.equal(historyUrl);
      expect(request.params).to.deep.equal({ from: fromDate, to: toDate });
      return { data: { data: [{ id: 's1' }, { id: 's2' }] } };
    });

    const result = await f.adapter.fetchChargingHistory(VIN, fromDate, toDate);

    expect(result).to.deep.equal({ data: [{ id: 's1' }, { id: 's2' }], totalSessions: 2 });
    expect(f.requests).to.have.lengthOf(1);
  });

  it('follows next_token pages and merges all sessions', async () => {
    const f = historyFixture(request => {
      if (!request.params.nextToken) {
        return { data: { data: [{ id: 's1' }], next_token: 'page-2' } };
      }
      if (request.params.nextToken === 'page-2') {
        return { data: { data: [{ id: 's2' }], next_token: 'page-3' } };
      }
      expect(request.params.nextToken).to.equal('page-3');
      return { data: { data: [{ id: 's3' }] } };
    });

    const result = await f.adapter.fetchChargingHistory(VIN, fromDate, toDate);

    expect(f.requests).to.have.lengthOf(3);
    expect(f.requests[0].params).to.deep.equal({ from: fromDate, to: toDate });
    expect(f.requests[1].params).to.deep.equal({ from: fromDate, to: toDate, nextToken: 'page-2' });
    expect(f.requests[2].params).to.deep.equal({ from: fromDate, to: toDate, nextToken: 'page-3' });
    expect(result).to.deep.equal({
      data: [{ id: 's1' }, { id: 's2' }, { id: 's3' }],
      totalSessions: 3,
    });
  });

  it('returns null when the first page fails', async () => {
    const f = historyFixture(() => {
      throw httpError(500, { message: 'backend error' });
    });

    const result = await f.adapter.fetchChargingHistory(VIN, fromDate, toDate);

    expect(result).to.equal(null);
    expect(f.logs.error.some(msg => msg.includes('Failed to fetch charging history') && msg.includes(VIN))).to.equal(true);
  });

  it('keeps already fetched sessions when a later page fails', async () => {
    const f = historyFixture(request => {
      if (!request.params.nextToken) {
        return { data: { data: [{ id: 's1' }, { id: 's2' }], next_token: 'page-2' } };
      }
      throw httpError(503, { message: 'temporarily unavailable' });
    });

    const result = await f.adapter.fetchChargingHistory(VIN, fromDate, toDate);

    expect(result).to.deep.equal({ data: [{ id: 's1' }, { id: 's2' }], totalSessions: 2 });
    expect(f.requests).to.have.lengthOf(2);
  });

  it('stores the merged history for the last 30 days when the remote button is pressed', async () => {
    const f = historyFixture(request => {
      if (!request.params.nextToken) {
        return { data: { data: [{ id: 's1' }], next_token: 'page-2' } };
      }
      return { data: { data: [{ id: 's2' }] } };
    });

    const before = Date.now();
    await f.adapter.handleRemoteApiCall(VIN, 'chargingHistory');
    const after = Date.now();

    expect(f.requests).to.have.lengthOf(2);
    expect(f.parsed).to.have.lengthOf(1);
    expect(f.parsed[0].id).to.equal(`${VIN}.api.chargingHistory`);
    expect(f.parsed[0].data.data).to.deep.equal([{ id: 's1' }, { id: 's2' }]);
    expect(f.parsed[0].data.totalSessions).to.equal(2);
    const rangeTo = Date.parse(f.parsed[0].data.dateRange.to);
    const rangeFrom = Date.parse(f.parsed[0].data.dateRange.from);
    expect(rangeTo - rangeFrom).to.equal(30 * 24 * 60 * 60 * 1000);
    expect(rangeTo).to.be.at.least(before);
    expect(rangeTo).to.be.at.most(after);
    expect(f.parsed[0].options.channelName).to.equal('Charging History');
  });
});
