import axios from 'axios';
import * as crypto from 'node:crypto';

export const ABRP_ENDPOINT = 'https://api.iternio.com/1/tlm/send';
export const BMW_SOC_PRIMARY_KEY = 'vehicle.drivetrain.batteryManagement.header';
export const BMW_SOC_FALLBACK_KEY = 'vehicle.powertrain.electric.battery.stateOfCharge.displayed';
export const BMW_SOC_KEYS = [BMW_SOC_PRIMARY_KEY, BMW_SOC_FALLBACK_KEY];
export const BMW_CHARGING_STATUS_KEY = 'vehicle.drivetrain.electricEngine.charging.status';
export const BMW_DC_CHARGING_STATUS_KEY = 'vehicle.body.chargingPort.dcStatus';
export const BMW_RANGE_KEYS = ['vehicle.drivetrain.electricEngine.kombiRemainingElectricRange', 'vehicle.drivetrain.electricEngine.remainingElectricRange'];
export const BMW_DISTANCE_UNIT_KEYS = ['vehicle.cabin.infotainment.displayUnit.distance', 'vehicle.cabin.infotainment.hmi.distanceUnit'];
export const BMW_AUX_KEYS = [BMW_CHARGING_STATUS_KEY, BMW_DC_CHARGING_STATUS_KEY, ...BMW_RANGE_KEYS, ...BMW_DISTANCE_UNIT_KEYS];
export const DEFAULT_MAX_AGE_MS = 15 * 60 * 1000;
const DEFAULT_FUTURE_SKEW_MS = 60 * 1000;
export const DEFAULT_REQUEST_INTERVAL_MS = 550;
const DEFAULT_TIMEOUT_MS = 10 * 1000;
const DEFAULT_MAX_RETRIES = 2;

/** One telemetry point in the format of the ABRP `tlm` parameter. */
export interface AbrpTelemetry {
  /** Measurement time in epoch seconds. */
  utc: number;
  /** State of charge in percent. */
  soc: number;
  /** 1 while charging, 0 otherwise. */
  is_charging?: number;
  /** 1 while DC fast charging, 0 otherwise. */
  is_dcfc?: number;
  /** Estimated remaining battery range in km. */
  est_battery_range?: number;
}

/** Auxiliary telemetry value with its own measurement time. */
export interface TimedAuxValue {
  /** Mapped ABRP value. */
  value: number;
  /** Measurement time in epoch seconds. */
  utc: number;
}

/** Auxiliary ABRP fields derived from BMW charging and range data. */
export interface AuxTelemetryFields {
  /** Charging state. */
  is_charging?: TimedAuxValue;
  /** DC fast charging state. */
  is_dcfc?: TimedAuxValue;
  /** Estimated battery range in km. */
  est_battery_range?: TimedAuxValue;
}

/** Name of an auxiliary ABRP field. */
type AuxFieldName = keyof AuxTelemetryFields;

/** Auxiliary telemetry update together with the cached distance unit. */
export interface AuxTelemetryUpdate {
  /** BMW distance unit (`km` or `miles`), if known. */
  distanceUnit?: string;
  /** Auxiliary fields found in the payload. */
  fields: AuxTelemetryFields;
}

/** Result of queueing telemetry. */
export interface QueueResult {
  /** Whether a request was queued. */
  queued: boolean;
  /** Reason when nothing was queued. */
  reason?: string;
}

/** Delivery status event reported to the adapter. */
export interface AbrpStatusEvent {
  /** Event type. */
  type: 'waiting' | 'attempt' | 'success' | 'error';
  /** Telemetry concerned by the event, if any. */
  telemetry?: AbrpTelemetry;
  /** Sanitized message, if any. */
  message?: string;
}

/** Minimal HTTP client interface used by {@link AbrpClient}. */
export interface AbrpHttpClient {
  /** Perform a GET request and resolve with the response body in `data`. */
  get: (url: string, options: object) => Promise<{ data: unknown }>;
}

/** Minimal telemetry client interface used by {@link AbrpTelemetryService}. */
export interface AbrpSender {
  /** Send one telemetry point for a vehicle token. */
  send: (token: string, telemetry: AbrpTelemetry, signal?: AbortSignal) => Promise<unknown>;
}

