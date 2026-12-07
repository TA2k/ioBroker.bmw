// The adapter-core module gives you access to the core ioBroker functions you need to create an adapter
import * as utils from '@iobroker/adapter-core';
import axios, { type AxiosInstance, type AxiosRequestConfig, type AxiosResponse } from 'axios';

import Json2iob from 'json2iob';
import axiosRetry from 'axios-retry';
import * as mqtt from 'mqtt';
import {
  BMW_AUX_KEYS,
  BMW_SOC_KEYS,
  AbrpTelemetryService,
  normalizeVehicleTokens,
  normalizeVin,
  recoverDoubleEncryptedVehicleTokens,
  type AbrpStatusEvent,
} from './lib/abrp';
import type {
  BmwSession,
  ChargingHistoryParams,
  DescriptionMap,
  LastPositionMap,
  ReverseGeocodeTimerMap,
  StatesMap,
  StoredTelematicMap,
  TelematicDataMap,
  TelematicFetchError,
  BasicDataResponse,
  ChargingHistoryResponse,
  NominatimReverseResponse,
  StreamMessage,
  TelematicContainerResponse,
} from './lib/types';
import { asRequestError, errorMessage } from './lib/errors';
import type { BmwAdapterHost } from './lib/adapterHost';
import * as auth from './lib/auth';
import * as cardataApi from './lib/cardataApi';
import * as telematicCatalogue from './lib/telematicCatalogue';
import * as telematicContainer from './lib/telematicContainer';
import * as vehicles from './lib/vehicles';
import { API_QUOTA_LIMIT } from './lib/cardataApi';

// Delay before performing a single early vehicle discovery retry when startup discovery fails.
const DISCOVERY_RETRY_DELAY_MS = 60 * 1000;

class Bmw extends utils.Adapter implements BmwAdapterHost {
  // BMW CarData API endpoints
  carDataApiBase = 'https://api-cardata.bmwgroup.com';
  authApiBase = 'https://customer.bmwgroup.com/gcdm/oauth';

  // Core properties
  updateInterval: ioBroker.Interval | undefined;
  refreshTokenInterval: ioBroker.Interval | undefined;
  discoveryRetryTimeout: ioBroker.Timeout | null | undefined = null;
  discoverySucceeded = false;
  discoveryInProgress = false;
  vinArray: string[] = [];
  session: BmwSession = {};
  json2iob: Json2iob;

  // MQTT client
  mqtt: mqtt.MqttClient | null = null;

  // Optional ABRP live telemetry service
  abrp: AbrpTelemetryService | null = null;
  abrpConnectedVins = new Set<string>();

  // API quota tracking
  apiCalls: number[] = [];
  carDataQuotaBlockedUntil = 0;

  // Container ID for telematic data
  containerId: string | null = null;

  // Flag to track initial login (not adapter restart)
  initialLogin = false;

  // Position tracking for reverse geocoding debounce
  lastPosition: LastPositionMap = {};
  reverseGeocodeTimers: ReverseGeocodeTimerMap = {};

  // Initialize descriptions and states from telematic.json
  description: DescriptionMap = {};
  states: StatesMap = {};

  telematicFetchError: TelematicFetchError | null | undefined;

  requestClient: AxiosInstance;

  /**
   * @param [options] - Optional adapter configuration options.
   */
  public constructor(options?: Partial<utils.AdapterOptions>) {
    super({
      ...options,
      name: 'bmw',
    });
    this.on('ready', this.onReady.bind(this));
    this.on('stateChange', this.onStateChange.bind(this));
    this.on('unload', this.onUnload.bind(this));

    this.json2iob = new Json2iob(this);

    this.requestClient = axios.create({
      withCredentials: true,
    });
    axiosRetry(this.requestClient, {
      retries: 0,
      retryDelay: () => {
        return 5000;
      },
    });
  }

