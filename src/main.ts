// The adapter-core module gives you access to the core ioBroker functions you need to create an adapter
import * as utils from '@iobroker/adapter-core';
import axios, { type AxiosInstance, type AxiosRequestConfig, type AxiosResponse } from 'axios';

import * as crypto from 'node:crypto';
import * as qs from 'qs';
import Json2iob from 'json2iob';
import axiosRetry from 'axios-retry';
import * as fs from 'node:fs';
import * as path from 'node:path';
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
  BmwContainer,
  BmwSession,
  ChargingHistoryParams,
  DescriptionMap,
  LastPositionMap,
  ReverseGeocodeTimerMap,
  StatesMap,
  StoredTelematicMap,
  TelematicCatalogueItem,
  TelematicDataMap,
  TelematicFetchError,
  BasicDataResponse,
  ChargingHistoryResponse,
  ContainerCreateResponse,
  ContainerListResponse,
  DeviceCodeResponse,
  NominatimReverseResponse,
  StreamMessage,
  TelematicContainerResponse,
  VehicleMapping,
} from './lib/types';
import { asRequestError, errorMessage } from './lib/errors';

/** Path of the BMW telematic catalogue; it ships in the package root, next to build/ and src/. */
const TELEMATIC_JSON_PATH = path.join(__dirname, '..', 'telematic.json');

// BMW CarData API quota limit (calls per 24 hours)
const API_QUOTA_LIMIT = 50;
// BMW does not expose the exact rolling reset time after CU-429. Avoid hammering
// the REST API for one hour; MQTT and OAuth token refresh remain unaffected.
const BMW_QUOTA_COOLDOWN_MS = 60 * 60 * 1000;
// Delay before performing a single early vehicle discovery retry when startup discovery fails.
const DISCOVERY_RETRY_DELAY_MS = 60 * 1000;

// Version marker embedded in every container's purpose. The container list endpoint
// returns name and purpose but NOT technicalDescriptors, so the descriptor set of an
// existing container cannot be read back. We tag the purpose with this version (evcc
// uses the same name+purpose pattern) and bump it whenever the descriptor set changes.
// On startup any stored container whose purpose lacks the current marker is deleted and
// recreated, so existing users migrate to the current key set. Bump this on every change
// to the container descriptors.
const TELEMATIC_CONTAINER_VERSION = 'v5';

// Reduced set of telematic keys used when the "reducedContainer" option is enabled
// or as an automatic fallback when BMW refuses the full catalogue container with
// HTTP 403 (CU-403). Starts from the EV keys the evcc project uses successfully and
// adds elementary status data (doors, windows, locks, tyres, fuel, mileage, ignition,
// location, service) so combustion and general vehicle status are covered too.
// All keys verified against telematic.json.
const REDUCED_TELEMATIC_KEYS = [
  // Charging / high-voltage battery (EV)
  'vehicle.body.chargingPort.status',
  'vehicle.body.chargingPort.dcStatus',
  'vehicle.body.chargingPort.combinedStatus',
  'vehicle.cabin.hvac.preconditioning.status.comfortState',
  'vehicle.cabin.infotainment.displayUnit.distance',
  'vehicle.cabin.infotainment.hmi.distanceUnit',
  'vehicle.drivetrain.batteryManagement.header',
  'vehicle.drivetrain.electricEngine.charging.hvStatus',
  'vehicle.drivetrain.electricEngine.charging.status',
  'vehicle.drivetrain.electricEngine.charging.timeRemaining',
  'vehicle.drivetrain.electricEngine.kombiRemainingElectricRange',
  'vehicle.powertrain.electric.battery.stateOfCharge.displayed',
  'vehicle.powertrain.electric.battery.stateOfCharge.target',
  'vehicle.vehicle.preConditioning.activity',
  // Range / mileage / fuel (EV + combustion)
  'vehicle.drivetrain.lastRemainingRange',
  'vehicle.cabin.infotainment.navigation.remainingRange',
  'vehicle.vehicle.travelledDistance',
  'vehicle.drivetrain.fuelSystem.level',
  'vehicle.drivetrain.fuelSystem.remainingFuel',
  'vehicle.drivetrain.engine.isIgnitionOn',
  // Location
  'vehicle.cabin.infotainment.navigation.currentLocation.latitude',
  'vehicle.cabin.infotainment.navigation.currentLocation.longitude',
  'vehicle.cabin.infotainment.navigation.currentLocation.altitude',
  'vehicle.cabin.infotainment.navigation.currentLocation.heading',
  // Doors
  'vehicle.cabin.door.status',
  'vehicle.cabin.door.row1.driver.isOpen',
  'vehicle.cabin.door.row1.passenger.isOpen',
  'vehicle.cabin.door.row2.driver.isOpen',
  'vehicle.cabin.door.row2.passenger.isOpen',
  // Windows
  'vehicle.cabin.window.row1.driver.status',
  'vehicle.cabin.window.row1.passenger.status',
  'vehicle.cabin.window.row2.driver.status',
  'vehicle.cabin.window.row2.passenger.status',
  // Trunk / hood / lights
  'vehicle.body.trunk.isOpen',
  'vehicle.body.trunk.isLocked',
  'vehicle.body.hood.isOpen',
  'vehicle.body.lights.isRunningOn',
  // Tyre pressure + temperature (all four wheels)
  'vehicle.chassis.axle.row1.wheel.left.tire.pressure',
  'vehicle.chassis.axle.row1.wheel.right.tire.pressure',
  'vehicle.chassis.axle.row2.wheel.left.tire.pressure',
  'vehicle.chassis.axle.row2.wheel.right.tire.pressure',
  'vehicle.chassis.axle.row1.wheel.left.tire.temperature',
  'vehicle.chassis.axle.row1.wheel.right.tire.temperature',
  'vehicle.chassis.axle.row2.wheel.left.tire.temperature',
  'vehicle.chassis.axle.row2.wheel.right.tire.temperature',
  // Service / security
  'vehicle.status.serviceDistance.next',
  'vehicle.status.serviceTime.inspectionDateLegal',
  'vehicle.vehicle.antiTheftAlarmSystem.alarm.armStatus',
  'vehicle.channel.teleservice.status',
  'vehicle.vehicle.antiTheftAlarmSystem.alarm.isOn',
  // General driving / status
  'vehicle.vehicle.deepSleepModeActive',
  'vehicle.drivetrain.totalRemainingRange',
  // Detailed charging / HV battery (mirrors the bmw-cardata-ha HV_BATTERY set)
  'vehicle.drivetrain.electricEngine.charging.acAmpere',
  'vehicle.drivetrain.electricEngine.charging.acVoltage',
  'vehicle.drivetrain.electricEngine.charging.level',
  'vehicle.drivetrain.electricEngine.charging.method',
  'vehicle.drivetrain.electricEngine.charging.phaseNumber',
  'vehicle.drivetrain.electricEngine.charging.profile.mode',
  'vehicle.drivetrain.electricEngine.charging.timeToFullyCharged',
  'vehicle.drivetrain.electricEngine.charging.lastChargingReason',
  'vehicle.drivetrain.electricEngine.charging.lastChargingResult',
  'vehicle.drivetrain.electricEngine.charging.reasonChargingEnd',
  'vehicle.drivetrain.electricEngine.remainingElectricRange',
  'vehicle.drivetrain.batteryManagement.batterySizeMax',
  'vehicle.drivetrain.batteryManagement.maxEnergy',
  'vehicle.powertrain.electric.battery.charging.acLimit.selected',
  'vehicle.powertrain.electric.battery.charging.power',
  'vehicle.powertrain.electric.battery.stateOfHealth.displayed',
  'vehicle.powertrain.electric.battery.preconditioning.automaticMode.statusFeedback',
  'vehicle.powertrain.electric.battery.preconditioning.manualMode.statusFeedback',
  'vehicle.powertrain.tractionBattery.charging.port.anyPosition.flap.isOpen',
  'vehicle.powertrain.tractionBattery.charging.port.anyPosition.isPlugged',
  'vehicle.body.chargingPort.lockedStatus',
  'vehicle.body.chargingPort.plugEventId',
  'vehicle.trip.segment.end.drivetrain.batteryManagement.hvSoc',
  'vehicle.trip.segment.accumulated.drivetrain.electricEngine.recuperationTotal',
  'vehicle.vehicle.avgAuxPower',
  'vehicle.vehicleIdentification.basicVehicleData',
];

