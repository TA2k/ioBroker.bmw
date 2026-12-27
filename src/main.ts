// The adapter-core module gives you access to the core ioBroker functions you need to create an adapter
import * as utils from '@iobroker/adapter-core';
import { createRequire } from 'node:module';
import axios, { type AxiosInstance, type AxiosRequestConfig, type AxiosResponse } from 'axios';

import Json2iob from 'json2iob';
import type * as mqtt from 'mqtt';
import type { AbrpStatusEvent, AbrpTelemetryService } from './lib/abrp';
import type { SpritmonitorService, SpritmonitorStatusEvent } from './lib/spritmonitor';
import type {
  BmwSession,
  DescriptionMap,
  LastPositionMap,
  ReverseGeocodeTimerMap,
  StatesMap,
  TelematicDataMap,
  TelematicFetchError,
  TelematicContainerResponse,
} from './lib/types';
import { errorMessage } from './lib/errors';
import type { BmwAdapterHost } from './lib/adapterHost';
import * as auth from './lib/auth';
import * as cardataApi from './lib/cardataApi';
import { API_QUOTA_LIMIT } from './lib/cardataApi';
import * as geocode from './lib/geocode';
import * as mqttStream from './lib/mqttStream';
import * as remoteApi from './lib/remoteApi';
import * as telematicCatalogue from './lib/telematicCatalogue';
import * as telematicContainer from './lib/telematicContainer';
import * as vehicles from './lib/vehicles';
import * as parentObjects from './lib/parentObjects';

// Lazy loader for the optional ABRP/Spritmonitor modules. createRequire() resolves the extensionless
// specifier both for the compiled build/lib/*.js and for the .ts sources run by the ts-node unit tests.
const loadOptionalModule = createRequire(__filename);

// Delay before performing a single early vehicle discovery retry when startup discovery fails.
const DISCOVERY_RETRY_DELAY_MS = 60 * 1000;

// Timeout for BMW HTTP requests (CarData REST, OAuth and vehicle image).
const REQUEST_TIMEOUT_MS = 30 * 1000;