  /**
   * Is called when databases are connected and adapter received configuration.
   */
  async onReady(): Promise<void> {
    this.discoverySucceeded = false;
    this.discoveryInProgress = false;
    if (this.discoveryRetryTimeout) {
      this.clearTimeout(this.discoveryRetryTimeout);
      this.discoveryRetryTimeout = null;
    }

    void this.setState('info.connection', false, true);
    void this.setState('info.mqttConnected', false, true);

    await this.initializeAbrp();

    // Validate configuration
    if (!this.config.clientId) {
      this.log.error(`BMW CarData Client ID not configured! Please set up in adapter settings.`);
      this.log.info(`Visit BMW ConnectedDrive portal, go to CarData section, and generate a client ID`);
      return;
    }

    if (this.config.interval < 10 && this.config.interval !== 0) {
      this.log.info('Setting minimum interval to 10 minutes due to API quota limits');
      this.config.interval = 10;
    }

    this.subscribeStates('*');

    this.initializeTelematicData();

    // Initialize API quota tracking - restore from saved history
    const apiCallsHistoryState = await this.getStateAsync('info.apiCallsHistory');
    if (apiCallsHistoryState?.val && typeof apiCallsHistoryState.val === 'string') {
      try {
        this.apiCalls = JSON.parse(apiCallsHistoryState.val) as number[];
        this.log.debug(`Restored ${this.apiCalls.length} API call timestamps from history`);
      } catch (error) {
        this.log.error(`Failed to parse API calls history: ${errorMessage(error)}`);
        this.log.warn('Failed to parse API calls history, starting fresh');
        this.apiCalls = [];
      }
    } else {
      this.apiCalls = [];
    }

    const quotaBlockedState = await this.getStateAsync('info.carDataQuotaBlockedUntil');
    const quotaBlockedUntil = typeof quotaBlockedState?.val === 'string' ? Date.parse(quotaBlockedState.val) : NaN;
    if (Number.isFinite(quotaBlockedUntil) && quotaBlockedUntil > Date.now()) {
      this.carDataQuotaBlockedUntil = quotaBlockedUntil;
      const remainingMinutes = Math.max(1, Math.ceil((quotaBlockedUntil - Date.now()) / 60000));
      this.log.warn(`BMW CarData REST cooldown restored; requests remain paused for about ${remainingMinutes} minute(s). MQTT streaming continues.`);
    } else if (quotaBlockedState?.val) {
      await this.setStateAsync('info.carDataQuotaBlockedUntil', '', true);
    }

    // Calculate and set quota states based on restored history
    this.updateQuotaStates();

    // Try to restore stored session
    const sessionState = await this.getStateAsync('cardataauth.session');
    if (sessionState?.val && typeof sessionState.val === 'string') {
      try {
        this.session = JSON.parse(sessionState.val) as BmwSession;
        this.log.info('Found stored BMW CarData session');

        // Try to refresh tokens
        await this.refreshToken();
      } catch (error) {
        this.log.warn(`Failed to parse stored session, starting new login ${errorMessage(error)}`);
        await this.login();
      }
    } else {
      this.log.info('No stored session found, starting BMW CarData authorization');
      await this.login();
    }

    // Proceed if we have valid tokens
    if (this.session.access_token && this.session.gcid) {
      this.log.info('Starting BMW CarData vehicle discovery...');

      // Get vehicles first to populate vinArray
      await this.getVehiclesv2(true);

      // Initialize ABRP immediately from persisted BMW values, even while the car sleeps.
      await this.seedAbrpFromStoredStates();

      // Setup telematic container after we have vehicles
      await this.setupTelematicContainer();

      // Connect MQTT after successful auth
      await this.connectMQTT();
      // Start periodic token refresh (every 45 minutes)
      this.refreshTokenInterval = this.setInterval(
        async () => {
          await this.refreshToken();
        },
        56 * 60 * 1000,
      );

      // Start periodic telematic data updates (respecting quota limits).
      // Always schedule when interval > 0 so failed startup discovery can recover automatically.
      if (this.config.interval > 0) {
        if (this.vinArray.length > 0) {
          this.log.info(`Setting up periodic telematic data updates every ${this.config.interval} minutes for ${this.vinArray.length} vehicle(s)`);
        } else if (!this.discoverySucceeded) {
          this.log.warn(
            `No vehicles discovered yet; scheduling periodic telematic data updates every ${this.config.interval} minutes and retrying vehicle discovery`,
          );
        } else {
          this.log.warn(`No BMW vehicles found; periodic telematic data updates every ${this.config.interval} minutes will wait for vehicles`);
        }

        this.updateInterval = this.setInterval(
          async () => {
            await this.runPeriodicTelematicUpdate();
          },
          this.config.interval * 60 * 1000,
        );
      } else if (this.config.interval === 0) {
        this.log.info('Periodic telematic data updates disabled (interval = 0)');
      }

      if (!this.discoverySucceeded) {
        this.scheduleDiscoveryRetry();
      }

      this.log.info(`BMW CarData adapter startup complete`);
      this.log.info(`MQTT streaming: enabled`);
      this.log.info(
        `API quota: ${API_QUOTA_LIMIT - this.apiCalls.length}/${API_QUOTA_LIMIT} calls remaining for API calls. Updates via MQTT do not count against quota.`,
      );
    } else {
      this.log.error('BMW CarData authentication failed');
    }
  }

  /**
   * Schedule a single early retry for vehicle discovery after startup discovery failed.
   */
  scheduleDiscoveryRetry(): void {
    if (this.discoveryRetryTimeout || this.discoverySucceeded) {
      return;
    }

    this.log.info(`Scheduling one-time BMW CarData vehicle discovery retry in ${DISCOVERY_RETRY_DELAY_MS / 1000} seconds`);
    this.discoveryRetryTimeout = this.setTimeout(async () => {
      this.discoveryRetryTimeout = null;
      if (this.discoverySucceeded) {
        return;
      }

      const discovered = await this.retryVehicleDiscovery();
      if (discovered && this.vinArray.length > 0 && this.config.interval > 0) {
        await this.runPeriodicTelematicUpdate();
      }
    }, DISCOVERY_RETRY_DELAY_MS);
  }

  /**
   * Retry BMW CarData vehicle discovery without repeating first-start cleanup.
   *
   * @returns True if vehicle discovery succeeded.
   */
  async retryVehicleDiscovery(): Promise<boolean> {
    if (this.discoverySucceeded || this.discoveryInProgress) {
      return this.discoverySucceeded;
    }

    if (this.carDataQuotaBlockedUntil > Date.now()) {
      const remainingMinutes = Math.max(1, Math.ceil((this.carDataQuotaBlockedUntil - Date.now()) / 60000));
      this.log.warn(`Skipping BMW CarData vehicle discovery retry during CU-429 cooldown (${remainingMinutes} minute(s) remaining)`);
      return false;
    }

    this.discoveryInProgress = true;
    try {
      this.log.info('Retrying BMW CarData vehicle discovery...');
      await this.getVehiclesv2(false);
      return this.discoverySucceeded;
    } finally {
      this.discoveryInProgress = false;
    }
  }