class Bmw extends utils.Adapter {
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

  async login(): Promise<boolean> {
    if (!this.config.clientId) {
      this.log.error(`BMW CarData Client ID not configured! Please set up in adapter settings.`);
      return false;
    }

    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

    try {
      // Step 1: Get device code
      this.log.debug(`Starting BMW CarData device authorization flow`);
      this.log.debug(`Auth API Base: ${this.authApiBase}`);
      this.log.debug(`Client ID: ${this.config.clientId}`);
      this.log.debug(`Code Challenge: ${codeChallenge}`);

      // Request the CarData scopes explicitly. Omitting 'scope' does NOT grant the full
      // registered set as the swagger implies - BMW then returns a token without
      // 'cardata:api:read', so every CarData call fails with CU-103 ("The token-scope is
      // not CarData"). These four scopes match the BMW CarData portal registration and
      // the evcc reference implementation. The granted scope is logged after the token
      // exchange for diagnostics.
      const requestData = {
        client_id: this.config.clientId,
        response_type: 'device_code',
        scope: 'authenticate_user openid cardata:streaming:read cardata:api:read',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      };
      this.log.debug(`Device code request data: ${JSON.stringify(requestData)}`);

      const deviceResponse = await this.requestClient<DeviceCodeResponse>({
        method: 'post',
        url: `${this.authApiBase}/device/code`,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        data: requestData,
      })
        .then(res => {
          this.log.debug(`Device code response: ${JSON.stringify(res.data)}`);
          return res;
        })
        .catch((caught: unknown) => {
          const error = asRequestError(caught);
          this.log.error(`Device code request failed: ${error.message}`);
          this.log.debug(`Error stack: ${error.stack}`);
          if (error.response) {
            this.log.error(`Response status: ${error.response.status}`);
            this.log.error(`Response headers: ${JSON.stringify(error.response.headers)}`);
            this.log.error(`Response data: ${JSON.stringify(error.response.data)}`);

            // Special handling for 400 Bad Request - likely client configuration issue
            if (error.response.status === 400) {
              this.log.error(`===================================================`);
              this.log.error(`BMW CLIENT ID CONFIGURATION ERROR (400 Bad Request)`);
              this.log.error(`===================================================`);
              this.log.error(`This error usually means:`);
              this.log.error(`1. CarData API access is not activated for your Client ID`);
              this.log.error(`2. CarData Streaming is not enabled for your Client ID`);
              this.log.error(`3. Your Client ID is invalid or has been revoked`);
              this.log.error('');
              this.log.error(`To fix this issue:`);
              this.log.error(`1. Visit BMW ConnectedDrive portal: https://www.bmw.de/de-de/mybmw/vehicle-overview`);
              this.log.error(`2. Go to CarData section`);
              this.log.error(`3. Check if CarData API and CarData Streaming are both activated. Sometimes it needs 30s to save the selection!`);
              this.log.error(`4. If not activated, enable both services`);
              this.log.error(`5. If already activated, delete and recreate your Client ID`);
              this.log.error(`6. Update the adapter configuration with the new Client ID`);
              this.log.error(`===================================================`);
            }
          }
          if (error.request) {
            this.log.error(
              `Request details: ${JSON.stringify({
                method: error.request.method,
                url: error.request.url,
                headers: error.request._headers,
              })}`,
            );
          }
          return false; // Return false instead of throwing
        });

      if (!deviceResponse || typeof deviceResponse !== 'object') {
        return false; // Exit if device code request failed
      }

      const { user_code, device_code, verification_uri_complete, verification_uri, expires_in, interval } = deviceResponse.data;
      // BMW only returns verification_uri (per Device Code Flow swagger v1.6); verification_uri_complete
      // is optional (RFC 8628) and not sent. Fall back so all cases are covered.
      const verificationUrl = verification_uri_complete || verification_uri;
      this.log.debug(`Device code: ${device_code}, User code: ${user_code}, Expires in: ${expires_in}s, Interval: ${interval}s`);

      // Show user instructions
      this.log.info('='.repeat(80));
      this.log.info(`BMW CARDATA AUTHORIZATION REQUIRED`);
      this.log.info('='.repeat(80));
      this.log.info(`1. Visit: ${verificationUrl}`);
      this.log.info(`2. Or visit: ${verification_uri} and enter code: ${user_code}`);
      this.log.info(`3. Login with your BMW account and authorize`);
      this.log.info(`4. Code expires in ${Math.floor(expires_in / 60)} minutes`);
      this.log.info(`The adapter will automatically continue after authorization`);
      this.log.info('='.repeat(80));

      // Step 2: Poll for tokens
      const startTime = Date.now();
      this.log.debug(`Starting token polling, will timeout in ${expires_in}s`);
      while (Date.now() - startTime < expires_in * 1000) {
        this.log.debug(`Waiting ${interval}s before next token poll...`);
        await this.sleep(interval * 1000);

        try {
          const tokenRequestData = {
            client_id: this.config.clientId,
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            device_code: device_code,
            code_verifier: codeVerifier,
          };
          this.log.debug(`Token request data: ${JSON.stringify(tokenRequestData)}`);

          const tokenResponse = await this.requestClient<BmwSession>({
            method: 'post',
            url: `${this.authApiBase}/token`,
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            data: qs.stringify(tokenRequestData),
          });

          // Success! Store tokens in existing session structure
          this.session = tokenResponse.data;

          // Dump the same token fields evcc extracts (gcid, id_token) plus the standard
          // OAuth fields, so a user can diff this log line against an evcc setup. evcc logs
          // gcid + id_token + expiry in its MQTT debug line; here we log all of them once at
          // token exchange. Tokens are shortened to avoid leaking full credentials.
          /**
           * @param value - Token or field value to shorten for logs.
           * @returns Shortened token, the original non-string value, or 'MISSING'.
           */
          const shorten = (value: string | number | undefined): string =>
            typeof value === 'string' && value.length > 12 ? `${value.slice(0, 8)}...${value.slice(-4)} (len ${value.length})` : String(value || 'MISSING');
          this.log.debug(
            `Token (evcc-comparable): scope=${this.session.scope || 'MISSING'} token_type=${this.session.token_type || 'MISSING'} expires_in=${this.session.expires_in || 'MISSING'} gcid=${this.session.gcid || 'MISSING'} id_token=${shorten(this.session.id_token)} access_token=${shorten(this.session.access_token)} refresh_token=${shorten(this.session.refresh_token)}`,
          );

          // Log the effective granted scope. We request cardata:api:read explicitly; if
          // BMW still does not grant it, the Client ID is not subscribed to the CarData API.
          this.log.debug(`Token scope granted: ${this.session.scope || 'MISSING'} (token_type: ${this.session.token_type})`);
          if (this.session.scope && !this.session.scope.includes('cardata:api:read')) {
            this.log.warn(
              `Token is missing the 'cardata:api:read' scope - CarData API calls (e.g. creating the telematic container) will fail. Subscribe to CarData API in the BMW portal, then delete the Client ID and re-authorize.`,
            );
          }
          // MQTT streaming uses the id_token as its password; it only exists when the
          // 'openid' scope is granted. Warn if it is missing so a broken stream is diagnosable.
          if (!this.session.id_token) {
            this.log.warn(`No id_token in the token response ('openid' scope not granted) - MQTT streaming will not be able to authenticate.`);
          }

          // Create BMW CarData auth objects
          await this.extendObject('cardataauth', {
            type: 'channel',
            common: {
              name: 'BMW CarData OAuth2',
            },
            native: {},
          });
          await this.extendObject('cardataauth.session', {
            type: 'state',
            common: {
              name: 'OAuth2 Session',
              type: 'string',
              role: 'value',
              read: true,
              write: false,
            },
            native: {},
          });

          await this.setState('cardataauth.session', JSON.stringify(this.session), true);
          void this.setState('info.connection', true, true);
          this.log.info(`BMW CarData authorization successful!`);

          // Mark this as an initial login so basicData will be fetched
          this.initialLogin = true;

          return true;
        } catch (caught) {
          const error = asRequestError(caught);
          const errorCode = error.response?.data?.error;
          const status = error.response?.status;
          this.log.debug(`Token polling error (status ${status ?? 'n/a'}): ${errorCode || error.message}`);

          // Terminal OAuth errors (RFC 8628): stop polling.
          if (errorCode === 'expired_token') {
            this.log.error(`Authorization code expired, please restart adapter`);
            return false;
          } else if (errorCode === 'access_denied') {
            // access_denied is also returned when the CarData services are not
            // subscribed to the Client ID, so do not blame the user exclusively.
            this.log.error(
              `Authorization denied by BMW (access_denied). Either you declined/cancelled the consent in the BMW portal, or the CarData services are not subscribed to this Client ID. Fix: in the BMW portal subscribe to CarData API AND CarData Streaming, then delete and recreate the Client ID and re-authorize within 5 minutes.`,
            );
            return false;
          }

          // Still-waiting states: keep polling. BMW returns HTTP 403 while the
          // user has not yet completed authorization (Device Code Flow swagger v1.6),
          // so a 403 without a terminal error code is treated as "still pending".
          if (errorCode === 'authorization_pending' || (status === 403 && !errorCode)) {
            this.log.debug(`Authorization still pending, continuing to poll...`);
            continue;
          } else if (errorCode === 'slow_down') {
            this.log.debug(`Rate limit hit, slowing down polling...`);
            await this.sleep(5000); // Additional delay
            continue;
          }

          // Transient errors (5xx backend hiccups or network errors with no
          // response) should NOT abort the flow - keep polling until the deadline.
          // This prevents the adapter from restarting the whole device flow on a
          // temporary BMW backend error (e.g. HTTP 500 invalid_access_token).
          if (!error.response || (status ?? 0) >= 500) {
            this.log.warn(
              `Transient token polling error (status ${status ?? 'n/a'}): ${JSON.stringify(error.response?.data) || error.message} - continuing to poll`,
            );
            continue;
          }

          // Unknown client error (4xx): log full details and stop.
          this.log.error(`Token request failed: ${errorCode || error.message}`);
          if (error.response) {
            this.log.error(`Token response status: ${status}`);
            this.log.error(`Token response data: ${JSON.stringify(error.response.data)}`);
          }
          return false;
        }
      }

      this.log.error('Authorization timed out');
      return false;
    } catch (caught) {
      const error = asRequestError(caught);
      this.log.error(`Device flow failed: ${error.message}`);
      this.log.error(`Error stack: ${error.stack}`);
      if (error.response) {
        this.log.error(`Response status: ${error.response.status}`);
        this.log.error(`Response headers: ${JSON.stringify(error.response.headers)}`);
        this.log.error(`Response data: ${JSON.stringify(error.response.data)}`);
      }
      if (error.request) {
        this.log.error(
          `Request details: ${JSON.stringify({
            method: error.request.method,
            url: error.request.url,
            headers: error.request._headers,
          })}`,
        );
      }
      return false;
    }
  }

