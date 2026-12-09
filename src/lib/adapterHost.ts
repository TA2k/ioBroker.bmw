/**
 * Shape of the BMW adapter instance as seen by the modules in src/lib.
 *
 * The adapter class in main.ts implements this interface and delegates to the
 * module functions, passing itself as the first argument. Every module only
 * declares the members it actually uses (via `Pick`), so its dependencies on
 * the adapter stay visible and small. Calls between modules always go through
 * the adapter (e.g. `adapter.makeCarDataApiRequest()`), exactly like the former
 * `this.` calls, so the call graph and the test seams stay unchanged.
 */
import type { AxiosInstance, AxiosRequestConfig, AxiosResponse } from 'axios';
import type Json2iob from 'json2iob';
import type * as mqtt from 'mqtt';
import type { AbrpStatusEvent, AbrpTelemetryService } from './abrp';
import type { SpritmonitorService, SpritmonitorStatusEvent } from './spritmonitor';
import type {
  BmwSession,
  DescriptionMap,
  LastPositionMap,
  ReverseGeocodeTimerMap,
  StatesMap,
  TelematicContainerResponse,
  TelematicDataMap,
  TelematicFetchError,
} from './types';

/** ioBroker adapter API used by the modules (provided by utils.Adapter). */
type IoBrokerAdapterApi = Pick<
  ioBroker.Adapter,
  | 'log'
  | 'config'
  | 'setState'
  | 'setStateAsync'
  | 'getStateAsync'
  | 'getStatesAsync'
  | 'getForeignObjectAsync'
  | 'extendObject'
  | 'getObjectAsync'
  | 'delObjectAsync'
  | 'setTimeout'
  | 'clearTimeout'
  | 'decrypt'
>;

/** Full BMW adapter surface used by the modules in src/lib. */
export interface BmwAdapterHost extends IoBrokerAdapterApi {
  /** BMW CarData REST base URL. */
  carDataApiBase: string;
  /** BMW OAuth base URL. */
  authApiBase: string;
  /** Current OAuth session. */
  session: BmwSession;
  /** Known vehicle VINs. */
  vinArray: string[];
  /** Successful vehicle discovery in this adapter run. */
  discoverySucceeded: boolean;
  /** json2iob instance used to write API and stream data. */
  json2iob: Json2iob;
  /** Active MQTT client, if connected. */
  mqtt: mqtt.MqttClient | null;
  /** Optional ABRP telemetry service. */
  abrp: AbrpTelemetryService | null;
  /** VINs for which ABRP already accepted telemetry in this run. */
  abrpConnectedVins: Set<string>;
  /** Optional Spritmonitor charging log. */
  spritmonitor: SpritmonitorService | null;
  /** Timestamps of recent CarData API calls (rolling 24 h quota). */
  apiCalls: number[];
  /** Epoch ms until which CarData REST calls are paused after CU-429. */
  carDataQuotaBlockedUntil: number;
  /** Active telematic container ID. */
  containerId: string | null;
  /** True right after a fresh device-code login. */
  initialLogin: boolean;
  /** Last known positions for reverse-geocode debounce. */
  lastPosition: LastPositionMap;
  /** Reverse-geocode debounce timers per VIN. */
  reverseGeocodeTimers: ReverseGeocodeTimerMap;
  /** Descriptions from telematic.json. */
  description: DescriptionMap;
  /** State value lists from telematic.json. */
  states: StatesMap;
  /** Structured error of the last telematic fetch. */
  telematicFetchError: TelematicFetchError | null | undefined;
  /** Axios instance for BMW requests. */
  requestClient: AxiosInstance;