  /**
   * Execute one periodic telematic update cycle, retrying discovery first if needed.
   */
  async runPeriodicTelematicUpdate(): Promise<void> {
    // Update quota states (expired calls removed automatically)
    this.updateQuotaStates();

    if (!this.discoverySucceeded) {
      if (this.vinArray.length === 0) {
        this.log.warn('No vehicles discovered yet; retrying BMW CarData vehicle discovery before periodic update');
      }
      await this.retryVehicleDiscovery();
    }

    if (this.vinArray.length === 0) {
      if (this.discoverySucceeded) {
        this.log.warn('No BMW vehicles available; skipping periodic telematic data update');
      } else {
        this.log.warn('Vehicle discovery has not succeeded yet; skipping periodic telematic data update');
      }
      return;
    }

    if (this.discoverySucceeded && this.discoveryRetryTimeout) {
      this.clearTimeout(this.discoveryRetryTimeout);
      this.discoveryRetryTimeout = null;
    }

    // Periodic telematic data refresh - MQTT provides real-time updates
    if (!this.containerId) {
      this.log.warn(`No container ID available for periodic telematic data fetch, setting up container...`);
      const setupSuccess = await this.setupTelematicContainer();
      if (!setupSuccess) {
        this.log.error(`Failed to setup telematic container for periodic updates`);
        return;
      }
    }

    for (const vin of this.vinArray) {
      this.log.debug(`Periodic telematic data refresh for ${vin}`);
      try {
        const telematicData = await this.getTelematicContainer(vin, this.containerId);
        if (telematicData && telematicData.telematicData) {
          // Store telematic data and forward a fresh configured SoC to ABRP.
          await this.processTelematicData(vin, telematicData.telematicData);

          // Update lastAPIUpdate timestamp
          await this.setState(`${vin}.lastStreamViaAPIUpdate`, new Date().toISOString(), true);

          this.log.debug(`✓ Periodic telematic data update for ${vin}: ${Object.keys(telematicData.telematicData).length} data points`);
        } else {
          this.log.warn(`No telematic data retrieved for ${vin} during periodic update`);
        }
      } catch (error) {
        this.log.error(`Periodic telematic data fetch failed for ${vin}: ${errorMessage(error)}`);
      }
    }
  }

  /** Initialize the optional ABRP telemetry service without affecting BMW startup. */
  async initializeAbrp(): Promise<void> {
    const enabled = this.config.abrpEnabled === true;
    const apiKey = typeof this.config.abrpApiKey === 'string' ? this.config.abrpApiKey.trim() : '';
    const recovery = recoverDoubleEncryptedVehicleTokens(this.config.abrpVehicles, value => this.decrypt(value));
    const abrpVehicles = recovery.vehicles;
    const vehicleTokens = normalizeVehicleTokens(abrpVehicles);

    this.abrp = new AbrpTelemetryService({
      enabled,
      apiKey,
      vehicles: abrpVehicles,
      setTimeoutFn: (callback, delay) => this.setTimeout(callback, delay),
      clearTimeoutFn: timer => this.clearTimeout(timer as ioBroker.Timeout | undefined),
      onStatus: (vin, event) => this.updateAbrpStatus(vin, event),
      onRequestDebug: message => this.log.debug(message),
    });

    if (!enabled) {
      this.log.debug('ABRP live telemetry is disabled');
      return;
    }
    if (recovery.recovered > 0) {
      this.log.warn(
        `Recovered ${recovery.recovered} ABRP Generic token(s) from legacy double encryption. Re-enter and save each token once to migrate the stored configuration.`,
      );
    }
    if (!apiKey) {
      this.log.warn('ABRP live telemetry is enabled but no Telemetry API key is configured');
    }
    if (vehicleTokens.size === 0) {
      this.log.warn('ABRP live telemetry is enabled but no enabled VIN/Generic token mapping is configured');
    } else {
      this.log.info(`ABRP live telemetry enabled for ${vehicleTokens.size} vehicle(s); shared limit is 2 requests per second per API key`);
    }

    // These diagnostics depend only on the locally configured VINs. Create them
    // before BMW vehicle discovery so they remain available during CU-429 quota
    // lockouts and after a user deletes the ABRP object channel manually.
    for (const vin of this.abrp.getConfiguredVins()) {
      await this.createAbrpStates(vin);
    }
  }

  /**
   * Store BMW telematic data and offer the same raw payload to ABRP.
   *
   * @param vin - Vehicle VIN.
   * @param data - Raw BMW telematic data.
   * @param [parseOptions] - Additional json2iob options.
   */
  async processTelematicData(vin: string, data: object, parseOptions: object = {}): Promise<void> {
    await this.json2iob.parse(`${vin}.stream`, data, {
      descriptions: this.description,
      states: this.states,
      autoCast: true,
      useCompletePathForDescriptionsAndStates: true,
      forceIndex: true,
      ...parseOptions,
    });

    try {
      this.abrp?.handleTelemetry(vin, data);
    } catch (error) {
      this.log.warn(`ABRP telemetry processing failed for ${vin}: ${errorMessage(error)}`);
    }
  }

  /** Queue one last-known SoC per configured vehicle after an adapter restart. */
  async seedAbrpFromStoredStates(): Promise<void> {
    if (!this.abrp) {
      return;
    }

    for (const vin of this.abrp.getConfiguredVins()) {
      const data: StoredTelematicMap = {};
      for (const key of [...BMW_SOC_KEYS, ...BMW_AUX_KEYS]) {
        const base = `${vin}.stream.${key}`;
        const [valueState, timestampState] = await Promise.all([this.getStateAsync(`${base}.value`), this.getStateAsync(`${base}.timestamp`)]);
        if (valueState?.val !== null && valueState?.val !== undefined && typeof timestampState?.val === 'string') {
          data[key] = { value: valueState.val, timestamp: timestampState.val };
        }
      }

      try {
        const result = this.abrp.handleTelemetry(vin, data);
        if (result.queued) {
          this.log.info(`Queued last-known SoC for ABRP startup initialization (${vin})`);
        }
      } catch (error) {
        this.log.warn(`ABRP startup initialization failed for ${vin}: ${errorMessage(error)}`);
      }
    }
  }