  /**
   * Discover vehicles from the CarData mappings endpoint.
   *
   * @param firstStart - True on the first discovery pass after adapter start.
   */
  async getVehiclesv2(firstStart: boolean): Promise<void> {
    const headers = {
      Authorization: `Bearer ${this.session.access_token}`,
      'x-version': 'v1',
      Accept: 'application/json',
    };

    this.log.debug('Fetching BMW CarData vehicle mappings');
    await this.makeCarDataApiRequest<VehicleMapping[]>(
      {
        method: 'get',
        url: `${this.carDataApiBase}/customers/vehicles/mappings`,
        headers: headers,
      },
      'fetch vehicle mappings',
    )
      .then(async res => {
        this.log.debug(JSON.stringify(res.data));
        const mappings = res.data;

        if (!Array.isArray(mappings)) {
          this.log.warn('Unexpected BMW CarData vehicle mappings response');
          return;
        }

        this.discoverySucceeded = true;

        if (firstStart) {
          this.log.info(`Found ${mappings.length} BMW vehicles`);
        }

        if (mappings.length === 0) {
          this.log.info(`No BMW vehicles found in CarData mappings`);
          return;
        }

        for (const mapping of mappings) {
          if (mapping.vin) {
            const vin = mapping.vin;

            // Check ignore list
            if (this.config.ignorelist) {
              const ignoreListArray = this.config.ignorelist.replace(/\s/g, '').split(',');
              if (ignoreListArray.includes(vin)) {
                this.log.info(`Ignoring ${vin} (in ignore list)`);
                continue;
              }
            }

            if (this.vinArray.includes(vin)) {
              this.log.debug(`Vehicle ${vin} already registered, skipping duplicate discovery`);
              continue;
            }

            this.vinArray.push(vin);
            this.log.info(`Added vehicle: ${vin}`);
            if (firstStart) {
              void this.cleanObjects(vin);
            }

            // Create complete vehicle structure (device, states, channels, and remotes)
            await this.createVehicleStates(vin);

            // Fetch basicData only after real login (not adapter restart)
            if (this.initialLogin) {
              try {
                await this.handleRemoteApiCall(vin, 'basicData');
                this.log.info(`✓ BasicData fetched for ${vin} after initial login`);
              } catch (error) {
                this.log.warn(`Failed to fetch basicData for ${vin} after initial login: ${errorMessage(error)}`);
              }
            }
          }
        }
      })
      .catch((caught: unknown) => {
        const error = asRequestError(caught);
        this.log.error(`BMW CarData vehicle discovery failed: ${error.message}`);
        if (error.response) {
          this.log.error(`Response: ${JSON.stringify(error.response.data)}`);
          if (error.response.status === 403 || error.response.status === 429) {
            this.log.warn(`Rate limit exceeded or access denied`);
          }
        }
      });

    // Reset initialLogin flag after processing all vehicles
    if (this.initialLogin) {
      this.initialLogin = false;
      this.log.info(`Initial login basicData fetching completed`);
    }

    await this.sleep(2000);
  }