// Writable control states handled by onStateChange (remote buttons, ABRP sendNow, Spritmonitor checkNow).
const CONTROL_STATE_PATTERNS = ['*.remote.*', '*.abrp.sendNow', '*.spritmonitor.checkNow'];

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
  telematicUpdateInProgress = false;
  vinArray: string[] = [];
  session: BmwSession = {};
  json2iob: Json2iob;

  // MQTT client
  mqtt: mqtt.MqttClient | null = null;

  // Optional ABRP live telemetry service
  abrp: AbrpTelemetryService | null = null;
  abrpConnectedVins = new Set<string>();

  // Optional Spritmonitor.de charging log
  spritmonitor: SpritmonitorService | null = null;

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
      // Abort requests that hang (e.g. stalled connections) instead of blocking polls indefinitely.
      timeout: REQUEST_TIMEOUT_MS,
    });
  }

  /**
   * Is called when databases are connected and adapter received configuration.
   */
  async onReady(): Promise<void> {
    // Create missing parent folders/channels/devices for every object created from now on, and repair
    // the objects stored by earlier adapter versions once (Admin health check "missingParents").
    parentObjects.installParentObjectHooks(this);
    await parentObjects.repairMissingParentObjects(this);

    this.discoverySucceeded = false;
    this.discoveryInProgress = false;
    if (this.discoveryRetryTimeout) {
      this.clearTimeout(this.discoveryRetryTimeout);
      this.discoveryRetryTimeout = null;
    }

    void this.setState('info.connection', false, true);
    void this.setState('info.mqttConnected', false, true);

    await this.initializeAbrp();
    try {
      await this.initializeSpritmonitor();
    } catch (error) {
      this.log.warn(`Spritmonitor charging log could not start: ${errorMessage(error)}`);
    }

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

    // Only the writable control states handled by onStateChange are subscribed; telemetry
    // states are written with ack=true and ignored by onStateChange anyway.
    for (const pattern of CONTROL_STATE_PATTERNS) {
      this.subscribeStates(pattern);
    }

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
    // Skip this tick if the previous periodic update is still running (e.g. slow HTTP responses),
    // so polls cannot pile up and duplicate API calls.
    if (this.telematicUpdateInProgress) {
      this.log.debug('Previous periodic telematic data update is still running; skipping this tick');
      return;
    }
    this.telematicUpdateInProgress = true;
    try {
      await this.runPeriodicTelematicUpdateCycle();
    } finally {
      this.telematicUpdateInProgress = false;
    }
  }

  /**
   * Execute the actual periodic telematic update cycle (guarded by `runPeriodicTelematicUpdate`).
   */
  private async runPeriodicTelematicUpdateCycle(): Promise<void> {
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

  /**
   * Initialize the optional ABRP telemetry service without affecting BMW startup.
   * The ABRP modules are only loaded when ABRP is enabled in the configuration.
   */
  async initializeAbrp(): Promise<void> {
    if (this.config.abrpEnabled !== true) {
      this.abrp = null;
      this.log.debug('ABRP live telemetry is disabled');
      return;
    }
    const abrpStates = loadOptionalModule('./lib/abrpStates');
    await abrpStates.initializeAbrp(this);
  }

  /**
   * Store BMW telematic data and offer the same raw payload to ABRP.
   *
   * @param vin - Vehicle VIN.
   * @param data - Raw BMW telematic data.
   * @param [parseOptions] - Additional json2iob options.
   */
  async processTelematicData(vin: string, data: object, parseOptions: object = {}): Promise<void> {
    // Cheap no-op once hooked; makes sure the parent-object hooks are active before json2iob creates objects.
    parentObjects.installParentObjectHooks(this);
    await this.json2iob.parse(`${vin}.stream`, data, {
      descriptions: this.description,
      states: this.states,
      autoCast: true,
      useCompletePathForDescriptionsAndStates: true,
      forceIndex: true,
      ...parseOptions,
      // Write-on-change: unchanged telemetry values are not rewritten to the states DB.
      setStateChanged: true,
    });

    try {
      this.abrp?.handleTelemetry(vin, data);
    } catch (error) {
      this.log.warn(`ABRP telemetry processing failed for ${vin}: ${errorMessage(error)}`);
    }

    try {
      this.spritmonitor?.handleTelemetry(vin, data);
    } catch (error) {
      this.log.warn(`Spritmonitor processing failed for ${vin}: ${errorMessage(error)}`);
    }
  }

  /**
   * Initialize the optional Spritmonitor charging log without affecting BMW startup.
   * The Spritmonitor modules are only loaded when Spritmonitor is enabled in the configuration.
   */
  async initializeSpritmonitor(): Promise<void> {
    if (this.config.spritmonitorEnabled !== true) {
      this.spritmonitor = null;
      // Same reset as initializeSpritmonitor() performs while disabled: no vehicle is sending,
      // so every stored sent log is cleared and switching Spritmonitor on again starts from then
      // instead of back-filling the charges of the break.
      const stored = await this.getStatesAsync('*.spritmonitor.sentLog');
      for (const [id, state] of Object.entries(stored ?? {})) {
        if (state?.val) {
          const parts = id.split('.');
          const vin = parts[parts.length - 3];
          await this.setStateAsync(id, '', true);
          this.log.debug(`Spritmonitor: ${vin} no longer sends; its sent log was reset`);
        }
      }
      this.log.debug('Spritmonitor charging log is disabled');
      return;
    }
    const spritmonitorStates = loadOptionalModule('./lib/spritmonitorStates');
    await spritmonitorStates.initializeSpritmonitor(this);
  }

  /**
   * Create Spritmonitor status and check-now states for a configured VIN.
   *
   * @param vin - Vehicle VIN.
   */
  async createSpritmonitorStates(vin: string): Promise<void> {
    // Without a loaded service no vehicle is configured for Spritmonitor (disabled or not initialized).
    if (!this.spritmonitor?.hasVehicle(vin)) {
      return;
    }
    const spritmonitorStates = loadOptionalModule('./lib/spritmonitorStates');
    await spritmonitorStates.createSpritmonitorStates(this, vin);
  }

  /**
   * Reflect a Spritmonitor event in ioBroker states.
   *
   * @param vin - Vehicle VIN.
   * @param event - Status event.
   */
  async updateSpritmonitorStatus(vin: string, event: SpritmonitorStatusEvent): Promise<void> {
    if (!this.spritmonitor?.hasVehicle(vin)) {
      return;
    }
    const spritmonitorStates = loadOptionalModule('./lib/spritmonitorStates');
    await spritmonitorStates.updateSpritmonitorStatus(this, vin, event);
  }

  /** Queue one last-known SoC per configured vehicle after an adapter restart. */
  async seedAbrpFromStoredStates(): Promise<void> {
    if (!this.abrp) {
      return;
    }
    const abrpStates = loadOptionalModule('./lib/abrpStates');
    await abrpStates.seedAbrpFromStoredStates(this);
  }

  /**
   * Create ABRP status and manual-send states for a configured VIN.
   *
   * @param vin - Vehicle VIN.
   */
  async createAbrpStates(vin: string): Promise<void> {
    // Without a loaded service no vehicle is configured for ABRP (disabled or not initialized).
    if (!this.abrp?.hasVehicle(vin)) {
      return;
    }
    const abrpStates = loadOptionalModule('./lib/abrpStates');
    await abrpStates.createAbrpStates(this, vin);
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
    const abrpStates = loadOptionalModule('./lib/abrpStates');
    await abrpStates.updateAbrpStatus(this, vin, event);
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
  connectMQTT(): Promise<boolean> {
    return mqttStream.connectMQTT(this);
  }

  /**
   * Handle an incoming BMW MQTT payload and forward telematic data for the VIN.
   *
   * @param topic - MQTT topic, expected as `{gcid}/{vin}`.
   * @param message - Raw MQTT payload.
   */
  handleMQTTMessage(topic: string, message: Buffer): Promise<void> {
    return mqttStream.handleMQTTMessage(this, topic, message);
  }

  /**
   * Check for position data and trigger reverse geocoding if available
   *
   * @param vin - The vehicle VIN
   * @param data - The data object containing telematic data
   */
  checkPositionFromData(vin: string, data: TelematicDataMap): void {
    geocode.checkPositionFromData(this, vin, data);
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
  fetchChargingHistory(
    vin: string,
    fromDate: string,
    toDate: string,
    nextToken: string | null = null,
  ): Promise<{ data: unknown[]; totalSessions: number } | null> {
    return remoteApi.fetchChargingHistory(this, vin, fromDate, toDate, nextToken);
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
  reversePosition(latitude: number, longitude: number, vin: string): Promise<void> {
    return geocode.reversePosition(this, latitude, longitude, vin);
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
    geocode.checkAndTriggerReverseGeocode(this, vin, latitude, longitude);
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
      this.telematicUpdateInProgress = false;

      // Clear reverse geocode timers
      for (const vin of Object.keys(this.reverseGeocodeTimers)) {
        this.clearTimeout(this.reverseGeocodeTimers[vin]);
      }

      if (this.abrp) {
        this.abrp.stop();
        this.abrp = null;
      }

      if (this.spritmonitor) {
        this.spritmonitor.stop();
        this.spritmonitor = null;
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

      if (id.endsWith('.spritmonitor.checkNow')) {
        const idParts = id.split('.');
        const vin = idParts[idParts.length - 3];
        if (!this.spritmonitor?.checkNow(vin)) {
          this.log.warn(`Spritmonitor checkNow for ${vin} ignored: the vehicle is not configured for Spritmonitor`);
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
  handleRemoteApiCall(vin: string, buttonName: string): Promise<void> {
    return remoteApi.handleRemoteApiCall(this, vin, buttonName);
  }
}

if (require.main !== module) {
  // Export the constructor in compact mode
  module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new Bmw(options);
} else {
  // otherwise start the instance directly
  (() => new Bmw())();
}