  /**
   * Create ABRP status and manual-send states for a configured VIN.
   *
   * @param vin - Vehicle VIN.
   */
  async createAbrpStates(vin: string): Promise<void> {
    if (!this.abrp?.hasVehicle(vin)) {
      return;
    }

    await this.extendObject(vin, {
      type: 'device',
      common: { name: vin },
      native: {},
    });

    await this.extendObject(`${vin}.abrp`, {
      type: 'channel',
      common: { name: 'A Better Routeplanner live telemetry' },
      native: {},
    });

    const states = [
      { id: 'lastSuccess', name: 'Last successful ABRP update', type: 'string', role: 'date', read: true, write: false, def: '' },
      { id: 'lastAttempt', name: 'Last ABRP update attempt', type: 'string', role: 'date', read: true, write: false, def: '' },
      { id: 'lastSoc', name: 'Last SoC sent to ABRP', type: 'number', role: 'value.battery', read: true, write: false, def: 0, unit: '%' },
      { id: 'status', name: 'ABRP telemetry status', type: 'string', role: 'text', read: true, write: false, def: 'waiting' },
      { id: 'lastError', name: 'Last ABRP telemetry error', type: 'string', role: 'text', read: true, write: false, def: '' },
      { id: 'sendNow', name: 'Send cached SoC to ABRP now', type: 'boolean', role: 'button', read: false, write: true, def: false },
    ];

    for (const state of states) {
      const common = {
        name: state.name,
        type: state.type,
        role: state.role,
        read: state.read,
        write: state.write,
        def: state.def,
      } as ioBroker.StateCommon;
      if (state.unit) {
        common.unit = state.unit;
      }
      await this.extendObject(`${vin}.abrp.${state.id}`, { type: 'state', common, native: {} });
    }
    await this.setStateAsync(`${vin}.abrp.status`, 'waiting', true);
  }

  /**
   * Reflect sanitized ABRP delivery status in ioBroker states.
   *
   * @param vin - Vehicle VIN.
   * @param event - Delivery event.
   */
  async updateAbrpStatus(vin: string, event: AbrpStatusEvent): Promise<void> {
    if (!this.abrp?.hasVehicle(vin)) {
      return;
    }
    const base = `${normalizeVin(vin)}.abrp`;
    if (event.type === 'attempt') {
      this.log.debug(`Sending ABRP telemetry for ${vin}${event.telemetry ? `: SoC ${event.telemetry.soc}%` : ''}`);
      await this.setStateAsync(`${base}.lastAttempt`, new Date().toISOString(), true);
      await this.setStateAsync(`${base}.status`, 'waiting', true);
    } else if (event.type === 'success') {
      await this.setStateAsync(`${base}.lastSuccess`, new Date().toISOString(), true);
      if (event.telemetry) {
        await this.setStateAsync(`${base}.lastSoc`, event.telemetry.soc, true);
      }
      await this.setStateAsync(`${base}.lastError`, '', true);
      await this.setStateAsync(`${base}.status`, 'ok', true);
      const successMessage = `ABRP accepted telemetry for ${vin}${event.telemetry ? `: SoC ${event.telemetry.soc}%` : ''}`;
      if (this.abrpConnectedVins.has(normalizeVin(vin))) {
        this.log.debug(successMessage);
      } else {
        this.abrpConnectedVins.add(normalizeVin(vin));
        this.log.info(successMessage);
      }
    } else if (event.type === 'error') {
      const message = event.message || 'ABRP telemetry error';
      this.log.warn(`ABRP telemetry failed for ${vin}: ${message}`);
      await this.setStateAsync(`${base}.lastError`, message, true);
      await this.setStateAsync(`${base}.status`, 'error', true);
    } else if (event.type === 'waiting') {
      if (event.message) {
        this.log.warn(`ABRP telemetry waiting for ${vin}: ${event.message}`);
        await this.setStateAsync(`${base}.lastError`, event.message, true);
      }
      await this.setStateAsync(`${base}.status`, 'waiting', true);
    }
  }

  /**
   * Run the BMW CarData device-code authorization flow.
   *
   * @returns True once tokens were received and stored.
   */
  login(): Promise<boolean> {
    return auth.login(this);
  }

  /**
   * Discover vehicles from the CarData mappings endpoint.
   *
   * @param firstStart - True on the first discovery pass after adapter start.
   */
  getVehiclesv2(firstStart: boolean): Promise<void> {
    return vehicles.getVehiclesv2(this, firstStart);
  }

  /**
   * Create complete vehicle structure including basic states and remote buttons
   *
   * @param vin - The vehicle VIN
   */
  createVehicleStates(vin: string): Promise<void> {
    return vehicles.createVehicleStates(this, vin);
  }

  /**
   * Drop expired API call timestamps and return the current quota usage.
   *
   * @returns Current quota usage.
   */
  updateQuotaStates(): { used: number; remaining: number } {
    return cardataApi.updateQuotaStates(this);
  }

  /**
   * Record a successful or HTTP-error API call against the daily quota.
   *
   * @returns True if the call was recorded, false if the quota is already exhausted.
   */
  checkQuota(): boolean {
    return cardataApi.checkQuota(this);
  }

  /**
   * Make a CarData API request with automatic quota tracking and warning
   *
   * @param requestConfig - Axios request configuration
   * @param [operationName] - Name of the operation for logging
   * @returns The axios response for the CarData call.
   */
  makeCarDataApiRequest<T = unknown>(requestConfig: AxiosRequestConfig, operationName = 'API request'): Promise<AxiosResponse<T>> {
    return cardataApi.makeCarDataApiRequest<T>(this, requestConfig, operationName);
  }

  /**
   * Initialize descriptions and states from telematic.json
   */
  initializeTelematicData(): void {
    telematicCatalogue.initializeTelematicData(this);
  }

  /**
   * Pauses execution for a specified duration.
   *
   * @param ms - The duration to pause in milliseconds.
   */
  sleep(ms: number): Promise<void> {
    return new Promise<void>(resolve => this.setTimeout(() => resolve(undefined), ms));
  }

  /**
   * Function to clean up old states from previous adapter versions
   *
   * @param vin - The vehicle VIN
   */
  cleanObjects(vin: string): Promise<void> {
    return vehicles.cleanObjects(this, vin);
  }