  /**
   * Create complete vehicle structure including basic states and remote buttons
   *
   * @param vin - The vehicle VIN
   */
  async createVehicleStates(vin: string): Promise<void> {
    // Create vehicle device
    await this.extendObject(vin, {
      type: 'device',
      common: {
        name: vin, // Will be updated with model name when basic data is fetched
      },
      native: {},
    });

    // Create VIN state
    await this.extendObject(`${vin}.vin`, {
      type: 'state',
      common: {
        name: 'Vehicle Identification Number',
        type: 'string',
        role: 'info.vin',
        read: true,
        write: false,
      },
      native: {},
    });
    await this.setState(`${vin}.vin`, vin, true);

    // Create main folder structure
    await this.extendObject(`${vin}.api`, {
      type: 'channel',
      common: {
        name: 'API Data (Periodic Updates)',
      },
      native: {},
    });

    await this.extendObject(`${vin}.stream`, {
      type: 'channel',
      common: {
        name: 'Stream Data (Real-time MQTT)',
      },
      native: {},
    });

    await this.createAbrpStates(vin);

    // Create lastAPIUpdate state for telematic API updates
    await this.extendObject(`${vin}.lastStreamViaAPIUpdate`, {
      type: 'state',
      common: {
        name: 'Last Stream data update via Telematic API',
        type: 'string',
        role: 'date',
        read: true,
        write: false,
      },
      native: {},
    });

    // Create lastStreamUpdate state for MQTT updates
    await this.extendObject(`${vin}.lastStreamUpdate`, {
      type: 'state',
      common: {
        name: 'Last Stream Update Time',
        type: 'string',
        role: 'date',
        read: true,
        write: false,
      },
      native: {},
    });

    // Create remote control structure with buttons for all API endpoints
    await this.extendObject(`${vin}.remote`, {
      type: 'channel',
      common: {
        name: 'Remote Controls',
      },
      native: {},
    });

    // Define available API endpoints (BMW CarData API v1)
    const apiEndpoints = [
      {
        name: 'fetchViaAPI',
        label: 'Fetch Telematic Data via API into stream',
        desc: 'Trigger fetching telematic container data for this vehicle',
      },
      {
        name: 'basicData',
        label: 'Fetch Basic Data',
        desc: 'Fetch vehicle information, model, brand, series, VIN details',
      },
      {
        name: 'chargingHistory',
        label: 'Fetch Charging History',
        desc: 'Fetch charging sessions and history data',
      },
      {
        name: 'image',
        label: 'Fetch Vehicle Image',
        desc: 'Fetch vehicle image for display purposes',
      },
      {
        name: 'locationBasedChargingSettings',
        label: 'Fetch Location Based Charging Settings',
        desc: 'Fetch location-specific charging preferences and settings',
      },
      {
        name: 'smartMaintenanceTyreDiagnosis',
        label: 'Fetch Smart Maintenance Tyre Diagnosis',
        desc: 'Fetch smart maintenance system tyre condition and diagnosis data',
      },
    ];

    // Create remote buttons for all endpoints
    for (const endpoint of apiEndpoints) {
      await this.extendObject(`${vin}.remote.${endpoint.name}`, {
        type: 'state',
        common: {
          name: endpoint.label,
          type: 'boolean',
          role: 'button',
          read: false,
          write: true,
          desc: endpoint.desc,
        },
        native: {},
      });
    }
    void this.delObjectAsync(`${vin}.lastUpdate`);
  }

  /**
   * Drop expired API call timestamps and return the current quota usage.
   *
   * @returns Current quota usage.
   */
  updateQuotaStates(): { used: number; remaining: number } {
    const now = Date.now();
    if (!this.apiCalls) {
      this.apiCalls = [];
    }

    // Remove calls older than 24h
    const originalLength = this.apiCalls.length;
    this.apiCalls = this.apiCalls.filter(time => now - time < 24 * 60 * 60 * 1000);

    // Save history if calls were removed due to expiration
    if (this.apiCalls.length !== originalLength) {
      void this.setState('info.apiCallsHistory', JSON.stringify(this.apiCalls), true);
    }

    const used = this.apiCalls.length;
    const remaining = API_QUOTA_LIMIT - used;
    // Quota states removed - using only apiCallsHistory for persistence

    return { used, remaining };
  }

  /**
   * Record a successful or HTTP-error API call against the daily quota.
   *
   * @returns True if the call was recorded, false if the quota is already exhausted.
   */
  checkQuota(): boolean {
    const { used, remaining } = this.updateQuotaStates();

    if (remaining > 0) {
      this.apiCalls.push(Date.now());

      // Keep only the last API_QUOTA_LIMIT API calls (or 24h, whichever is more restrictive)
      if (this.apiCalls.length > API_QUOTA_LIMIT) {
        this.apiCalls = this.apiCalls.slice(-API_QUOTA_LIMIT);
      }

      // Save API calls history for persistence
      void this.setState('info.apiCallsHistory', JSON.stringify(this.apiCalls), true);
      return true;
    }

    this.log.warn(`API quota for api data exhausted: ${used}/${API_QUOTA_LIMIT} calls used in last 24h. Stream data still working.`);
    return false;
  }