/** Options for {@link mapBmwSocTelemetry} and {@link mapBmwAuxTelemetry}. */
export interface MapOptions {
  /** Current epoch time in milliseconds. */
  now?: number;
  /** Maximum accepted measurement age. */
  maxAgeMs?: number;
  /** Maximum accepted clock skew into the future. */
  futureSkewMs?: number;
  /** Previously cached BMW distance unit (aux mapping only). */
  distanceUnit?: string;
}

/** Options for {@link AbrpClient}. */
export interface AbrpClientOptions {
  /** ABRP Telemetry API key. */
  apiKey: string;
  /** Injectable HTTP client. */
  httpClient?: AbrpHttpClient;
  /** Request timeout. */
  timeoutMs?: number;
  /** Safe outgoing request diagnostic callback. */
  onRequestDebug?: (message: string) => void;
}

/** Options for {@link AbrpTelemetryService}. */
export interface AbrpTelemetryServiceOptions {
  /** Whether sending is enabled. */
  enabled: boolean;
  /** Shared ABRP API key. */
  apiKey: string;
  /** Per-VIN token configuration. */
  vehicles: unknown;
  /** Injectable API client. */
  client?: AbrpSender;
  /** Status callback. */
  onStatus?: (vin: string, event: AbrpStatusEvent) => void | Promise<void>;
  /** Clock in epoch milliseconds. */
  now?: () => number;
  /** Timer function; the returned handle is passed back to `clearTimeoutFn`. */
  setTimeoutFn?: (callback: () => void, delay: number) => unknown;
  /** Timer cleanup function. */
  clearTimeoutFn?: (timer: unknown) => void;
  /** Maximum telemetry age. */
  maxAgeMs?: number;
  /** Minimum delay between request starts. */
  requestIntervalMs?: number;
  /** Maximum transient retries. */
  maxRetries?: number;
  /** Safe outgoing request diagnostic callback. */
  onRequestDebug?: (message: string) => void;
}

/** A queued telemetry point. */
interface PendingItem {
  telemetry: AbrpTelemetry;
  retryCount: number;
  availableAt: number;
}

/** Error with a sanitized message and explicit retry classification. */
export class AbrpRequestError extends Error {
  /** Whether the request may be retried. */
  retryable: boolean;

  /**
   * @param message - Sanitized error message.
   * @param retryable - Whether the request may be retried.
   */
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = 'AbrpRequestError';
    this.retryable = retryable;
  }
}

/**
 * Describe a credential sufficiently for an exact comparison without logging it in full.
 *
 * @param value - Credential value actually passed to the HTTP client.
 * @returns Masked value, character count, and stable fingerprint.
 */
export function describeCredential(value: string): string {
  const preview = value.length > 8 ? `${value.slice(0, 4)}…${value.slice(-4)}` : '[redacted]';
  const fingerprint = crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);
  return `${preview} (length=${value.length}, sha256=${fingerprint})`;
}

/**
 * Build a safe but complete diagnostic representation of an outgoing ABRP request.
 *
 * @param apiKey - API key actually passed to Axios.
 * @param token - Generic vehicle token actually passed to Axios.
 * @param telemetry - Telemetry actually passed to Axios.
 * @returns Debug log message.
 */
export function formatAbrpRequestDebug(apiKey: string, token: string, telemetry: AbrpTelemetry): string {
  return `ABRP outgoing request: GET ${ABRP_ENDPOINT} headers=${JSON.stringify({ Authorization: `APIKEY ${describeCredential(apiKey)}` })} params=${JSON.stringify({ token: describeCredential(token), tlm: telemetry })}`;
}

/**
 * Normalize a VIN for configuration matching.
 *
 * @param vin - VIN-like input.
 * @returns Normalized VIN.
 */
export function normalizeVin(vin: unknown): string {
  return typeof vin === 'string' ? vin.trim().toUpperCase() : '';
}

/**
 * Convert configured vehicle rows to a VIN/token map.
 *
 * @param rows - Adapter configuration rows.
 * @returns Enabled vehicle tokens by VIN.
 */