  /**
   * Refresh the BMW CarData tokens; starts a new login on auth errors.
   */
  refreshToken(): Promise<boolean | undefined> {
    return auth.refreshToken(this);
  }

  /**
   * Connect to the BMW CarData MQTT stream and subscribe to vehicle topics.
   *
   * @returns False when MQTT credentials are missing, otherwise true after starting the client.
   */
  // eslint-disable-next-line @typescript-eslint/require-await -- kept async: callers await the former Promise-returning API
  async connectMQTT(): Promise<boolean> {
    if (!this.session.id_token) {
      this.log.warn(`No MQTT credentials available (missing ID token)`);
      return false;
    }

    // BMW's streaming broker authenticates with the id_token as password and expects the
    // account's gcid as the MQTT username. The topic ACL only permits '{gcid}/#', so
    // subscribing under anything else is refused with "Unspecified error" (SUBACK failure)
    // even though the connection succeeds. The gcid is returned in the token response.
    const mqttUsername = this.session.gcid;
    if (!mqttUsername) {
      this.log.error(`No gcid in the session - MQTT streaming cannot authenticate. Re-authorize the adapter to obtain the gcid from the token.`);
      return false;
    }

    //export interface IClientOptions extends ISecureClientOptions {
    const brokerUrl = 'mqtts://customer.streaming-cardata.bmwgroup.com:9000';
    const options = {
      username: mqttUsername,
      password: this.session.id_token,
      keepalive: 30,
      clean: true,
      rejectUnauthorized: true,
      reconnectPeriod: 30000, // Built-in reconnection every 30 seconds
      connectTimeout: 30000,
    };

    this.log.debug(`Connecting to BMW MQTT: ${brokerUrl}`);
    this.log.debug(`MQTT Username (gcid): ${mqttUsername}`);
    const client = (this.mqtt = mqtt.connect(brokerUrl, options));
    // Invalidate pending SUBACK callbacks whenever this connection is no longer usable.
    let subscriptionGeneration = 0;
    const resetSubscriptionStatus = (): void => {
      subscriptionGeneration++;
      if (this.mqtt === client) {
        void this.setState('info.mqttConnected', false, true);
      }
    };
    resetSubscriptionStatus();

    this.mqtt.on('connect', () => {
      resetSubscriptionStatus();
      const generation = subscriptionGeneration;
      this.log.info(`BMW MQTT stream connected`);

      // Subscribe to all vehicle topics for this account. The topic prefix is the gcid,
      // matching the username; '{gcid}/+' delivers every VIN mapped to the account.
      const topic = `${mqttUsername}/+`;
      // MQTT.js may otherwise return an empty grant list for a cached subscription
      // on reconnect. Request a fresh SUBACK without changing automatic reconnect options.
      const subscriptions: mqtt.ISubscriptionMap = { [topic]: { qos: 0 } };
      // This MQTT.js flag is also used by its built-in resubscribe implementation.
      client.subscribe(Object.assign(subscriptions, { resubscribe: true }), (err, granted) => {
        if (this.mqtt !== client || generation !== subscriptionGeneration || !client.connected || client.disconnecting) {
          return;
        }
        const confirmed = granted?.length === 1 && granted[0].topic === topic && [0, 1, 2].includes(granted[0].qos);
        void this.setState('info.mqttConnected', !err && confirmed, true);
        if (err) {
          this.log.error(`MQTT subscription failed: ${err.message}`);
        } else if (!confirmed) {
          this.log.warn('MQTT subscription was not confirmed; streaming status remains disconnected');
        } else {
          this.log.debug(`Subscribed to MQTT topic: ${topic}`);
        }
      });
    });

    this.mqtt.on('message', (topic, message) => {
      void this.handleMQTTMessage(topic, message);
    });

    this.mqtt.on('error', async error => {
      resetSubscriptionStatus();

      // Check if it's a connection timeout (server not reachable)
      if (error.message && error.message.includes('connack timeout')) {
        this.log.warn(`BMW MQTT server not reachable (Connack timeout) - will retry automatically`);
        return;
      }

      // Check if it's an authentication error indicating expired token
      if (
        error.message &&
        (error.message.includes('Bad username or password') || error.message.includes('Connection refused') || error.message.includes('Not authorized'))
      ) {
        this.log.warn(`MQTT authentication failed - refreshing token for next auto-reconnect`);
        try {
          await this.refreshToken();
          this.log.debug(`Token refreshed - MQTT client will auto-reconnect with new credentials`);
        } catch (refreshError) {
          this.log.error(`Token refresh failed: ${String(refreshError)}`);
          this.log.warn(`MQTT will retry connection with current token via built-in reconnection`);
        }
      } else {
        this.log.error(`MQTT error: ${error}`);
        this.log.debug(`Non-authentication MQTT error - letting built-in client handle reconnection`);
      }
    });

    this.mqtt.on('close', () => {
      this.log.info('MQTT connection closed');
      resetSubscriptionStatus();
    });

    this.mqtt.on('offline', resetSubscriptionStatus);
    this.mqtt.on('end', resetSubscriptionStatus);

    this.mqtt.on('reconnect', () => {
      resetSubscriptionStatus();
      this.log.info('MQTT reconnecting...');
    });

    return true;
  }