  /**
   * Make a CarData API request with automatic quota tracking and warning
   *
   * @param requestConfig - Axios request configuration
   * @param [operationName] - Name of the operation for logging
   * @returns The axios response for the CarData call.
   */
  async makeCarDataApiRequest<T = unknown>(requestConfig: AxiosRequestConfig, operationName = 'API request'): Promise<AxiosResponse<T>> {
    const now = Date.now();
    if (this.carDataQuotaBlockedUntil > now) {
      const remainingMinutes = Math.max(1, Math.ceil((this.carDataQuotaBlockedUntil - now) / 60000));
      this.log.debug(`Skipping ${operationName}: BMW reported CU-429; retry allowed in about ${remainingMinutes} minute(s)`);
      const blockedError = Object.assign(new Error('BMW CarData quota exhausted (CU-429)'), {
        code: 'BMW_CU_429_COOLDOWN',
      });
      throw blockedError;
    }

    try {
      // Check quota and warn if exhausted, but continue anyway.
      // Only record the call once an HTTP response (success or error response) arrives
      // so offline/DNS errors (e.g. EAI_AGAIN, ECONNREFUSED) do not burn quota.
      const { remaining } = this.updateQuotaStates();
      const quotaAvailable = remaining > 0;
      if (!quotaAvailable) {
        this.log.warn(`API quota exhausted for ${operationName} - continuing anyway`);
      }

      // Make the API request
      const response = await this.requestClient<T>(requestConfig);
      this.checkQuota();

      if (quotaAvailable) {
        this.log.debug(`✓ ${operationName} completed successfully`);
      } else {
        this.log.debug(`✓ ${operationName} completed successfully (over quota)`);
      }

      return response;
    } catch (caught) {
      const error = asRequestError(caught);
      if (error.response) {
        this.checkQuota();
      }
      const responseData = error.response?.data;
      if (responseData?.exveErrorId === 'CU-429') {
        this.carDataQuotaBlockedUntil = Date.now() + BMW_QUOTA_COOLDOWN_MS;
        await this.setStateAsync('info.carDataQuotaBlockedUntil', new Date(this.carDataQuotaBlockedUntil).toISOString(), true);
        this.log.warn('BMW CarData reported CU-429. Further REST requests are paused for one hour; MQTT streaming continues.');
      }
      this.log.error(`${operationName} failed: ${error.message}`);
      if (error.response) {
        this.log.error(`Response status: ${error.response.status}`);
        this.log.error(`Response data: ${JSON.stringify(error.response.data)}`);
      }
      throw error; // Re-throw to maintain existing error handling
    }
  }