export function normalizeVehicleTokens(rows: unknown): Map<string, string> {
  const tokens = new Map<string, string>();
  if (!Array.isArray(rows)) {
    return tokens;
  }

  for (const row of rows as unknown[]) {
    if (!row || typeof row !== 'object' || Reflect.get(row, 'enabled') === false) {
      continue;
    }
    const vin = normalizeVin(Reflect.get(row, 'vin'));
    const tokenValue: unknown = Reflect.get(row, 'token');
    const token = typeof tokenValue === 'string' ? tokenValue.trim() : '';
    if (vin && token) {
      tokens.set(vin, token);
    }
  }
  return tokens;
}

const UUID_CREDENTIAL_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Recover table tokens that older configuration code encrypted twice.
 *
 * The js-controller has already removed the outer `encryptedNative` layer when
 * the adapter receives its configuration. A leftover inner layer is recovered
 * only when decrypting it produces a UUID, so unrelated token formats remain
 * untouched.
 *
 * @param rows - Adapter configuration rows.
 * @param decrypt - ioBroker system-secret decryption.
 * @returns Recovered row copy and count.
 */
export function recoverDoubleEncryptedVehicleTokens(rows: unknown, decrypt: (value: string) => string): { vehicles: unknown; recovered: number } {
  if (!Array.isArray(rows)) {
    return { vehicles: rows, recovered: 0 };
  }

  let recovered = 0;
  const vehicles = (rows as unknown[]).map(row => {
    if (!row || typeof row !== 'object') {
      return row;
    }
    const tokenValue: unknown = Reflect.get(row, 'token');
    const token = typeof tokenValue === 'string' ? tokenValue.trim() : '';
    if (!token || UUID_CREDENTIAL_PATTERN.test(token)) {
      return row;
    }

    try {
      // `token` is non-empty, so `tokenValue` is a string here.
      const candidate = decrypt(tokenValue as string).trim();
      if (UUID_CREDENTIAL_PATTERN.test(candidate)) {
        recovered++;
        return { ...row, token: candidate };
      }
    } catch {
      // Keep the original value; ABRP diagnostics will expose a safe fingerprint.
    }
    return row;
  });

  return { vehicles, recovered };
}

/**
 * Read one timestamped BMW entry if it is within the accepted time window.
 *
 * @param data - BMW telematic payload.
 * @param key - BMW technical identifier.
 * @param now - Current epoch time in milliseconds.
 * @param maxAgeMs - Maximum accepted measurement age.
 * @param futureSkewMs - Maximum accepted future clock skew.
 * @returns Parsed entry.
 */
function readBmwEntry(data: unknown, key: string, now: number, maxAgeMs: number, futureSkewMs: number): { value: unknown; utc: number } | null {
  if (!data || typeof data !== 'object') {
    return null;
  }
  const entry: unknown = Reflect.get(data, key);
  if (!entry || typeof entry !== 'object') {
    return null;
  }
  const value: unknown = Reflect.get(entry, 'value');
  if (value === '' || value === null || value === undefined) {
    return null;
  }
  // Date.parse coerces non-string timestamps to string, exactly like the former JS implementation.
  const measuredAt = Date.parse(Reflect.get(entry, 'timestamp') as string);
  if (!Number.isFinite(measuredAt) || now - measuredAt > maxAgeMs || measuredAt - now > futureSkewMs) {
    return null;
  }
  return { value, utc: Math.floor(measuredAt / 1000) };
}

/**
 * Map a raw BMW telematic payload to the minimal ABRP telemetry object.
 *
 * @param data - BMW telematic payload.
 * @param options - Mapping options.
 * @returns ABRP telemetry or null when unusable.
 */
export function mapBmwSocTelemetry(data: unknown, options: MapOptions = {}): { utc: number; soc: number } | null {
  if (!data || typeof data !== 'object') {
    return null;
  }

  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const futureSkewMs = options.futureSkewMs ?? DEFAULT_FUTURE_SKEW_MS;

  for (const key of BMW_SOC_KEYS) {
    const entry = readBmwEntry(data, key, now, maxAgeMs, futureSkewMs);
    if (!entry) {
      continue;
    }

    const soc = Number(entry.value);
    if (!Number.isFinite(soc) || soc < 0 || soc > 100) {
      continue;
    }

    return {
      utc: entry.utc,
      soc,
    };
  }

  return null;
}