  /**
   * Handle an incoming BMW MQTT payload and forward telematic data for the VIN.
   *
   * @param topic - MQTT topic, expected as `{gcid}/{vin}`.
   * @param message - Raw MQTT payload.
   */
  async handleMQTTMessage(topic: string, message: Buffer): Promise<void> {
    try {
      const data = JSON.parse(message.toString()) as StreamMessage;
      this.log.debug(`MQTT message on ${topic}: ${JSON.stringify(data)}`);
      const topicParts = topic.split('/');

      if (topicParts.length >= 2) {
        /*
   34ddc38-93220-423330-93101-fcd292373/WBY11HH: {"vin":"WBY11HH","entityId":"34ddc38-93220-423330-93101-fcd292373","topic":"WBY11HH","timestamp":"2025-10-01T10:12:40.809Z","data":{"vehicle.powertrain.electric.battery.charging.preferenceSmartCharging":{"timestamp":"2025-10-01T10:12:39Z","value":"PRICE_OPTIMIZED"}}}
   */
        const vin = topicParts[1];

        if (data.vin && data.data) {
          this.log.debug(`MQTT: ${vin} - ${Object.keys(data.data).length} data points`);

          // Ensure VIN is in our array and create structure if new
          if (!this.vinArray.includes(vin)) {
            this.vinArray.push(vin);
            // Create complete vehicle structure for newly discovered vehicle
            await this.createVehicleStates(vin);
          }

          // Process data in stream/ and forward a fresh configured SoC to ABRP.
          await this.processTelematicData(vin, data.data, {
            channelName: 'MQTT Stream Data',
          });

          await this.setState(`${vin}.lastStreamUpdate`, new Date().toISOString(), true);

          // Check for position updates and trigger reverse geocoding
          this.checkPositionFromData(vin, data.data);
        }
      }
    } catch (error) {
      this.log.warn(`Failed to parse MQTT message: ${errorMessage(error)}`);
    }
  }

  /**
   * Check for position data and trigger reverse geocoding if available
   *
   * @param vin - The vehicle VIN
   * @param data - The data object containing telematic data
   */
  checkPositionFromData(vin: string, data: TelematicDataMap): void {
    if (!this.config.reverseGeocode) {
      return;
    }

    const latKey = 'vehicle.cabin.infotainment.navigation.currentLocation.latitude';
    const lonKey = 'vehicle.cabin.infotainment.navigation.currentLocation.longitude';

    const latData = data[latKey];
    const lonData = data[lonKey];

    if (latData?.value != null && lonData?.value != null) {
      const latitude = parseFloat(latData.value as string);
      const longitude = parseFloat(lonData.value as string);

      if (!isNaN(latitude) && !isNaN(longitude)) {
        this.checkAndTriggerReverseGeocode(vin, latitude, longitude);
      }
    }
  }

  /**
   * Clean up existing containers that start with "ioBroker"
   */
  cleanupAllContainers(): Promise<boolean> {
    return telematicContainer.cleanupAllContainers(this);
  }

  /**
   * Create a new telematic container. Uses all technical identifiers from
   * telematic.json, or a reduced curated set when config.reducedContainer is enabled
   * (in which case all existing containers are deleted first).
   */
  createTelematicContainer(): Promise<boolean> {
    return telematicContainer.createTelematicContainer(this);
  }

  /**
   * Get telematic container data for a specific vehicle
   *
   * @param vin - The vehicle VIN
   * @param containerId - The container ID to retrieve data from
   */
  getTelematicContainer(vin: string, containerId: string | null): Promise<TelematicContainerResponse | null> {
    return telematicContainer.getTelematicContainer(this, vin, containerId);
  }

  /**
   * Fetch charging history with pagination support
   *
   * @param vin - The vehicle VIN
   * @param fromDate - Start date in ISO format
   * @param toDate - End date in ISO format
   * @param nextToken - Optional pagination token
   */
  async fetchChargingHistory(
    vin: string,
    fromDate: string,
    toDate: string,
    nextToken: string | null = null,
  ): Promise<{ data: unknown[]; totalSessions: number } | null> {
    try {
      const headers = {
        Authorization: `Bearer ${this.session.access_token}`,
        'x-version': 'v1',
        Accept: 'application/json',
      };

      const params: ChargingHistoryParams = nextToken ? { from: fromDate, to: toDate, nextToken } : { from: fromDate, to: toDate };

      this.log.debug(`Fetching charging history for ${vin} from ${fromDate} to ${toDate}${nextToken ? ` (page token: ${nextToken})` : ''}`);

      const response = await this.makeCarDataApiRequest<ChargingHistoryResponse>(
        {
          method: 'get',
          url: `${this.carDataApiBase}/customers/vehicles/${vin}/chargingHistory`,
          headers: headers,
          params: params,
        },
        `fetch charging history for ${vin}${nextToken ? ' (paginated)' : ''}`,
      );

      const chargingData = response.data;
      this.log.info(`Retrieved ${chargingData.data?.length || 0} charging sessions for ${vin}`);

      // If there's a next token, fetch additional pages
      let allData = chargingData.data || [];
      if (chargingData.next_token) {
        this.log.debug(`Found next_token, fetching additional charging history pages...`);
        const nextPageData = await this.fetchChargingHistory(vin, fromDate, toDate, chargingData.next_token);
        if (nextPageData && nextPageData.data) {
          allData = allData.concat(nextPageData.data);
        }
      }

      return {
        data: allData,
        totalSessions: allData.length,
      };
    } catch (caught) {
      const error = asRequestError(caught);
      this.log.error(`Failed to fetch charging history for ${vin}: ${error.message}`);
      if (error.response) {
        this.log.error(`Response status: ${error.response.status}`);
        this.log.error(`Response data: ${JSON.stringify(error.response.data)}`);
      }
      return null;
    }
  }

  /**
   * Setup telematic container by reusing existing one or creating a new one
   */
  setupTelematicContainer(): Promise<boolean> {
    return telematicContainer.setupTelematicContainer(this);
  }