  /**
   * Initialize descriptions and states from telematic.json
   */
  initializeTelematicData(): void {
    try {
      const telematicData = JSON.parse(fs.readFileSync(TELEMATIC_JSON_PATH, 'utf8')) as TelematicCatalogueItem[];

      telematicData.forEach((item: TelematicCatalogueItem) => {
        if (item.technical_identifier && item.cardata_element) {
          this.description[item.technical_identifier] = item.cardata_element;
          if (Array.isArray(item.typical_value_range)) {
            this.states[item.technical_identifier] = item.typical_value_range;
          }
        }
      });

      this.log.info(`Initialized ${Object.keys(this.description).length} descriptions, ${Object.keys(this.states).length} states`);
    } catch (error) {
      this.log.error(`Error initializing telematic data: ${errorMessage(error)}`);
    }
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
  async cleanObjects(vin: string): Promise<void> {
    // Check if this is an upgrade from old version by looking for remotev2 states
    const remoteState = await this.getObjectAsync(`${vin}.remotev2`);
    if (remoteState) {
      this.log.info(`Cleaning old states for ${vin} (upgrading from previous version)`);

      // Delete all old state structures recursively
      await this.delObjectAsync(vin, { recursive: true });

      // Create fresh vehicle device
      await this.extendObject(vin, {
        type: 'device',
        common: { name: vin },
        native: {},
      });
    } else {
      // Standard cleanup for existing CarData installations
      const oldProperties = await this.getObjectAsync(`${vin}.properties`);
      if (oldProperties) {
        this.log.debug(`Clean old states ${vin}`);
        await this.delObjectAsync(`${vin}.statusv1`, { recursive: true });
        await this.delObjectAsync(`${vin}.lastTrip`, { recursive: true });
        await this.delObjectAsync(`${vin}.allTrips`, { recursive: true });
        await this.delObjectAsync(`${vin}.status`, { recursive: true });
        await this.delObjectAsync(`${vin}.properties`, { recursive: true });
        await this.delObjectAsync(`${vin}.capabilities`, { recursive: true });
        await this.delObjectAsync(`${vin}.chargingprofile`, { recursive: true });
        await this.delObjectAsync(`${vin}.serviceExecutionHistory`, { recursive: true });
        await this.delObjectAsync(`${vin}.apiV2`, { recursive: true });
        await this.delObjectAsync(`${vin}.remote`, { recursive: true });
      }
    }

    // Clean up old global states
    await this.delObjectAsync(`_DatenNeuLaden`);
    await this.delObjectAsync(`_LetzterDatenabrufOK`);
    await this.delObjectAsync(`_LetzerFehler`);

    // Clean up old authentication objects (v3.x used different auth structure)
    const oldAuthObjects = await this.getObjectAsync(`auth`);
    if (oldAuthObjects) {
      this.log.info(`Cleaning up complete old auth folder from previous version`);
      await this.delObjectAsync(`auth`, { recursive: true });
    }
  }

  async refreshToken(): Promise<boolean | undefined> {
    if (!this.session.refresh_token) {
      this.log.error('No refresh token available, starting new device flow');
      return await this.login();
    }

    this.log.debug(`Refreshing BMW CarData tokens`);
    this.log.debug(`Refresh token URL: ${this.authApiBase}/token`);
    this.log.debug(`Client ID: ${this.config.clientId}`);

    const refreshData = {
      grant_type: 'refresh_token',
      refresh_token: this.session.refresh_token,
      client_id: this.config.clientId,
    };
    this.log.debug(`Refresh request prepared (grant_type=refresh_token; credentials omitted)`);

    await this.requestClient<BmwSession>({
      method: 'post',
      url: `${this.authApiBase}/token`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      data: qs.stringify(refreshData),
    })
      .then(res => {
        // Store refreshed tokens (keep existing session structure). Preserve the gcid if the
        // refresh response omits it - MQTT needs it as the username on auto-reconnect.
        const previousGcid = this.session?.gcid;
        this.session = res.data;
        if (!this.session.gcid && previousGcid) {
          this.session.gcid = previousGcid;
        }
        void this.setState(`cardataauth.session`, JSON.stringify(this.session), true);
        void this.setState(`info.connection`, true, true);
        this.log.debug(`Tokens refreshed successfully - MQTT will auto-reconnect with new credentials`);
        this.mqtt?.options && (this.mqtt.options.password = this.session.id_token);
        return res.data;
      })
      .catch(async (caught: unknown) => {
        const error = asRequestError(caught);
        // Log complete error object first (passed unchanged, the logger stringifies it)
        this.log.error(error as unknown as string);

        // HTTP response errors - check status code
        if (error.response) {
          this.log.error(`Response status: ${JSON.stringify(error.response.data)}`);
          const status = error.response.status;
          if (status >= 400 && status < 500) {
            // 4xx errors indicate authentication problems - reset needed
            this.log.error(`Token refresh failed with HTTP ${status} auth error - starting new device flow`);
            void this.setState(`info.connection`, false, true);
            return await this.login();
          }
        }

        this.log.warn(`Token refresh failed, will retry on next refresh cycle. You can also delete bmw.0.cardataauth.session state to force re-login.`);
        void this.setState(`info.connection`, false, true);
        return;
      });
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
  async cleanupAllContainers(): Promise<boolean> {
    try {
      const headers = {
        Authorization: `Bearer ${this.session.access_token}`,
        'x-version': 'v1',
        Accept: 'application/json',
      };

      this.log.info(`Cleaning up existing ioBroker containers...`);

      // Get all existing containers
      const response = await this.makeCarDataApiRequest<ContainerListResponse>(
        {
          method: 'get',
          url: `${this.carDataApiBase}/customers/containers`,
          headers: headers,
        },
        'list containers',
      );

      const containers: BmwContainer[] = response.data.containers || [];
      // DELETED containers are already gone (they only linger in the list until BMW purges
      // them after 29 days); re-deleting them wastes API calls against the daily quota.
      const ioBrokerContainers = containers.filter((container: BmwContainer) => container.state !== 'DELETED');

      this.log.info(`Found ${containers.length} total containers, ${ioBrokerContainers.length} to delete`);

      // Delete only ioBroker containers
      for (const container of ioBrokerContainers) {
        try {
          await this.makeCarDataApiRequest(
            {
              method: 'delete',
              url: `${this.carDataApiBase}/customers/containers/${container.containerId}`,
              headers: headers,
            },
            `delete container ${container.containerId}`,
          );
          this.log.debug(`Deleted ioBroker container: ${container.containerId} (${container.name})`);
        } catch (error) {
          this.log.warn(`Failed to delete container ${container.containerId}: ${errorMessage(error)}`);
        }
      }

      this.log.info(`Container cleanup completed - deleted ${ioBrokerContainers.length} ioBroker containers`);
      return true;
    } catch (caught) {
      const error = asRequestError(caught);
      this.log.error(`Failed to cleanup containers: ${error.message}`);
      if (error.response) {
        this.log.error(`Response: ${JSON.stringify(error.response.data)}`);
      }
      return false;
    }
  }

  /**
   * Create a new telematic container. Uses all technical identifiers from
   * telematic.json, or a reduced curated set when config.reducedContainer is enabled
   * (in which case all existing containers are deleted first).
   */
  async createTelematicContainer(): Promise<boolean> {
    try {
      const reducedContainer = this.config.reducedContainer === true;

      const headers = {
        Authorization: `Bearer ${this.session.access_token}`,
        'x-version': 'v1',
        Accept: 'application/json',
        'Content-Type': 'application/json',
      };

      // In reduced mode, always start clean: delete all existing containers and
      // create a fresh reduced container. This avoids reusing a previously created
      // full container and frees up the 10-container limit.
      if (reducedContainer) {
        this.log.info(`Reduced container mode enabled - deleting all existing containers before creating a reduced one`);
        await this.cleanupAllContainers();
        await this.delObjectAsync('containerInfo.containerId').catch(() => {});
        this.containerId = null;
      }

      // Check if we already have a stored container ID (skipped in reduced mode)
      const storedContainerId = reducedContainer ? null : await this.getStateAsync('containerInfo.containerId');
      if (storedContainerId && storedContainerId.val) {
        this.containerId = storedContainerId.val as string;
        this.log.info(`Using existing container ID: ${this.containerId}`);

        // Inspect the stored container against the account's container list. This logs
        // details (name, state, purpose/version/type) for diagnostics and replaces only an
        // outdated reduced container or a non-ACTIVE one; full containers are kept untouched.
        // Non-fatal: on any error we just skip the check.
        try {
          const listResponse = await this.makeCarDataApiRequest<ContainerListResponse>(
            {
              method: 'get',
              url: `${this.carDataApiBase}/customers/containers`,
              headers: headers,
            },
            'list containers',
          );
          const existingContainers: BmwContainer[] = listResponse.data?.containers || [];
          const activeCount = existingContainers.filter((container: BmwContainer) => container.state === 'ACTIVE').length;
          this.log.debug(`Account has ${existingContainers.length}/10 containers (${activeCount} ACTIVE)`);
          for (const container of existingContainers) {
            const marker = container.containerId === this.containerId ? ' <- active' : '';
            this.log.debug(`Container ${container.containerId} state=${container.state} name=${container.name} purpose=${container.purpose}${marker}`);
          }

          const activeContainer = existingContainers.find((container: BmwContainer) => container.containerId === this.containerId);
          if (activeContainer) {
            // The list endpoint returns name and purpose but NOT technicalDescriptors, so the
            // key set of an existing container cannot be read back (evcc confirms this). We
            // identify outdated containers by the version marker we wrote into their purpose:
            // any container missing the current marker predates the current descriptor set
            // (e.g. the old full-catalogue container that BMW now rejects on retrieval with
            // CU-400) and is deleted and recreated. Containers that are no longer ACTIVE are
            // replaced too.
            const purpose = activeContainer.purpose || '';
            const isCurrentVersion = purpose.includes(`[${TELEMATIC_CONTAINER_VERSION}]`);
            const isReducedContainer = /reduced container/i.test(purpose);
            this.log.info(
              `Active container ${this.containerId}: state=${activeContainer.state} version=${isCurrentVersion ? TELEMATIC_CONTAINER_VERSION : 'older'} type=${isReducedContainer ? 'reduced' : 'full'} name=${activeContainer.name}`,
            );

            const replaceDead = activeContainer.state !== 'ACTIVE';
            const replaceOutdated = !isCurrentVersion;
            if (replaceDead || replaceOutdated) {
              this.log.warn(
                `Replacing container ${this.containerId}: ${replaceDead ? `state=${activeContainer.state} (not ACTIVE)` : `outdated (missing ${TELEMATIC_CONTAINER_VERSION} marker)`}. Deleting and creating a new one.`,
              );
              try {
                await this.makeCarDataApiRequest(
                  {
                    method: 'delete',
                    url: `${this.carDataApiBase}/customers/containers/${this.containerId}`,
                    headers: headers,
                  },
                  `delete outdated container ${this.containerId}`,
                );
              } catch (deleteError) {
                this.log.warn(`Failed to delete outdated container ${this.containerId}: ${errorMessage(deleteError)}`);
              }
              await this.delObjectAsync('containerInfo.containerId').catch(() => {});
              this.containerId = null;
            }
          } else {
            this.log.warn(`Stored container ID ${this.containerId} not found in the account container list - will recreate`);
            await this.delObjectAsync('containerInfo.containerId').catch(() => {});
            this.containerId = null;
          }
        } catch (inspectError) {
          this.log.debug(`Could not inspect stored container: ${errorMessage(inspectError)}`);
        }
      }

      if (this.containerId) {
        // Test if the existing container is still valid by attempting real telematic data fetching
        try {
          // Container exists, now test with real telematic data fetching if we have vehicles
          if (this.vinArray && this.vinArray.length > 0) {
            this.log.debug(`Testing container ${this.containerId} with real telematic data fetch`);

            // Try to validate container by fetching data for any available vehicle
            let containerValid = false;
            for (const vin of this.vinArray) {
              // Once validated, only additional ABRP vehicles still need a startup value.
              if (containerValid && !this.abrp?.hasVehicle(vin)) {
                continue;
              }
              try {
                const telematicData = await this.getTelematicContainer(vin, this.containerId);
                if (telematicData && telematicData.telematicData) {
                  // Store validation data and forward a fresh configured SoC to ABRP.
                  await this.processTelematicData(vin, telematicData.telematicData);

                  // Update lastAPIUpdate timestamp
                  await this.setState(`${vin}.lastStreamViaAPIUpdate`, new Date().toISOString(), true);

                  this.log.info(`Existing container is valid and working - retrieved ${Object.keys(telematicData.telematicData).length} telematic data points`);
                  containerValid = true;
                }
              } catch (vinError) {
                this.log.debug(`Container validation failed for ${vin}: ${errorMessage(vinError)}`);
                // Continue testing with other vehicles
              }
            }

            if (containerValid) {
              return true;
            }
            // Retrieval failed for every VIN. The container was just confirmed ACTIVE and
            // current in the account list above, so a failed fetch does not by itself mean
            // the container is broken. Only CU-105 means the containerId is genuinely
            // invalid; any other failure (notably the server-side CU-400 "Bad request" BMW
            // returns on the retrieval endpoint) is treated as transient. In that case the
            // ACTIVE container is preserved and periodic polling retries, instead of deleting
            // and recreating it every restart against the daily request and 10-container limits.
            const fetchError = this.telematicFetchError;
            if (fetchError && fetchError.exveErrorId === 'CU-105') {
              this.log.warn(`Container ${this.containerId} rejected with CU-105 (no longer valid), will recreate`);
            } else {
              const code = fetchError && fetchError.exveErrorId ? ` (${fetchError.exveErrorId})` : '';
              this.log.warn(
                `Container ${this.containerId} is ACTIVE but telematic retrieval is currently failing${code}. Keeping the existing container; periodic polling will retry.`,
              );
              return true;
            }
          } else {
            this.log.info(`Existing container exists, reusing it (no vehicles available for telematic test)`);
            return true;
          }
        } catch (validationError) {
          this.log.warn(`Existing container ID ${this.containerId} validation failed: ${errorMessage(validationError)}`);
          this.log.info(`Will create a new container`);
        }
      }

      // List existing containers before creating a new one. BMW allows a maximum of
      // 10 containers per user (CU-124); at the limit, creation fails. Logging the
      // current containers also helps diagnose CU-403 issues. Skipped in reduced mode
      // because all containers were already deleted above.
      if (!reducedContainer) {
        try {
          const listResponse = await this.makeCarDataApiRequest<ContainerListResponse>(
            {
              method: 'get',
              url: `${this.carDataApiBase}/customers/containers`,
              headers: headers,
            },
            'list containers',
          );
          const existingContainers: BmwContainer[] = listResponse.data?.containers || [];
          const activeCount = existingContainers.filter((container: BmwContainer) => container.state === 'ACTIVE').length;
          this.log.info(`Found ${existingContainers.length}/10 existing containers (${activeCount} ACTIVE) before creating a new one`);
          for (const container of existingContainers) {
            this.log.debug(`Existing container: ${container.containerId} state=${container.state} name=${container.name}`);
          }
          // BMW's 10-container limit (CU-124) counts only ACTIVE containers; DELETED/INACTIVE
          // ones linger in the list for 29 days but do not block creation, so only the ACTIVE
          // count gates the cleanup.
          if (activeCount >= 10) {
            this.log.warn(`Container limit (10) reached. Cleaning up existing containers before creating a new one.`);
            await this.cleanupAllContainers();
          }
        } catch (listError) {
          // Non-fatal: continue to creation, which will surface the real error.
          this.log.warn(`Could not list existing containers before creation: ${errorMessage(listError)}`);
        }
      }

      // Read telematic.json file
      const telematicPath = TELEMATIC_JSON_PATH;

      if (!fs.existsSync(telematicPath)) {
        this.log.error(`telematic.json file not found`);
        return false;
      }

      const telematicData = JSON.parse(fs.readFileSync(telematicPath, 'utf8')) as TelematicCatalogueItem[];

      // Container descriptor set. Seven catalogue keys are documented as not retrievable
      // via the telematicData endpoint (they return via dedicated endpoints or the BASIC_DATA
      // endpoint); including them in the container is harmless (they return null) but adds
      // nothing, so they are excluded. All other 287 catalogue keys create and retrieve
      // cleanly and carry both streaming and non-streaming values (e.g. charging.level).
      const NON_RETRIEVABLE_KEYS = [
        'vehicle.look.image',
        'vehicle.powertrain.electric.battery.charging.history.sessionsList',
        'vehicle.powertrain.electric.battery.charging.settingsList',
        'vehicle.chassis.axle.wheel.tire.diagnosis',
        'vehicle.vehicleIdentification.basicVehicleData',
        'vehicle.sim.status',
        'vehicle.vehicleIdentification.connectedDriveContractList',
      ];
      const fullDescriptors = telematicData
        .map(item => item.technical_identifier)
        .filter((identifier): identifier is string => !!identifier && !NON_RETRIEVABLE_KEYS.includes(identifier));
      const streamingDescriptors = telematicData
        .filter(item => !!(item.streaming_capable && item.technical_identifier))
        // the filter above guarantees a technical identifier
        .map(item => item.technical_identifier as string);

      // POST a new container with the given descriptors and return the API response so the
      // caller can persist the containerId.
      /**
       * @param descriptors - Technical identifiers to include in the container.
       * @param label - Purpose label written into the container.
       * @returns The axios response of the container create call.
       */
      const postContainer = (descriptors: string[], label: string): Promise<AxiosResponse<ContainerCreateResponse>> =>
        this.makeCarDataApiRequest<ContainerCreateResponse>(
          {
            method: 'post',
            url: `${this.carDataApiBase}/customers/containers`,
            headers: headers,
            data: {
              name: `ioBroker BMW Telematic Data - ${new Date().toISOString()}`,
              purpose: `${label} [${TELEMATIC_CONTAINER_VERSION}] for BMW telematic data used by ioBroker adapter`,
              technicalDescriptors: descriptors,
            },
          },
          'create telematic container',
        );

      let response: AxiosResponse<ContainerCreateResponse> | undefined;
      if (reducedContainer) {
        this.log.info(`Creating REDUCED container with ${REDUCED_TELEMATIC_KEYS.length} technical identifiers`);
        response = await postContainer(REDUCED_TELEMATIC_KEYS, 'Reduced container');
      } else {
        // Staged fallback: the full retrievable set (287) is the primary; on an account
        // that refuses it with CU-403, fall back to the streaming-only set and then to the
        // curated reduced set.
        const tiers = [
          { descriptors: fullDescriptors, label: 'Full container' },
          { descriptors: streamingDescriptors, label: 'Streaming container (auto-fallback)' },
          { descriptors: REDUCED_TELEMATIC_KEYS, label: 'Reduced container (auto-fallback)' },
        ];
        for (let i = 0; i < tiers.length; i++) {
          const tier = tiers[i];
          this.log.info(`Creating container (tier ${i + 1}/${tiers.length}) with ${tier.descriptors.length} technical identifiers - ${tier.label}`);
          try {
            response = await postContainer(tier.descriptors, tier.label);
            break;
          } catch (caught) {
            const tierError = asRequestError(caught);
            const status = tierError.response?.status;
            const exveErrorId = tierError.response?.data?.exveErrorId;
            // Only a 403 is retried with a smaller set; on the last tier or any other error
            // we rethrow so the outer catch reports it with the usual CU-403/CU-124 hints.
            if (status === 403 && i < tiers.length - 1) {
              this.log.warn(
                `Container creation with ${tier.descriptors.length} keys refused by BMW (${exveErrorId || 'HTTP 403'}). Trying a smaller set (${tiers[i + 1].descriptors.length} keys).`,
              );
              continue;
            }
            throw tierError;
          }
        }
      }

      if (!response) {
        throw new Error('BMW did not return a container creation response');
      }

      this.containerId = response.data.containerId;
      this.log.info(`Container created successfully with ID: ${this.containerId}`);
      this.log.debug(`Container details: ${JSON.stringify(response.data)}`);

      // Store container ID in adapter state for persistence
      await this.extendObject('containerInfo', {
        type: 'channel',
        common: {
          name: 'Container Information',
        },
        native: {},
      });

      await this.extendObject('containerInfo.containerId', {
        type: 'state',
        common: {
          name: 'Container ID',
          type: 'string',
          role: 'info',
          read: true,
          write: false,
        },
        native: {},
      });

      await this.setState('containerInfo.containerId', this.containerId, true);

      // Fetch initial telematic data for all vehicles with new container
      for (const vin of this.vinArray) {
        this.log.info(`Fetching initial telematic data for ${vin} using new container`);
        try {
          const telematicData = await this.getTelematicContainer(vin, this.containerId);
          if (telematicData && telematicData.telematicData) {
            // Store telematic data and forward a fresh configured SoC to ABRP.
            await this.processTelematicData(vin, telematicData.telematicData);

            // Update lastAPIUpdate timestamp
            await this.setState(`${vin}.lastStreamViaAPIUpdate`, new Date().toISOString(), true);

            this.log.info(`✓ Initial telematic data fetched for ${vin}: ${Object.keys(telematicData.telematicData).length} data points`);
          } else {
            this.log.warn(`No initial telematic data retrieved for ${vin}`);
          }
        } catch (error) {
          this.log.error(`Failed to fetch initial telematic data for ${vin}: ${errorMessage(error)}`);
        }
      }
      return true;
    } catch (caught) {
      const error = asRequestError(caught);
      this.log.error(`Failed to create telematic container: ${error.message}`);
      if (error.response) {
        const status = error.response.status;
        const exveErrorId = error.response.data?.exveErrorId;
        this.log.error(`Response status: ${status}`);
        this.log.error(`Response data: ${JSON.stringify(error.response.data)}`);
        this.log.error(`Token scope on this session: ${this.session?.scope || 'unknown'}`);

        // Targeted hints (CarData Integration Guide v1.6).
        if (status === 403) {
          const hasApiScope = this.session?.scope?.includes('cardata:api:read');
          if (exveErrorId === 'CU-103' || !hasApiScope) {
            // CU-103 "The token-scope is not CarData": the token was granted without
            // cardata:api:read. Either the device-code request omitted the scope, or the
            // Client ID is not subscribed to the CarData API in the BMW portal.
            this.log.error(
              `HTTP 403 (${exveErrorId || 'CU-103'}) - the token was not granted the CarData scope (granted: ${this.session?.scope || 'unknown'}). Subscribe to the CarData API for this Client ID in the BMW portal, then delete the Client ID and re-authorize.`,
            );
          } else {
            this.log.error(
              `HTTP 403 (${exveErrorId || 'CU-403'}) on container creation although the token has 'cardata:api:read'. This is a BMW-side authorization refusal on the container endpoint, not a data problem. Known checklist: (1) both CarData API AND CarData Streaming subscribed to this Client ID, (2) you are the PRIMARY user of the VIN, (3) fewer than 10 containers exist on the account. If all apply, this is likely a BMW backend/entitlement issue - report it with this log.`,
            );
          }
        } else if (exveErrorId === 'CU-124') {
          this.log.error(
            `Container limit reached (max 10 per user). Delete unused containers - the adapter can clean up its own containers via cleanupAllContainers.`,
          );
        }
      }
      return false;
    }
  }

  /**
   * Get telematic container data for a specific vehicle
   *
   * @param vin - The vehicle VIN
   * @param containerId - The container ID to retrieve data from
   */
  async getTelematicContainer(vin: string, containerId: string | null): Promise<TelematicContainerResponse | null> {
    // Reset before each attempt; the catch block records the structured error so
    // callers (notably container validation) can tell a genuinely invalid container
    // (CU-105) apart from a transient/server-side rejection (e.g. CU-400).
    this.telematicFetchError = null;
    try {
      const headers = {
        Authorization: `Bearer ${this.session.access_token}`,
        'x-version': 'v1',
        Accept: 'application/json',
      };

      this.log.debug(`Retrieving telematic data for VIN: ${vin}, Container ID: ${containerId}`);

      const response = await this.makeCarDataApiRequest<TelematicContainerResponse>(
        {
          method: 'get',
          url: `${this.carDataApiBase}/customers/vehicles/${vin}/telematicData`,
          headers: headers,
          params: {
            containerId: containerId,
          },
        },
        `get telematic data for ${vin}`,
      );

      // Filter out telematic data entries with null timestamps (not relevant for the car)
      if (response.data.telematicData) {
        const originalCount = Object.keys(response.data.telematicData).length;
        const filteredTelematicData: TelematicDataMap = {};

        for (const [key, data] of Object.entries(response.data.telematicData)) {
          if (data.timestamp !== null || data.value !== null) {
            filteredTelematicData[key] = data;
          }
        }

        response.data.telematicData = filteredTelematicData;
        const filteredCount = Object.keys(filteredTelematicData).length;

        this.log.info(
          `Telematic data retrieved for ${vin}: ${filteredCount} relevant data points (${originalCount - filteredCount} null timestamp entries filtered out)`,
        );
      } else {
        this.log.info(`Telematic data retrieved successfully for ${vin} (no telematicData in response)`);
      }

      this.log.debug(`Filtered telematic data: ${JSON.stringify(response.data)}`);

      return response.data;
    } catch (caught) {
      const error = asRequestError(caught);
      this.telematicFetchError = {
        status: error.response?.status ?? null,
        exveErrorId: error.response?.data?.exveErrorId ?? null,
      };
      this.log.error(`Failed to retrieve telematic data for ${vin} with container ${containerId}: ${error.message}`);
      if (error.response) {
        this.log.error(`Response status: ${error.response.status}`);
        this.log.error(`Response data: ${JSON.stringify(error.response.data)}`);

        if (error.response.status === 404) {
          this.log.warn(`Telematic data not found for VIN ${vin} or container ${containerId} (404)`);
        }
      }
      return null;
    }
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
  async setupTelematicContainer(): Promise<boolean> {
    this.log.info(`Setting up telematic container...`);

    // Try to create/reuse container (cleanup only happens if existing container is invalid)
    const createSuccess = await this.createTelematicContainer();
    if (createSuccess) {
      this.log.info(`Telematic container setup completed. Container ID: ${this.containerId}`);

      // Container validation and data storage already handled in createTelematicContainer()
      // No duplicate API call needed here - saving quota
    } else {
      this.log.error(`Failed to setup telematic container`);
    }

    return createSuccess;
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