/**
 * Map fresh BMW charging state, DC state, and remaining range updates.
 *
 * @param data - BMW telematic payload.
 * @param options - Mapping options.
 * @returns Auxiliary telemetry updates.
 */
export function mapBmwAuxTelemetry(data: unknown, options: MapOptions = {}): AuxTelemetryUpdate {
  const fields: AuxTelemetryFields = {};
  if (!data || typeof data !== 'object') {
    return { fields };
  }

  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const futureSkewMs = options.futureSkewMs ?? DEFAULT_FUTURE_SKEW_MS;
  let distanceUnit = options.distanceUnit;

  for (const key of BMW_DISTANCE_UNIT_KEYS) {
    const entry = readBmwEntry(data, key, now, Number.POSITIVE_INFINITY, futureSkewMs);
    if (!entry || typeof entry.value !== 'string') {
      continue;
    }
    const unit = entry.value.trim().toUpperCase();
    if (unit === 'KM' || unit === 'KILOMETERS') {
      distanceUnit = 'km';
      break;
    }
    if (unit === 'MILES') {
      distanceUnit = 'miles';
      break;
    }
  }

  const charging = readBmwEntry(data, BMW_CHARGING_STATUS_KEY, now, maxAgeMs, futureSkewMs);
  if (charging && typeof charging.value === 'string') {
    const status = charging.value
      .trim()
      .toUpperCase()
      .replace(/[_\s-]/g, '');
    if (status === 'CHARGINGACTIVE' || status === 'CHARGING') {
      fields.is_charging = { value: 1, utc: charging.utc };
    } else if (['NOCHARGING', 'NOTCHARGING', 'INITIALIZATION', 'CHARGINGPAUSED', 'CHARGINGENDED', 'CHARGINGERROR'].includes(status)) {
      fields.is_charging = { value: 0, utc: charging.utc };
    }
  }

  const dcCharging = readBmwEntry(data, BMW_DC_CHARGING_STATUS_KEY, now, maxAgeMs, futureSkewMs);
  if (dcCharging && typeof dcCharging.value === 'string') {
    const status = dcCharging.value.trim().toUpperCase();
    if (status === 'CONNECTED') {
      fields.is_dcfc = { value: 1, utc: dcCharging.utc };
    } else if (status === 'DISCONNECTED') {
      fields.is_dcfc = { value: 0, utc: dcCharging.utc };
    }
  }

  for (const key of BMW_RANGE_KEYS) {
    const range = readBmwEntry(data, key, now, maxAgeMs, futureSkewMs);
    if (!range) {
      continue;
    }
    const value = Number(range.value);
    if (!Number.isFinite(value) || value < 0 || value > 4000) {
      continue;
    }
    const unit = key === BMW_RANGE_KEYS[1] ? 'km' : distanceUnit;
    if (unit === 'km' || unit === 'miles') {
      fields.est_battery_range = {
        value: unit === 'miles' ? value * 1.609344 : value,
        utc: range.utc,
      };
      break;
    }
  }

  return { distanceUnit, fields };
}

/**
 * Compare two telemetry points.
 *
 * @param left - First point.
 * @param right - Second point.
 * @returns Whether both points are identical.
 */
function sameTelemetry(left: AbrpTelemetry | undefined, right: AbrpTelemetry | undefined): boolean {
  if (!left || !right) {
    return false;
  }
  const keys = new Set([...Object.keys(left), ...Object.keys(right)] as (keyof AbrpTelemetry)[]);
  return [...keys].every(key => left[key] === right[key]);
}

/**
 * Keep a useful ABRP error detail while removing values that could contain
 * credentials or request URLs. Only documented/common error fields are read;
 * the complete response body is deliberately never logged.
 *
 * @param value - Candidate response detail.
 * @returns Safe, compact detail or an empty string.
 */