  /**
   * Reverse geocode position using OpenStreetMap Nominatim
   *
   * @param latitude - The latitude value
   * @param longitude - The longitude value
   * @param vin - The vehicle VIN
   */
  async reversePosition(latitude: number, longitude: number, vin: string): Promise<void> {
    this.log.debug(`Reverse geocoding for ${vin}: ${latitude}, ${longitude}`);

    try {
      const response = await axios.get<NominatimReverseResponse | undefined>('https://nominatim.openstreetmap.org/reverse', {
        params: { lat: latitude, lon: longitude, format: 'json', zoom: 18 },
        headers: { 'User-Agent': 'ioBroker/bmw-adapter' },
        timeout: 10000,
      });

      const body = response.data;
      if (!body?.display_name) {
        this.log.debug(`No address found for ${latitude}, ${longitude}`);
        return;
      }

      const address = body.address || {};
      const road = address.road || address.street || '';
      const number = address.house_number || '';
      const postcode = address.postcode || '';
      const city = address.city || address.town || address.village || address.municipality || '';
      const country = address.country || '';

      let fullAddress = road;
      if (number) {
        fullAddress += ` ${number}`;
      }
      if (city) {
        fullAddress += `, ${postcode ? `${postcode} ` : ''}${city}`;
      }
      if (country) {
        fullAddress += `, ${country}`;
      }

      // Store address data using json2iob
      await this.json2iob.parse(
        `${vin}.position.address`,
        {
          displayName: fullAddress,
          road: road,
          house_number: number,
          postcode: postcode,
          city: city,
          country: country,
          latitude: latitude,
          longitude: longitude,
        },
        { channelName: 'Reverse Geocoded Address' },
      );

      this.log.info(`Address updated for ${vin}: ${fullAddress}`);
    } catch (error) {
      this.log.error(`Reverse geocoding failed: ${errorMessage(error)}`);
    }
  }

  /**
   * Check and trigger reverse geocoding with debounce
   * Only triggers if position hasn't changed for 30 seconds
   *
   * @param vin - The vehicle VIN
   * @param latitude - Current latitude
   * @param longitude - Current longitude
   */
  checkAndTriggerReverseGeocode(vin: string, latitude: number, longitude: number): void {
    if (!this.config.reverseGeocode) {
      return;
    }

    const DEBOUNCE_MS = 30000; // 30 seconds
    const lastPos = this.lastPosition[vin];

    // Check if position has changed
    const positionChanged = !lastPos || lastPos.lat !== latitude || lastPos.lon !== longitude;

    if (positionChanged) {
      // Position changed - update tracking and reset timer
      this.lastPosition[vin] = { lat: latitude, lon: longitude };

      // Clear existing timer
      if (this.reverseGeocodeTimers[vin]) {
        clearTimeout(this.reverseGeocodeTimers[vin]);
      }

      // Set new debounce timer
      this.reverseGeocodeTimers[vin] = this.setTimeout(() => {
        this.log.debug(`Position stable for 30s, triggering reverse geocode for ${vin}`);
        void this.reversePosition(latitude, longitude, vin);
      }, DEBOUNCE_MS);

      this.log.debug(`Position changed for ${vin}, debounce timer reset`);
    }
  }

  /**
   * Is called when adapter shuts down - callback has to be called under any circumstances!
   *
   * @param callback - A function to be called when the adapter shuts down.
   */
  onUnload(callback: () => void): void {
    try {
      // Clear all intervals and timeouts
      this.clearInterval(this.updateInterval);
      this.clearInterval(this.refreshTokenInterval);
      if (this.discoveryRetryTimeout) {
        this.clearTimeout(this.discoveryRetryTimeout);
        this.discoveryRetryTimeout = null;
      }

      // Clear reverse geocode timers
      for (const vin of Object.keys(this.reverseGeocodeTimers)) {
        this.clearTimeout(this.reverseGeocodeTimers[vin]);
      }

      if (this.abrp) {
        this.abrp.stop();
        this.abrp = null;
      }

      // Close MQTT connection
      if (this.mqtt) {
        this.mqtt.end();
        this.mqtt = null;
      }

      // Update connection states
      void this.setState('info.connection', false, true);
      void this.setState('info.mqttConnected', false, true);

      callback();
    } catch (e) {
      // passed unchanged, the logger stringifies it
      this.log.error(e as string);
      callback();
    }
  }