  /** Start the BMW device-code login flow. */
  login(): Promise<boolean>;
  /** Refresh the OAuth tokens (falls back to login). */
  refreshToken(): Promise<boolean | undefined>;
  /**
   * Wait using an adapter timer.
   *
   * @param ms - Delay in milliseconds.
   */
  sleep(ms: number): Promise<void>;
  /** Drop expired quota entries and return the usage. */
  updateQuotaStates(): { used: number; remaining: number };
  /** Record one API call against the quota. */
  checkQuota(): boolean;
  /**
   * CarData REST request with quota tracking.
   *
   * @param requestConfig - Axios request configuration.
   * @param [operationName] - Operation name for logging.
   */
  makeCarDataApiRequest<T = unknown>(requestConfig: AxiosRequestConfig, operationName?: string): Promise<AxiosResponse<T>>;
  /**
   * Create the object structure of a vehicle.
   *
   * @param vin - Vehicle VIN.
   */
  createVehicleStates(vin: string): Promise<void>;
  /**
   * Remove objects of previous adapter versions.
   *
   * @param vin - Vehicle VIN.
   */
  cleanObjects(vin: string): Promise<void>;
  /**
   * Run a remote API button.
   *
   * @param vin - Vehicle VIN.
   * @param buttonName - Remote button name.
   */
  handleRemoteApiCall(vin: string, buttonName: string): Promise<void>;
  /**
   * Fetch the charging history including all pages.
   *
   * @param vin - Vehicle VIN.
   * @param fromDate - Start date (ISO).
   * @param toDate - End date (ISO).
   * @param [nextToken] - Pagination token.
   */
  fetchChargingHistory(vin: string, fromDate: string, toDate: string, nextToken?: string | null): Promise<{ data: unknown[]; totalSessions: number } | null>;
  /** Delete all non-deleted containers of the account. */
  cleanupAllContainers(): Promise<boolean>;
  /** Reuse or create the telematic container. */
  createTelematicContainer(): Promise<boolean>;
  /**
   * Fetch telematic data of a vehicle from a container.
   *
   * @param vin - Vehicle VIN.
   * @param containerId - Container ID.
   */
  getTelematicContainer(vin: string, containerId: string | null): Promise<TelematicContainerResponse | null>;
  /** Set up the telematic container. */
  setupTelematicContainer(): Promise<boolean>;
  /**
   * Store telematic data and hand it to ABRP.
   *
   * @param vin - Vehicle VIN.
   * @param data - Raw telematic data.
   * @param [parseOptions] - Additional json2iob options.
   */
  processTelematicData(vin: string, data: object, parseOptions?: object): Promise<void>;
  /**
   * Handle one MQTT stream message.
   *
   * @param topic - MQTT topic.
   * @param message - Raw payload.
   */
  handleMQTTMessage(topic: string, message: Buffer): Promise<void>;
  /**
   * Trigger reverse geocoding from telematic data.
   *
   * @param vin - Vehicle VIN.
   * @param data - Telematic data.
   */
  checkPositionFromData(vin: string, data: TelematicDataMap): void;
  /**
   * Debounced reverse geocoding.
   *
   * @param vin - Vehicle VIN.
   * @param latitude - Latitude.
   * @param longitude - Longitude.
   */
  checkAndTriggerReverseGeocode(vin: string, latitude: number, longitude: number): void;
  /**
   * Reverse geocode a position.
   *
   * @param latitude - Latitude.
   * @param longitude - Longitude.
   * @param vin - Vehicle VIN.
   */
  reversePosition(latitude: number, longitude: number, vin: string): Promise<void>;
  /**
   * Create the ABRP states of a vehicle.
   *
   * @param vin - Vehicle VIN.
   */
  createAbrpStates(vin: string): Promise<void>;
  /**
   * Reflect an ABRP delivery event in states.
   *
   * @param vin - Vehicle VIN.
   * @param event - Delivery event.
   */
  updateAbrpStatus(vin: string, event: AbrpStatusEvent): Promise<void>;
  /**
   * Create the Spritmonitor states of a vehicle.
   *
   * @param vin - Vehicle VIN.
   */
  createSpritmonitorStates(vin: string): Promise<void>;
  /**
   * Reflect a Spritmonitor event in states.
   *
   * @param vin - Vehicle VIN.
   * @param event - Status event.
   */
  updateSpritmonitorStatus(vin: string, event: SpritmonitorStatusEvent): Promise<void>;
}