function sanitizeAbrpResponseDetail(value: unknown): string {
  if (typeof value !== 'string') {
    return '';
  }
  return value
    .replace(/https?:\/\/\S+/gi, '[URL]')
    .replace(/[A-Za-z0-9_=-]{24,}/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/**
 * Extract a human-readable error sent by ABRP without serializing arbitrary
 * response data. ABRP v1 responses have used fields such as result, error and
 * message over time, including nested error objects.
 *
 * @param data - ABRP response body.
 * @returns Sanitized ABRP response detail.
 */
export function getAbrpResponseDetail(data: unknown): string {
  const direct = sanitizeAbrpResponseDetail(data);
  if (direct) {
    return direct;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return '';
  }

  let code = '';
  for (const field of ['code', 'error_code', 'errorCode']) {
    code = sanitizeAbrpResponseDetail(Reflect.get(data, field));
    if (code) {
      break;
    }
  }

  for (const field of ['message', 'error_description', 'error', 'result', 'detail', 'description']) {
    const value: unknown = Reflect.get(data, field);
    const detail = sanitizeAbrpResponseDetail(value) || (value && typeof value === 'object' ? getAbrpResponseDetail(value) : '');
    if (detail) {
      return code && detail !== code ? `${code}: ${detail}` : detail;
    }
  }
  return code;
}

/**
 * Return a sanitized error classification without request URLs or credentials.
 *
 * @param error - Axios or ABRP error.
 * @returns Sanitized classification.
 */
export function classifyAbrpError(error: unknown): { message: string; retryable: boolean } {
  if (error instanceof AbrpRequestError) {
    return { message: error.message, retryable: error.retryable };
  }

  const response: unknown = error && typeof error === 'object' ? Reflect.get(error, 'response') : undefined;
  const statusValue: unknown = response && typeof response === 'object' ? Reflect.get(response, 'status') : undefined;
  const status = Number(statusValue);
  if (Number.isInteger(status) && status > 0) {
    const responseData: unknown = response && typeof response === 'object' ? Reflect.get(response, 'data') : undefined;
    const detail = getAbrpResponseDetail(responseData);
    return {
      message: `ABRP HTTP ${status}${detail ? `: ${detail}` : ''}`,
      retryable: status === 429 || status >= 500,
    };
  }

  const codeValue: unknown = error && typeof error === 'object' ? Reflect.get(error, 'code') : undefined;
  const code = typeof codeValue === 'string' && /^[A-Z0-9_]+$/.test(codeValue) ? codeValue : 'NETWORK';
  return {
    message: `ABRP network error (${code})`,
    retryable: true,
  };
}

/** Minimal client for the Iternio v1 telemetry endpoint. */
export class AbrpClient {
  apiKey: string;
  timeoutMs: number;
  httpClient: AbrpHttpClient;
  onRequestDebug: ((message: string) => void) | undefined;

  /**
   * @param options - Client options.
   */
  constructor(options: AbrpClientOptions) {
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.httpClient = options.httpClient ?? axios.create({ timeout: this.timeoutMs });
    this.onRequestDebug = options.onRequestDebug;
  }

  /**
   * Send one telemetry point.
   *
   * @param token - Vehicle-specific Generic token.
   * @param telemetry - ABRP telemetry.
   * @param signal - Optional shutdown cancellation signal.
   * @returns ABRP response body.
   */
  async send(token: string, telemetry: AbrpTelemetry, signal?: AbortSignal): Promise<unknown> {
    this.onRequestDebug?.(formatAbrpRequestDebug(this.apiKey, token, telemetry));
    const response = await this.httpClient.get(ABRP_ENDPOINT, {
      headers: {
        Authorization: `APIKEY ${this.apiKey}`,
      },
      params: {
        token,
        tlm: JSON.stringify(telemetry),
      },
      timeout: this.timeoutMs,
      signal,
    });

    if (!response.data || typeof response.data !== 'object' || Reflect.get(response.data, 'status') !== 'ok') {
      const detail = getAbrpResponseDetail(response.data);
      throw new AbrpRequestError(`ABRP rejected telemetry${detail ? `: ${detail}` : ''}`, false);
    }
    return response.data;
  }
}

/** Coordinates per-VIN telemetry through one API-key-wide rate limiter. */
export class AbrpTelemetryService {
  enabled: boolean;
  apiKey: string;
  vehicleTokens: Map<string, string>;
  vehicleOrder: string[];
  client: AbrpSender;
  onStatus: AbrpTelemetryServiceOptions['onStatus'];
  now: () => number;
  setTimeoutFn: (callback: () => void, delay: number) => unknown;
  clearTimeoutFn: (timer: unknown) => void;
  maxAgeMs: number;
  requestIntervalMs: number;
  maxRetries: number;
  pending = new Map<string, PendingItem>();
  latestTelemetry = new Map<string, AbrpTelemetry>();
  latestSoc = new Map<string, { utc: number; soc: number }>();
  lastSent = new Map<string, AbrpTelemetry>();
  inFlightTelemetry = new Map<string, AbrpTelemetry>();
  abortControllers = new Map<string, AbortController>();
  auxTelemetry = new Map<string, AuxTelemetryUpdate>();
  startupSeeded = new Set<string>();
  lastRequestAt = Number.NEGATIVE_INFINITY;
  roundRobinIndex = 0;
  timer: unknown = null;
  stopped = false;

  /**
   * @param options - Service options.
   */
  constructor(options: AbrpTelemetryServiceOptions) {
    this.enabled = options.enabled === true;
    this.apiKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : '';
    this.vehicleTokens = normalizeVehicleTokens(options.vehicles);
    this.vehicleOrder = [...this.vehicleTokens.keys()];
    this.client = options.client ?? new AbrpClient({ apiKey: this.apiKey, onRequestDebug: options.onRequestDebug });
    this.onStatus = options.onStatus;
    this.now = options.now ?? Date.now;
    this.setTimeoutFn = options.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = options.clearTimeoutFn ?? (timer => clearTimeout(timer as NodeJS.Timeout));
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    this.requestIntervalMs = options.requestIntervalMs ?? DEFAULT_REQUEST_INTERVAL_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  }

  /**
   * Whether a VIN has an enabled token mapping.
   *
   * @param vin - Vehicle VIN.
   * @returns True when configured.
   */
  hasVehicle(vin: string): boolean {
    return this.enabled && Boolean(this.apiKey) && this.vehicleTokens.has(normalizeVin(vin));
  }

  /**
   * Configured VINs.
   *
   * @returns VIN list.
   */
  getConfiguredVins(): string[] {
    return [...this.vehicleOrder];
  }

  /**
   * Process an incoming raw BMW payload without blocking BMW state handling.
   *
   * @param vin - Vehicle VIN.
   * @param data - Raw BMW telematic data.
   * @returns Queue outcome.
   */
  handleTelemetry(vin: string, data: unknown): QueueResult {
    const normalizedVin = normalizeVin(vin);
    if (!this.enabled || !this.apiKey || !this.vehicleTokens.has(normalizedVin) || this.stopped) {
      return { queued: false, reason: 'not-configured' };
    }

    const now = this.now();
    let telemetry: AbrpTelemetry | null = mapBmwSocTelemetry(data, { now, maxAgeMs: this.maxAgeMs });
    let startupSeed = false;
    if (!telemetry && !this.startupSeeded.has(normalizedVin)) {
      const startupTelemetry = mapBmwSocTelemetry(data, { now, maxAgeMs: Number.POSITIVE_INFINITY });
      if (startupTelemetry) {
        startupSeed = true;
        telemetry = {
          ...startupTelemetry,
          // A one-time last-known value initializes ABRP even while the vehicle sleeps.
          utc: Math.floor(now / 1000),
        };
      }
    }
    if (telemetry) {
      this.latestSoc.set(normalizedVin, { utc: telemetry.utc, soc: telemetry.soc });
    }

    const previousAux = this.auxTelemetry.get(normalizedVin) ?? { fields: {} };
    const auxUpdate = mapBmwAuxTelemetry(data, {
      now,
      maxAgeMs: startupSeed ? Number.POSITIVE_INFINITY : this.maxAgeMs,
      distanceUnit: previousAux.distanceUnit,
    });
    let auxChanged = auxUpdate.distanceUnit !== previousAux.distanceUnit;
    const auxFields: AuxTelemetryFields = { ...previousAux.fields };
    for (const [key, entry] of Object.entries(auxUpdate.fields) as [AuxFieldName, TimedAuxValue][]) {
      const previous = auxFields[key];
      if (!previous || previous.value !== entry.value || previous.utc !== entry.utc) {
        auxChanged = true;
      }
      auxFields[key] = entry;
    }
    this.auxTelemetry.set(normalizedVin, { distanceUnit: auxUpdate.distanceUnit, fields: auxFields });

    if (!telemetry && auxChanged) {
      const latestSoc = this.latestSoc.get(normalizedVin);
      const latest = this.latestTelemetry.get(normalizedVin);
      if (latestSoc && now - latestSoc.utc * 1000 <= this.maxAgeMs) {
        const newestAuxUtc = Math.max(...Object.values(auxUpdate.fields).map((entry: TimedAuxValue) => entry.utc), latestSoc.utc);
        telemetry = { ...latest, ...latestSoc, utc: newestAuxUtc };
      }
    }
    if (!telemetry) {
      return { queued: false, reason: 'no-fresh-soc' };
    }

    for (const [key, entry] of Object.entries(auxFields) as [AuxFieldName, TimedAuxValue][]) {
      if ((startupSeed || now - entry.utc * 1000 <= this.maxAgeMs) && key !== 'is_dcfc') {
        telemetry[key] = entry.value;
      }
    }
    const dcEntry = auxFields.is_dcfc;
    if (telemetry.is_charging === 1 && dcEntry && (startupSeed || now - dcEntry.utc * 1000 <= this.maxAgeMs)) {
      telemetry.is_dcfc = dcEntry.value;
    } else {
      delete telemetry.is_dcfc;
    }
    this.startupSeeded.add(normalizedVin);
    this.latestTelemetry.set(normalizedVin, telemetry);
    return this._enqueue(normalizedVin, telemetry, false);
  }

  /**
   * Queue the latest still-fresh telemetry without fetching BMW data.
   *
   * @param vin - Vehicle VIN.
   * @returns Queue outcome.
   */
  sendNow(vin: string): QueueResult {
    const normalizedVin = normalizeVin(vin);
    if (!this.enabled || !this.apiKey || !this.vehicleTokens.has(normalizedVin) || this.stopped) {
      return { queued: false, reason: 'not-configured' };
    }

    const telemetry = this.latestTelemetry.get(normalizedVin);
    const latestSoc = this.latestSoc.get(normalizedVin);
    if (!telemetry || !latestSoc || this.now() - latestSoc.utc * 1000 > this.maxAgeMs) {
      return { queued: false, reason: 'no-fresh-soc' };
    }
    return this._enqueue(normalizedVin, telemetry, true);
  }

  /**
   * Stop scheduling, clear queued work, and abort in-flight HTTP requests.
   */
  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
    this.pending.clear();
    for (const controller of this.abortControllers.values()) {
      controller.abort();
    }
    this.abortControllers.clear();
  }

  /**
   * @param vin - Normalized VIN.
   * @param telemetry - Telemetry point.
   * @param force - Whether to bypass successful-send deduplication.
   * @returns Queue outcome.
   */
  _enqueue(vin: string, telemetry: AbrpTelemetry, force: boolean): QueueResult {
    const pending = this.pending.get(vin)?.telemetry;
    const inFlight = this.inFlightTelemetry.get(vin);
    if (sameTelemetry(pending, telemetry) || sameTelemetry(inFlight, telemetry) || (!force && sameTelemetry(this.lastSent.get(vin), telemetry))) {
      return { queued: false, reason: 'duplicate' };
    }

    this.pending.set(vin, { telemetry, retryCount: 0, availableAt: this.now() });
    this._emit(vin, { type: 'waiting', telemetry });
    this._schedule();
    return { queued: true };
  }

  /** Schedule the next globally rate-limited request. */
  _schedule(): void {
    if (this.stopped || this.timer !== null || this.pending.size === 0) {
      return;
    }

    const now = this.now();
    let earliest = Number.POSITIVE_INFINITY;
    for (const [vin, item] of this.pending) {
      if (!this.inFlightTelemetry.has(vin)) {
        earliest = Math.min(earliest, item.availableAt);
      }
    }
    if (!Number.isFinite(earliest)) {
      return;
    }

    const rateReadyAt = Number.isFinite(this.lastRequestAt) ? this.lastRequestAt + this.requestIntervalMs : now;
    const delay = Math.max(0, earliest - now, rateReadyAt - now);
    this.timer = this.setTimeoutFn(() => {
      this.timer = null;
      this._dispatchNext();
    }, delay);
  }

  /** Start the next fair, eligible request. */
  _dispatchNext(): void {
    if (this.stopped) {
      return;
    }

    const now = this.now();
    if (Number.isFinite(this.lastRequestAt) && now - this.lastRequestAt < this.requestIntervalMs) {
      this._schedule();
      return;
    }

    const count = this.vehicleOrder.length;
    let selectedVin = '';
    for (let offset = 0; offset < count; offset++) {
      const index = (this.roundRobinIndex + offset) % count;
      const vin = this.vehicleOrder[index];
      const item = this.pending.get(vin);
      if (item && item.availableAt <= now && !this.inFlightTelemetry.has(vin)) {
        selectedVin = vin;
        this.roundRobinIndex = (index + 1) % count;
        break;
      }
    }

    if (!selectedVin) {
      this._schedule();
      return;
    }

    const item = this.pending.get(selectedVin);
    if (!item) {
      this._schedule();
      return;
    }
    this.pending.delete(selectedVin);

    if (now - item.telemetry.utc * 1000 > this.maxAgeMs) {
      this._emit(selectedVin, { type: 'error', message: 'ABRP telemetry became stale before sending' });
      this._schedule();
      return;
    }

    const token = this.vehicleTokens.get(selectedVin);
    if (!token) {
      this._schedule();
      return;
    }

    const controller = new AbortController();
    this.abortControllers.set(selectedVin, controller);
    this.inFlightTelemetry.set(selectedVin, item.telemetry);
    this.lastRequestAt = now;
    this._emit(selectedVin, { type: 'attempt', telemetry: item.telemetry });

    void this.client
      .send(token, item.telemetry, controller.signal)
      .then(() => {
        if (this.stopped) {
          return;
        }
        this.lastSent.set(selectedVin, item.telemetry);
        this._emit(selectedVin, { type: 'success', telemetry: item.telemetry });
      })
      .catch((error: unknown) => {
        if (this.stopped || controller.signal.aborted) {
          return;
        }
        const classified = classifyAbrpError(error);
        const newerPending = this.pending.has(selectedVin);
        if (classified.retryable && item.retryCount < this.maxRetries && !newerPending) {
          const retryCount = item.retryCount + 1;
          const backoffMs = 1000 * 2 ** (retryCount - 1);
          this.pending.set(selectedVin, {
            telemetry: item.telemetry,
            retryCount,
            availableAt: this.now() + backoffMs,
          });
          this._emit(selectedVin, {
            type: 'waiting',
            telemetry: item.telemetry,
            message: `${classified.message}; retry ${retryCount}/${this.maxRetries}`,
          });
        } else if (!newerPending) {
          this._emit(selectedVin, { type: 'error', message: classified.message });
        }
      })
      .finally(() => {
        this.abortControllers.delete(selectedVin);
        this.inFlightTelemetry.delete(selectedVin);
        this._schedule();
      });

    this._schedule();
  }

  /**
   * Emit status without allowing state-writing failures to affect delivery.
   *
   * @param vin - Vehicle VIN.
   * @param event - Status event.
   */
  _emit(vin: string, event: AbrpStatusEvent): void {
    if (!this.onStatus || this.stopped) {
      return;
    }
    try {
      const result = this.onStatus(vin, event);
      if (result && typeof result.catch === 'function') {
        result.catch(() => undefined);
      }
    } catch {
      // Status reporting is deliberately isolated from telemetry delivery.
    }
  }
}