  /**
   * Is called if a subscribed state changes
   *
   * @param id - The ID of the state that changed.
   * @param state - The new state value or null if the state was deleted.
   */
  async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
    if (state && !state.ack) {
      if (id.endsWith('.abrp.sendNow')) {
        const idParts = id.split('.');
        const vin = idParts[idParts.length - 3];
        const result = this.abrp?.sendNow(vin) ?? { queued: false, reason: 'not-configured' };
        if (!result.queued) {
          this.log.warn(`ABRP sendNow for ${vin} was not queued: ${result.reason}`);
        }
        await this.setStateAsync(id, false, true);
        return;
      }

      // Handle remote button presses generically
      if (id.includes('.remote.')) {
        const idParts = id.split('.');
        const vin = idParts[idParts.length - 3]; // Extract VIN from the ID (VIN.remote.buttonName)
        const buttonName = idParts[idParts.length - 1]; // Extract button name

        this.log.info(`Remote button ${buttonName} pressed for vehicle ${vin}`);

        try {
          await this.handleRemoteApiCall(vin, buttonName);
        } catch (error) {
          this.log.error(`Failed to handle remote API call ${buttonName} for ${vin}: ${errorMessage(error)}`);
        }

        // Reset the button state
        void this.setState(id, false, true);
        return;
      }

      // For other states: BMW CarData API is read-only, no remote controls available
      this.log.warn(`Remote controls not available in BMW CarData (read-only API)`);
      this.log.info(`BMW CarData only provides vehicle data, no command functionality`);

      // Reset the state to acknowledge it
      void this.setState(id, state.val, true);
    }
  }

  /**
   * Handle remote API calls generically based on button name
   *
   * @param vin - Vehicle VIN
   * @param buttonName - Name of the button pressed
   */
  async handleRemoteApiCall(vin: string, buttonName: string): Promise<void> {
    const headers = {
      Authorization: `Bearer ${this.session.access_token}`,
      'x-version': 'v1',
      Accept: '*/*',
    };

    switch (buttonName) {
      case 'fetchViaAPI': {
        // Handle telematic data fetching
        if (!this.containerId) {
          this.log.warn('No container ID available, setting up telematic container first...');
          const setupSuccess = await this.setupTelematicContainer();
          if (!setupSuccess) {
            throw new Error('Failed to setup telematic container');
          }
        }

        const telematicData = await this.getTelematicContainer(vin, this.containerId);
        if (telematicData && telematicData.telematicData) {
          // Store telematic data and forward a fresh configured SoC to ABRP.
          await this.processTelematicData(vin, telematicData.telematicData);

          // Update lastAPIUpdate timestamp
          await this.setState(`${vin}.lastStreamViaAPIUpdate`, new Date().toISOString(), true);

          this.log.info(`Successfully fetched ${Object.keys(telematicData.telematicData).length} telematic data points for ${vin}`);
        } else {
          this.log.warn(`No telematic data retrieved for vehicle ${vin}`);
        }
        break;
      }

      case 'basicData': {
        // Handle basicData endpoint
        const basicResponse = await this.makeCarDataApiRequest<BasicDataResponse | undefined>(
          {
            method: 'get',
            url: `${this.carDataApiBase}/customers/vehicles/${vin}/basicData`,
            headers: headers,
          },
          `fetch basicData for ${vin}`,
        );

        await this.json2iob.parse(`${vin}.api.basicData`, basicResponse.data, {
          channelName: 'Basic Information',
          descriptions: this.description,
          forceIndex: true,
        });

        // Update vehicle name if we got basic data
        if (basicResponse.data) {
          const vehicleName = `${basicResponse.data.modelName || basicResponse.data.series || vin}`.trim();
          await this.extendObject(vin, {
            type: 'device',
            common: {
              name: vehicleName,
            },
            native: {
              brand: basicResponse.data.brand,
              model: basicResponse.data.modelName,
              series: basicResponse.data.series,
              vin: vin,
            },
          });
          this.log.info(`Updated vehicle name: ${vehicleName} (${vin})`);
        }

        this.log.info(`Successfully fetched basic data for ${vin}`);
        break;
      }

      case 'chargingHistory': {
        // Handle charging history endpoint with pagination
        const now = new Date();
        const fromDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000); // 30 days ago

        const chargingData = await this.fetchChargingHistory(vin, fromDate.toISOString(), now.toISOString());
        if (chargingData) {
          const responseData = {
            data: chargingData.data,
            totalSessions: chargingData.totalSessions,
            dateRange: {
              from: fromDate.toISOString(),
              to: now.toISOString(),
            },
          };

          await this.json2iob.parse(`${vin}.api.chargingHistory`, responseData, {
            channelName: 'Charging History',
            descriptions: this.description,
            forceIndex: true,
          });

          this.log.info(`Successfully fetched charging history for ${vin}: ${chargingData.totalSessions} sessions`);
        } else {
          throw new Error(`Failed to fetch charging history`);
        }
        break;
      }

      case 'image': {
        // Handle vehicle image endpoint
        //special request to receive raw image data
        const imageResponse = await this.requestClient<Buffer | undefined>({
          method: 'get',
          url: `${this.carDataApiBase}/customers/vehicles/${vin}/image`,
          headers: headers,
          responseType: 'arraybuffer', // Important to get raw binary data
        });
        this.apiCalls.push(Date.now());
        void this.setState('info.apiCallsHistory', JSON.stringify(this.apiCalls), true);

        if (imageResponse.data) {
          await this.extendObject(`${vin}.api.image`, {
            type: 'state',
            common: {
              name: 'Vehicle Image',
              type: 'string',
              role: 'image',
              read: true,
              write: false,
              desc: 'Base64 encoded vehicle image',
            },
            native: {},
          });
          //convert raw png string to base64
          const base64Image = `data:image/png;base64,${Buffer.from(imageResponse.data).toString('base64')}`;
          await this.setState(`${vin}.api.image`, base64Image, true);
        }

        this.log.info(`Successfully fetched vehicle image for ${vin}`);
        break;
      }

      case 'locationBasedChargingSettings': {
        // Handle location-based charging settings endpoint
        const locationResponse = await this.makeCarDataApiRequest(
          {
            method: 'get',
            url: `${this.carDataApiBase}/customers/vehicles/${vin}/locationBasedChargingSettings`,
            headers: headers,
          },
          `fetch locationBasedChargingSettings for ${vin}`,
        );

        await this.json2iob.parse(`${vin}.api.locationBasedChargingSettings`, locationResponse.data, {
          channelName: 'Location Based Charging Settings',
          descriptions: this.description,
          forceIndex: true,
        });

        this.log.info(`Successfully fetched location-based charging settings for ${vin}`);
        break;
      }

      case 'smartMaintenanceTyreDiagnosis': {
        // Handle smart maintenance tyre diagnosis endpoint
        const tyreResponse = await this.makeCarDataApiRequest(
          {
            method: 'get',
            url: `${this.carDataApiBase}/customers/vehicles/${vin}/smartMaintenanceTyreDiagnosis`,
            headers: headers,
          },
          `fetch smartMaintenanceTyreDiagnosis for ${vin}`,
        );

        await this.json2iob.parse(`${vin}.api.smartMaintenanceTyreDiagnosis`, tyreResponse.data, {
          channelName: 'Smart Maintenance Tyre Diagnosis',
          descriptions: this.description,
          forceIndex: true,
        });

        this.log.info(`Successfully fetched smart maintenance tyre diagnosis for ${vin}`);
        break;
      }

      default:
        this.log.warn(`Unknown remote button: ${buttonName}`);
        break;
    }

    await this.delObjectAsync(`${vin}.lastUpdate`);
  }
}

if (require.main !== module) {
  // Export the constructor in compact mode
  module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new Bmw(options);
} else {
  // otherwise start the instance directly
  (() => new Bmw())();
}
