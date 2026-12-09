/**
 * Spritmonitor.de charging log: files each finished charge of a configured
 * vehicle as one entry in the owner's vehicle on Spritmonitor.de.
 *
 * Spritmonitor is a fuel and charging log: each entry is one fill-up or one
 * charge with its odometer and energy, and the site works out consumption and
 * costs from the series. Its users type every charge in by hand; BMW's
 * charging history already holds them.
 *
 * **When.** The adapter keeps no charging sessions of its own, so the charge
 * comes from BMW's `chargingHistory`: one REST call a few minutes after the
 * stream reports the cable going out (`vehicle.body.chargingPort.*`), and a few
 * retries if BMW has not closed the session yet. Each call counts against the
 * CarData quota, so nothing is fetched on a timer, and a nearly used-up quota
 * is left to the telematic refresh.
 *
 * **Once.** Only sessions ending after the user switched sending on are sent;
 * there is no back-filling. A session is identified by its BMW `startTime`;
 * every entry carries a `clientid` derived from it, and Spritmonitor stores a
 * resend with the same `clientid` as the same entry, so a reply lost on the way
 * never makes a second one. The sent log survives restarts (an adapter state).
 *
 * **What.** BMW's `energyConsumedFromPowerGridKwh` is what the charger
 * delivered, so the entry says so (`source_wallbox`). The charge level is the
 * displayed SoC at the end. The first entry of an empty Spritmonitor tank goes
 * as `first`: with no entry before it there is no distance to it.
 */
import axios from 'axios';
import * as crypto from 'node:crypto';

export const SPRITMONITOR_API_URL = 'https://api.spritmonitor.de/v1/';
/**
 * Spritmonitor's application id for ioBroker.bmw, issued by Spritmonitor for
 * this adapter. It names the client; it is no login and grants nothing on its
 * own (every call also needs the user's token), so it lives in git.
 */
export const SPRITMONITOR_APP_ID = '83bcf0e9fa3c4174b5ccddeda337439c';
/** Lets Spritmonitor's logs tell this adapter from other API clients. */
export const SPRITMONITOR_USER_AGENT = 'ioBroker.bmw (https://github.com/TA2k/ioBroker.bmw)';

/** Stream keys that tell whether a charging cable is in, best first. */
export const BMW_PLUG_KEYS = ['vehicle.body.chargingPort.combinedStatus', 'vehicle.body.chargingPort.status', 'vehicle.body.chargingPort.statusClearText'];
/** Stream keys that tell whether the battery is charging right now. */
export const BMW_CHARGING_KEYS = ['vehicle.drivetrain.electricEngine.charging.hvStatus', 'vehicle.drivetrain.electricEngine.charging.status'];

// Spritmonitor's own ids (its API's tanks.json, fuelsorts.json, quantityunits.json).
export const TANKTYPE_ELECTRICITY = 5;
export const FUELSORT_ELECTRICITY = 19;
export const FUELSORT_GREEN_ELECTRICITY = 24;
const ELECTRIC_FUELSORTS = new Set([FUELSORT_ELECTRICITY, FUELSORT_GREEN_ELECTRICITY]);
export const QUANTITY_UNIT_KWH = 5;
const KM_PER_MILE = 1.609344;

/** A charge that ended at this level or above is a full one. */
export const FULL_AT_PERCENT = 99.5;
// Spritmonitor's limits on the optional charging fields; a value outside them
// would get the whole entry refused, so it is left out.
const POWER_KW_RANGE: [number, number] = [1, 1000];
const DURATION_MAX_MIN = 60000;
// Spritmonitor's `location` and station name columns hold 50 characters.
const TEXT_MAX = 50;
/** A charge within this distance of ioBroker's own location is a home charge. */
export const HOME_RADIUS_M = 200;

/** Wait after the unplug before asking BMW: its history closes a session with a delay. */
export const FETCH_DELAY_MS = 5 * 60 * 1000;
/** When BMW's history does not have the charge yet, ask again after these delays. */
export const FETCH_RETRY_DELAYS_MS = [30 * 60 * 1000, 2 * 60 * 60 * 1000, 6 * 60 * 60 * 1000, 24 * 60 * 60 * 1000];
/** BMW keeps 30 days of charging history. */
const HISTORY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * CarData calls left for the telematic refresh: below this, a retry waits. The
 * first fetch after an unplug runs while any call is left: one call per charge
 * is the whole cost of the feature, and a heavy refresh interval must not
 * starve it for good.
 */
export const QUOTA_RESERVE = 10;
/** Retry of a send that Spritmonitor did not answer. */
export const SEND_RETRY_MS = 60 * 60 * 1000;
/** Pause after Spritmonitor refused the token, the application or the vehicle. */
export const PAUSE_MS = 6 * 60 * 60 * 1000;
/** Server errors on one charge before it is given up. */
export const MAX_SERVER_FAILURES = 3;
/** Sent sessions remembered per vehicle; a session is only due shortly after it ended. */
const SENT_LOG_SIZE = 200;
const REQUEST_TIMEOUT_MS = 20 * 1000;

/** How a Spritmonitor call went. */
export type CallResult = 'ok' | 'token_refused' | 'app_refused' | 'invalid' | 'no_vehicle' | 'unreachable';

/** Status reported per vehicle (`<vin>.spritmonitor.status`). */
export type SpritmonitorStatus = 'waiting' | 'ok' | 'token_refused' | 'app_refused' | 'no_vehicle' | 'error';

/** Status event reported to the adapter. */
export interface SpritmonitorStatusEvent {
  /** New status. */
  status: SpritmonitorStatus;
  /** Sanitized message, if any. */
  message?: string;
  /** Spritmonitor id of the entry just added. */
  entryId?: number;
  /** BMW start of the session the event is about (epoch seconds). */
  sessionStart?: number;
}

// --------------------------------------------------------------------------
// Configuration
// --------------------------------------------------------------------------

/** One configured vehicle. */
export interface SpritmonitorVehicleConfig {
  /** The user's Spritmonitor API token. */
  token: string;
  /** Spritmonitor vehicle id; `null` picks the token's only electric vehicle. */
  vehicle: number | null;
  /** Price per kWh at home, for home charges only; null for none. */
  homePrice: number | null;
  /** Send the charge's position, address and operator. */
  sendLocation: boolean;
}

/**
 * Read a price per kWh, with a decimal point or comma.
 *
 * @param value - Configured value.
 * @returns Price, or null when none is given.
 */
export function parsePrice(value: unknown): number | null {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim().replace(',', '.') : '';
  if (!/^\d+(\.\d+)?$/.test(text)) {
    return null;
  }
  const price = Number(text);
  return price > 0 && price < 100 ? price : null;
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
 * Read a Spritmonitor vehicle id from a number, an id or a pasted vehicle URL
 * (`https://www.spritmonitor.de/en/detail/1234567.html`).
 *
 * @param value - Configured value.
 * @returns Vehicle id, or null when none is given.
 */
export function parseVehicleId(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  if (typeof value !== 'string') {
    return null;
  }
  const match = /(\d+)(?:\.html)?\s*$/.exec(value.trim());
  const id = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * Convert the configuration table to settings by VIN.
 *
 * @param rows - Adapter configuration rows.
 * @returns Enabled vehicles with a VIN and a token.
 */
export function normalizeSpritmonitorVehicles(rows: unknown): Map<string, SpritmonitorVehicleConfig> {
  const vehicles = new Map<string, SpritmonitorVehicleConfig>();
  if (!Array.isArray(rows)) {
    return vehicles;
  }
  for (const row of rows as unknown[]) {
    if (!row || typeof row !== 'object' || Reflect.get(row, 'enabled') === false) {
      continue;
    }
    const vin = normalizeVin(Reflect.get(row, 'vin'));
    const tokenValue: unknown = Reflect.get(row, 'token');
    const token = typeof tokenValue === 'string' ? tokenValue.trim() : '';
    if (vin && token) {
      vehicles.set(vin, {
        token,
        vehicle: parseVehicleId(Reflect.get(row, 'vehicle')),
        homePrice: parsePrice(Reflect.get(row, 'price')),
        sendLocation: Reflect.get(row, 'location') === true,
      });
    }
  }
  return vehicles;
}

// --------------------------------------------------------------------------
// BMW charging sessions
// --------------------------------------------------------------------------

/** The parts of a BMW `chargingHistory` session the entry is made from. */
export interface ChargeSession {
  /** BMW start, epoch seconds; the session's identity. */
  start: number;
  /** BMW end, epoch seconds; null while the session is open. */
  end: number | null;
  /** Energy taken from the grid in kWh. */
  gridKwh: number | null;
  /** Displayed SoC at the end, percent. */
  socEnd: number | null;
  /** Odometer in km. */
  mileageKm: number | null;
  /** Charging time in seconds. */
  durationS: number | null;
  /** Highest average grid power of a charging block, kW. */
  peakKw: number | null;
  /** IANA time zone of the session, if BMW gave one. */
  timeZone: string | null;
  /** Latitude of BMW's map-matched position of the charge. */
  latitude: number | null;
  /** Longitude of BMW's map-matched position of the charge. */
  longitude: number | null;
  /** A short address of the charge, at most 50 characters. */
  address: string | null;
  /** The charge point operator, when all of BMW's candidate matches agree on one. */
  operator: string | null;
}

/** ioBroker's own location (`system.config`), where home charges happen. */
export interface HomeLocation {
  /** Latitude. */
  latitude: number;
  /** Longitude. */
  longitude: number;
}

function cleanText(value: unknown): string {
  // Spritmonitor's database connection has no 4-byte characters.
  return typeof value === 'string'
    ? value
        .replace(/[\u{10000}-\u{10FFFF}]/gu, '')
        .replace(/\s+/g, ' ')
        .trim()
    : '';
}

/**
 * The shortest useful address that fits Spritmonitor's 50 characters.
 *
 * @param location - BMW's `chargingLocation`.
 * @returns Address, or null.
 */
function shortAddress(location: unknown): string | null {
  if (!location || typeof location !== 'object') {
    return null;
  }
  const street = cleanText(Reflect.get(location, 'streetAddress'));
  const town = cleanText(Reflect.get(location, 'municipality'));
  const full = cleanText(Reflect.get(location, 'formattedAddress'));
  const candidates = [street && town ? `${street}, ${town}` : '', full, street, town].filter(Boolean);
  if (candidates.length === 0) {
    return null;
  }
  return candidates.find(text => [...text].length <= TEXT_MAX) ?? [...candidates[0]].slice(0, TEXT_MAX).join('').trim();
}

/**
 * The operator when every candidate charge point BMW lists names the same one.
 *
 * @param point - BMW's `publicChargingPoint`.
 * @returns Operator, or null.
 */
function operatorOf(point: unknown): string | null {
  const matches: unknown = point && typeof point === 'object' ? Reflect.get(point, 'potentialChargingPointMatches') : null;
  if (!Array.isArray(matches)) {
    return null;
  }
  const names = new Set(
    (matches as unknown[]).map(match => (match && typeof match === 'object' ? cleanText(Reflect.get(match, 'providerName')) : '')).filter(Boolean),
  );
  return names.size === 1 ? [...[...names][0]].slice(0, TEXT_MAX).join('') : null;
}

/**
 * Distance between two positions in metres (haversine).
 *
 * @param lat1 - Latitude 1.
 * @param lon1 - Longitude 1.
 * @param lat2 - Latitude 2.
 * @param lon2 - Longitude 2.
 * @returns Metres.
 */
export function distanceM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * rad) / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * Whether a charge happened at home (within {@link HOME_RADIUS_M} of ioBroker's location).
 *
 * @param session - BMW session.
 * @param home - ioBroker's location, if set.
 * @returns True only when both positions are known and close.
 */
export function isHomeCharge(session: ChargeSession, home: HomeLocation | null): boolean {
  if (!home || session.latitude === null || session.longitude === null) {
    return false;
  }
  return distanceM(home.latitude, home.longitude, session.latitude, session.longitude) <= HOME_RADIUS_M;
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * Map one BMW `chargingHistory` entry.
 *
 * @param raw - BMW session object.
 * @returns Session, or null when it has no usable start.
 */
export function parseChargeSession(raw: unknown): ChargeSession | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const get = (key: string): unknown => Reflect.get(raw, key);
  const start = toNumber(get('startTime'));
  if (start === null) {
    return null;
  }
  let end = toNumber(get('endTime'));
  if (end !== null && end < start) {
    end = null;
  }

  let mileageKm = toNumber(get('mileage'));
  const units = get('mileageUnits');
  if (mileageKm !== null && typeof units === 'string' && /(^|\.)MI(LES)?$/i.test(units.trim())) {
    mileageKm *= KM_PER_MILE;
  }

  let peakKw: number | null = null;
  const blocks = get('chargingBlocks');
  if (Array.isArray(blocks)) {
    for (const block of blocks as unknown[]) {
      const kw = block && typeof block === 'object' ? toNumber(Reflect.get(block, 'averagePowerGridKw')) : null;
      if (kw !== null && (peakKw === null || kw > peakKw)) {
        peakKw = kw;
      }
    }
  }

  const duration = toNumber(get('totalChargingDurationSec'));
  const timeZone = get('timeZone');
  const location = get('chargingLocation');
  const coordinate = (key: string): number | null => (location && typeof location === 'object' ? toNumber(Reflect.get(location, key)) : null);
  let latitude = coordinate('mapMatchedLatitude');
  let longitude = coordinate('mapMatchedLongitude');
  if (latitude === null || longitude === null || Math.abs(latitude) > 90 || Math.abs(longitude) > 180 || (latitude === 0 && longitude === 0)) {
    latitude = null;
    longitude = null;
  }
  return {
    start,
    end,
    gridKwh: toNumber(get('energyConsumedFromPowerGridKwh')),
    socEnd: toNumber(get('displayedSoc')),
    mileageKm,
    durationS: duration !== null && duration > 0 ? duration : end !== null ? end - start : null,
    peakKw,
    timeZone: typeof timeZone === 'string' && timeZone.trim() ? timeZone.trim() : null,
    latitude,
    longitude,
    address: shortAddress(location),
    operator: operatorOf(get('publicChargingPoint')),
  };
}

/**
 * Why a session is never sent, or null if it can be.
 *
 * @param session - BMW session.
 * @returns Reason.
 */
export function skipReason(session: ChargeSession): string | null {
  if (session.end === null) {
    return 'open';
  }
  if (session.gridKwh === null || Math.round(session.gridKwh * 100) <= 0) {
    // Nothing reached the car (or BMW has no figure); Spritmonitor's quantity has two decimals.
    return 'no energy';
  }
  if (session.mileageKm === null || session.mileageKm <= 0) {
    // Spritmonitor places an entry by its odometer.
    return 'no odometer';
  }
  return null;
}

// --------------------------------------------------------------------------
// Sent log
// --------------------------------------------------------------------------

/** A send that got no answer: how often the server failed, and whether it went as `first`. */
export interface Attempt {
  /** Server errors so far. */
  failures: number;
  /** Sent as the tank's first entry: a retry must keep it the first. */
  first: boolean;
}

/** What has been sent for one vehicle, persisted between adapter runs. */
export class SentLog {
  /** Sessions ending after this moment (epoch ms) are sent. */
  since: number;
  /** Random value mixed into every `clientid`, so it does not reveal the VIN. */
  salt: string;
  /** The Spritmonitor tank (`vehicle:tank`) the entries went to. */
  target = '';
  /** Sent or given-up sessions by BMW start: the Spritmonitor entry id, or null. */
  sent = new Map<number, number | null>();
  /** Unanswered sends by BMW start. */
  attempts = new Map<number, Attempt>();

  /**
   * @param since - Switch-on time in epoch ms.
   * @param salt - Client id salt.
   */
  constructor(since: number, salt: string) {
    this.since = since;
    this.salt = salt;
  }

  /**
   * A fresh log for a vehicle that was just switched on.
   *
   * @param now - Current epoch ms.
   * @returns New log.
   */
  static create(now: number): SentLog {
    return new SentLog(now, crypto.randomBytes(16).toString('hex'));
  }

  /**
   * Restore a log from its JSON state.
   *
   * @param text - Stored JSON.
   * @returns Log, or null when nothing usable was stored.
   */
  static fromJSON(text: unknown): SentLog | null {
    if (typeof text !== 'string' || !text) {
      return null;
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return null;
    }
    if (!data || typeof data !== 'object') {
      return null;
    }
    const since = toNumber(Reflect.get(data, 'since'));
    const salt: unknown = Reflect.get(data, 'salt');
    if (since === null || typeof salt !== 'string' || !/^[0-9a-f]{32}$/.test(salt)) {
      return null;
    }
    const log = new SentLog(since, salt);
    const target: unknown = Reflect.get(data, 'target');
    log.target = typeof target === 'string' ? target : '';
    const sent: unknown = Reflect.get(data, 'sent');
    if (sent && typeof sent === 'object') {
      for (const [key, value] of Object.entries(sent)) {
        const start = toNumber(key);
        if (start !== null) {
          log.sent.set(start, toNumber(value));
        }
      }
    }
    const attempts: unknown = Reflect.get(data, 'attempts');
    if (attempts && typeof attempts === 'object') {
      for (const [key, value] of Object.entries(attempts)) {
        const start = toNumber(key);
        if (start !== null && value && typeof value === 'object') {
          const failures = toNumber(Reflect.get(value, 'failures'));
          log.attempts.set(start, { failures: failures !== null && failures > 0 ? failures : 0, first: Reflect.get(value, 'first') === true });
        }
      }
    }
    return log;
  }

  /**
   * Serialize for the sent-log state.
   *
   * @returns JSON text.
   */
  toJSON(): string {
    return JSON.stringify({
      since: this.since,
      salt: this.salt,
      target: this.target,
      sent: Object.fromEntries(this.sent),
      attempts: Object.fromEntries(this.attempts),
    });
  }

  /**
   * Whether a session was already sent or given up.
   *
   * @param session - BMW session.
   * @returns True when done.
   */
  has(session: ChargeSession): boolean {
    return this.sent.has(session.start);
  }

  /**
   * Record a session as done.
   *
   * @param session - BMW session.
   * @param entryId - Spritmonitor entry id, or null when it was given up.
   */
  note(session: ChargeSession, entryId: number | null): void {
    this.sent.set(session.start, entryId);
    this.attempts.delete(session.start);
    while (this.sent.size > SENT_LOG_SIZE) {
      const oldest = Math.min(...this.sent.keys());
      this.sent.delete(oldest);
    }
  }

  /**
   * Remember an unanswered send.
   *
   * @param session - BMW session.
   * @param failed - The server answered with an error (not silence).
   * @param first - It went as the tank's first entry.
   * @returns The attempt record.
   */
  noteAttempt(session: ChargeSession, failed: boolean, first: boolean): Attempt {
    const attempt = this.attempts.get(session.start) ?? { failures: 0, first };
    if (failed) {
      attempt.failures++;
    }
    this.attempts.set(session.start, attempt);
    return attempt;
  }

  /**
   * Point the log at another Spritmonitor tank: that is another log, and
   * starting it from now keeps old charges from being back-filled into it.
   *
   * @param target - `vehicle:tank`.
   * @param now - Current epoch ms.
   * @returns `same`, `first` (the log had no tank yet) or `changed`.
   */
  retarget(target: string, now: number): 'same' | 'first' | 'changed' {
    if (this.target === target) {
      return 'same';
    }
    const first = this.target === '';
    this.target = target;
    if (first) {
      return 'first';
    }
    this.since = now;
    this.sent.clear();
    this.attempts.clear();
    return 'changed';
  }
}

/**
 * The entry's idempotency key: 32 hex digits, the same on every resend.
 *
 * @param salt - The log's salt.
 * @param vin - Vehicle VIN.
 * @param start - BMW session start (epoch seconds).
 * @returns Client id.
 */
export function clientId(salt: string, vin: string, start: number): string {
  return crypto.createHash('sha256').update(`iobroker.bmw|${salt}|${vin}|${start}`).digest('hex').slice(0, 32);
}

/**
 * The sessions to send now, oldest first.
 *
 * @param sessions - Parsed BMW sessions.
 * @param log - Sent log.
 * @returns Due sessions.
 */
export function dueSessions(sessions: ChargeSession[], log: SentLog): ChargeSession[] {
  return sessions
    .filter(session => session.end !== null && session.end * 1000 > log.since && !log.has(session) && skipReason(session) === null)
    .sort((left, right) => left.start - right.start);
}

// --------------------------------------------------------------------------
// The entry
// --------------------------------------------------------------------------

/** The Spritmonitor tank a vehicle's charges go to. */
export interface Target {
  /** Spritmonitor vehicle id. */
  vehicle: number;
  /** Spritmonitor tank id. */
  tank: number;
  /** "BMW i4 (M-AB 123)" for logs. */
  label: string;
  /** The vehicle's distance unit, `km` or `mi`. */
  tripUnit: string;
  /** Fuel sort of the tank's newest entry (green electricity stays green). */
  fuelsort: number;
  /** Whether the tank has no entry yet. */
  empty: boolean;
}

function formatNumber(value: number, digits: number): string {
  // Shortest form, no trailing zeros: Spritmonitor checks a position with strval(floatval()).
  return String(Number(value.toFixed(digits)));
}

/** A home charge's cost, as the entry carries it. */
export interface EntryPrice {
  /** Price per kWh. */
  perKwh: number;
  /** Spritmonitor currency id. */
  currencyId: number;
}

/**
 * The session's end as Spritmonitor's date (`dd.mm.yyyy`), in the session's time zone.
 *
 * @param epochSeconds - Session end.
 * @param timeZone - IANA time zone, if known.
 * @returns Date text.
 */
export function entryDate(epochSeconds: number, timeZone: string | null): string {
  const moment = new Date(epochSeconds * 1000);
  const format = (zone?: string): string => {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(moment);
    const part = (type: string): string => parts.find(item => item.type === type)?.value ?? '';
    return `${part('day')}.${part('month')}.${part('year')}`;
  };
  if (timeZone) {
    try {
      return format(timeZone);
    } catch {
      // Unknown zone: fall back to the system's.
    }
  }
  return format();
}

/**
 * The form Spritmonitor's `fueling.json` gets for one finished session.
 * Only call it for a session {@link skipReason} lets through.
 *
 * @param session - BMW session.
 * @param options - Entry options.
 * @param options.vin - Vehicle VIN.
 * @param options.salt - The log's salt.
 * @param options.target - Spritmonitor tank.
 * @param options.first - The tank's first entry.
 * @param options.withPercent - Include the charge level (dropped when Spritmonitor refused it).
 * @param options.price - Home tariff, for a home charge only.
 * @param options.location - Send the position, address and operator.
 * @param options.home - The charge happened at home (no operator then).
 * @returns Form fields.
 */
export function chargeEntry(
  session: ChargeSession,
  options: { vin: string; salt: string; target: Target; first: boolean; withPercent?: boolean; price?: EntryPrice | null; location?: boolean; home?: boolean },
): Record<string, string> {
  const { target, first } = options;
  const withPercent = options.withPercent !== false;
  const end = session.end ?? session.start;
  let odometer = session.mileageKm ?? 0;
  if (target.tripUnit === 'mi') {
    odometer /= KM_PER_MILE;
  }

  const entry: Record<string, string> = {
    date: entryDate(end, session.timeZone),
    odometer: String(Math.round(odometer)),
    quantity: formatNumber(session.gridKwh ?? 0, 2),
    quantityunitid: String(QUANTITY_UNIT_KWH),
    fuelsortid: String(target.fuelsort),
    // BMW's figure is what the charger delivered, losses included.
    charge_info: 'source_wallbox',
    clientid: clientId(options.salt, options.vin, session.start),
  };

  const soc = session.socEnd;
  const percent = withPercent && soc !== null && soc >= 1 && soc <= 100 ? formatNumber(soc, 0) : null;
  if (first) {
    entry.type = 'first';
    if (percent) {
      entry.percent = percent;
    }
  } else if (soc !== null && soc >= FULL_AT_PERCENT) {
    entry.type = 'full';
  } else {
    entry.type = 'notfull';
    if (percent) {
      entry.percent = percent;
    }
  }

  if (session.durationS) {
    entry.charging_duration = String(Math.min(DURATION_MAX_MIN, Math.max(1, Math.round(session.durationS / 60))));
  }
  const power = session.peakKw;
  if (power !== null && Number(power.toFixed(1)) >= POWER_KW_RANGE[0] && Number(power.toFixed(1)) <= POWER_KW_RANGE[1]) {
    entry.charging_power = formatNumber(power, 1);
  }

  if (options.price && session.gridKwh !== null) {
    entry.price = (session.gridKwh * options.price.perKwh).toFixed(2);
    entry.currencyid = String(options.price.currencyId);
    // 0 = the total price of the entry.
    entry.pricetype = '0';
  }

  if (options.location) {
    if (session.latitude !== null && session.longitude !== null) {
      entry.position = `${formatNumber(session.latitude, 6)},${formatNumber(session.longitude, 6)}`;
    }
    if (session.address) {
      entry.location = session.address;
    }
    // At home, BMW's candidate charge points are only the public ones nearby.
    if (session.operator && !options.home) {
      entry.stationname = session.operator;
    }
  }
  return entry;
}

// --------------------------------------------------------------------------
// The API
// --------------------------------------------------------------------------

/** Minimal HTTP client interface used by {@link SpritmonitorClient}. */
export interface SpritmonitorHttpClient {
  /** Perform a request; must resolve for every HTTP status. */
  request: (config: {
    method: 'get' | 'post';
    url: string;
    headers: Record<string, string>;
    params?: Record<string, string>;
    data?: string;
    timeout: number;
    validateStatus: () => boolean;
  }) => Promise<{ status: number; data: unknown }>;
}

/** Outcome of adding an entry. */
export interface AddResult {
  /** How the call went. */
  result: CallResult;
  /** Id of the stored entry. */
  entryId?: number | null;
  /** Spritmonitor's messages (form errors, or its refusal of the vehicle). */
  messages?: string[];
  /** HTTP status of an error answer. */
  status?: number;
  /** The form refused the charge level: an electric vehicle without battery capacity. */
  percentRefused?: boolean;
}

function messagesOf(errors: unknown, prefix = ''): string[] {
  if (Array.isArray(errors)) {
    return errors.flatMap(item => messagesOf(item, prefix));
  }
  if (errors && typeof errors === 'object') {
    return Object.entries(errors).flatMap(([key, value]) => messagesOf(value, prefix ? `${prefix}.${key}` : key));
  }
  const text = String(errors).replace(/\s+/g, ' ').trim().slice(0, 200);
  return [prefix ? `${prefix}: ${text}` : text];
}

function namesField(errors: unknown, name: string): boolean {
  return Boolean(
    errors && typeof errors === 'object' && !Array.isArray(errors) && Object.entries(errors).some(([key, value]) => key === name || namesField(value, name)),
  );
}

/** Calls to the Spritmonitor API with one user's token. */
export class SpritmonitorClient {
  httpClient: SpritmonitorHttpClient;

  /**
   * @param httpClient - Injectable HTTP client.
   */
  constructor(httpClient?: SpritmonitorHttpClient) {
    this.httpClient = httpClient ?? axios.create();
  }

  /**
   * One request; never throws.
   *
   * @param token - The user's token.
   * @param path - Path below the API URL.
   * @param options - Query or form.
   * @param options.params - Query parameters.
   * @param options.form - Form fields; makes it a POST.
   * @returns Result and body (the HTTP status for an error answer).
   */
  async call(
    token: string,
    path: string,
    options: { params?: Record<string, string>; form?: Record<string, string> } = {},
  ): Promise<{ result: CallResult; body: unknown }> {
    try {
      const response = await this.httpClient.request({
        method: options.form ? 'post' : 'get',
        url: SPRITMONITOR_API_URL + path,
        headers: {
          'Application-Id': SPRITMONITOR_APP_ID,
          Authorization: `Bearer ${token}`,
          'User-Agent': SPRITMONITOR_USER_AGENT,
          ...(options.form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        },
        params: options.params,
        data: options.form ? new URLSearchParams(options.form).toString() : undefined,
        timeout: REQUEST_TIMEOUT_MS,
        validateStatus: () => true,
      });
      if (response.status === 401) {
        return { result: 'token_refused', body: null };
      }
      if (response.status === 403) {
        return { result: 'app_refused', body: null };
      }
      if (response.status !== 200) {
        return { result: 'unreachable', body: response.status };
      }
      let body = response.data;
      if (typeof body === 'string') {
        try {
          body = JSON.parse(body);
        } catch {
          return { result: 'unreachable', body: null };
        }
      }
      return { result: 'ok', body };
    } catch {
      return { result: 'unreachable', body: null };
    }
  }

  /**
   * Find the electricity tank the charges go to.
   *
   * @param token - The user's token.
   * @param vehicleId - Configured vehicle, or null for the token's only electric vehicle.
   * @returns The target, or the reason there is none.
   */
  async target(token: string, vehicleId: number | null): Promise<{ result: CallResult; target?: Target; message?: string }> {
    const vehicles = await this.call(token, 'vehicles.json');
    if (vehicles.result !== 'ok') {
      return { result: vehicles.result };
    }
    if (!Array.isArray(vehicles.body)) {
      return { result: 'unreachable' };
    }
    const candidates: Target[] = [];
    for (const vehicle of vehicles.body as unknown[]) {
      const id = vehicle && typeof vehicle === 'object' ? toNumber(Reflect.get(vehicle, 'id')) : null;
      if (id === null || (vehicleId !== null && id !== vehicleId)) {
        continue;
      }
      const tanks = await this.call(token, `vehicle/${id}/tanks.json`);
      if (tanks.result !== 'ok') {
        return { result: tanks.result };
      }
      const electric = Array.isArray(tanks.body)
        ? (tanks.body as unknown[]).filter(tank => tank && typeof tank === 'object' && toNumber(Reflect.get(tank, 'fuelsorttype')) === TANKTYPE_ELECTRICITY)
        : [];
      for (const tank of electric) {
        const tankId = toNumber(Reflect.get(tank as object, 'id'));
        if (tankId === null) {
          continue;
        }
        const text = (key: string): string => {
          const value: unknown = Reflect.get(vehicle as object, key);
          return typeof value === 'string' ? value.trim() : '';
        };
        const name = [text('make'), text('model')].filter(Boolean).join(' ') || `#${id}`;
        candidates.push({
          vehicle: id,
          tank: tankId,
          label: text('sign') ? `${name} (${text('sign')})` : name,
          tripUnit: text('tripunit') === 'mi' ? 'mi' : 'km',
          fuelsort: FUELSORT_ELECTRICITY,
          empty: false,
        });
      }
    }

    if (candidates.length === 0) {
      return {
        result: 'no_vehicle',
        message:
          vehicleId === null
            ? 'no Spritmonitor vehicle with an electricity tank on this token'
            : `Spritmonitor vehicle ${vehicleId} is not on this token or has no electricity tank`,
      };
    }
    if (candidates.length > 1 && vehicleId === null) {
      return {
        result: 'no_vehicle',
        message: `the token has several electric vehicles, enter one of their ids: ${candidates.map(item => `${item.vehicle} = ${item.label}`).join(', ')}`,
      };
    }

    const target = candidates[0];
    const newest = await this.call(token, `vehicle/${target.vehicle}/tank/${target.tank}/fuelings.json`, { params: { limit: '1' } });
    if (newest.result !== 'ok') {
      return { result: newest.result };
    }
    if (!Array.isArray(newest.body)) {
      return { result: 'unreachable' };
    }
    target.empty = newest.body.length === 0;
    const last: unknown = newest.body[0];
    const sort = last && typeof last === 'object' ? toNumber(Reflect.get(last, 'fuelsortid')) : null;
    if (sort !== null && ELECTRIC_FUELSORTS.has(sort)) {
      target.fuelsort = sort;
    }
    return { result: 'ok', target };
  }

  /**
   * Spritmonitor's currency ids by code (`{ EUR: 0, CHF: 1, ... }`).
   *
   * @param token - The user's token.
   * @returns Result and the ids.
   */
  async currencies(token: string): Promise<{ result: CallResult; ids?: Map<string, number> }> {
    const response = await this.call(token, 'currencies.json');
    if (response.result !== 'ok') {
      return { result: response.result };
    }
    if (!Array.isArray(response.body)) {
      return { result: 'unreachable' };
    }
    const ids = new Map<string, number>();
    for (const item of response.body as unknown[]) {
      const name = item && typeof item === 'object' ? cleanText(Reflect.get(item, 'name')).toUpperCase() : '';
      const id = item && typeof item === 'object' ? toNumber(Reflect.get(item, 'id')) : null;
      if (name && id !== null) {
        ids.set(name, id);
      }
    }
    return { result: 'ok', ids };
  }

  /**
   * File one entry. A repeat of the same `clientid` updates the stored entry.
   *
   * @param token - The user's token.
   * @param target - Spritmonitor tank.
   * @param entry - Form fields from {@link chargeEntry}.
   * @returns Outcome.
   */
  async add(token: string, target: Target, entry: Record<string, string>): Promise<AddResult> {
    const response = await this.call(token, `vehicle/${target.vehicle}/tank/${target.tank}/fueling.json`, { form: entry });
    if (response.result !== 'ok') {
      return { result: response.result, status: typeof response.body === 'number' ? response.body : undefined };
    }
    const body = response.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { result: 'unreachable' };
    }
    if (toNumber(Reflect.get(body, 'errors'))) {
      const errors: unknown = Reflect.get(body, 'errormessages');
      if (!errors || typeof errors !== 'object' || Array.isArray(errors)) {
        // The form's messages come per field; a plain list is the API's own
        // refusal of the vehicle or tank ("Invalid vehicle", "No permission").
        return { result: 'no_vehicle', messages: messagesOf(errors) };
      }
      return { result: 'invalid', messages: messagesOf(errors), percentRefused: namesField(errors, 'percent') };
    }
    return { result: 'ok', entryId: toNumber(Reflect.get(body, 'id')) };
  }
}

// --------------------------------------------------------------------------
// The service
// --------------------------------------------------------------------------

/** Options for {@link SpritmonitorService}. */
export interface SpritmonitorServiceOptions {
  /** Whether sending is enabled. */
  enabled: boolean;
  /** The configuration table. */
  vehicles: unknown;
  /** ioBroker's own location, where home charges happen. */
  home?: HomeLocation | null;
  /** Currency of the home prices (ISO code, as Spritmonitor names it). */
  currency?: string;
  /** Fetch BMW's charging history; null when the call failed. */
  fetchHistory: (vin: string, from: Date, to: Date) => Promise<unknown[] | null>;
  /** CarData calls left in the rolling day, and whether REST calls are paused. */
  quota: () => { remaining: number; blocked: boolean };
  /** Read a vehicle's stored sent log. */
  loadLog: (vin: string) => Promise<string | null>;
  /** Store a vehicle's sent log. */
  saveLog: (vin: string, json: string) => Promise<void>;
  /** Status callback. */
  onStatus?: (vin: string, event: SpritmonitorStatusEvent) => void | Promise<void>;
  /** Log callback. */
  log?: { info: (message: string) => void; warn: (message: string) => void; debug: (message: string) => void };
  /** Injectable API client. */
  client?: SpritmonitorClient;
  /** Clock in epoch milliseconds. */
  now?: () => number;
  /** Timer function; the returned handle is passed back to `clearTimeoutFn`. */
  setTimeoutFn?: (callback: () => void, delay: number) => unknown;
  /** Timer cleanup function. */
  clearTimeoutFn?: (timer: unknown) => void;
}

/** Why a history fetch runs. */
interface FetchReason {
  /** The cable came out after a plug-in in which the car charged. */
  expectCharge: boolean;
  /** Plug-in start (epoch ms), if seen. */
  pluggedAt: number | null;
  /** Unplug time (epoch ms). */
  unpluggedAt: number;
  /** Retries already made for this unplug. */
  retry: number;
  /** Started by the user (`checkNow`): runs on a low quota too. */
  manual: boolean;
}

/** Per-vehicle runtime state. */
interface VehicleRun {
  config: SpritmonitorVehicleConfig;
  log: SentLog | null;
  plug: 'connected' | 'disconnected' | null;
  /** Time of the plug reading applied last; an older one (a stale API refresh) is ignored. */
  plugReadAt: number | null;
  pluggedAt: number | null;
  charged: boolean;
  pending: Map<number, ChargeSession>;
  /** Charges sent without their level after Spritmonitor refused it. */
  noPercent: Set<number>;
  pausedUntil: number;
  priceWarned: boolean;
  fetchTimer: unknown;
  sendTimer: unknown;
  busy: Promise<void> | null;
  percentWarned: boolean;
}

/**
 * Read one stream value as an upper-case string.
 *
 * @param data - BMW telematic payload.
 * @param keys - Candidate keys, best first.
 * @returns Value and its timestamp, or null.
 */
function readStreamText(data: unknown, keys: string[]): { value: string; at: number | null } | null {
  if (!data || typeof data !== 'object') {
    return null;
  }
  for (const key of keys) {
    const entry: unknown = Reflect.get(data, key);
    const value: unknown = entry && typeof entry === 'object' ? Reflect.get(entry, 'value') : undefined;
    if (typeof value === 'string' && value.trim() && !['INVALID', '-NA-', 'UNKNOWN'].includes(value.trim().toUpperCase())) {
      const at = Date.parse(Reflect.get(entry as object, 'timestamp') as string);
      return { value: value.trim().toUpperCase(), at: Number.isFinite(at) ? at : null };
    }
  }
  return null;
}

/**
 * Classify the plug state of a stream payload.
 *
 * @param data - BMW telematic payload.
 * @returns Plug state and its time, or null when the payload has none.
 */
export function readPlugState(data: unknown): { plug: 'connected' | 'disconnected'; at: number | null } | null {
  const entry = readStreamText(data, BMW_PLUG_KEYS);
  if (!entry) {
    return null;
  }
  if (entry.value === 'CONNECTED') {
    return { plug: 'connected', at: entry.at };
  }
  if (entry.value === 'DISCONNECTED') {
    return { plug: 'disconnected', at: entry.at };
  }
  return null;
}

/**
 * Whether a stream payload says the battery is charging.
 *
 * @param data - BMW telematic payload.
 * @returns The reading's time when it says charging, otherwise null.
 */
export function readCharging(data: unknown): { at: number | null } | null {
  const entry = readStreamText(data, BMW_CHARGING_KEYS);
  return entry !== null && ['CHARGING', 'CHARGINGACTIVE', 'CHARGING_ACTIVE'].includes(entry.value) ? { at: entry.at } : null;
}

/** Watches the plug, fetches BMW's history after an unplug and files the charges. */
export class SpritmonitorService {
  enabled: boolean;
  runs = new Map<string, VehicleRun>();
  client: SpritmonitorClient;
  options: SpritmonitorServiceOptions;
  now: () => number;
  setTimeoutFn: (callback: () => void, delay: number) => unknown;
  clearTimeoutFn: (timer: unknown) => void;
  stopped = false;

  /**
   * @param options - Service options.
   */
  constructor(options: SpritmonitorServiceOptions) {
    this.options = options;
    this.enabled = options.enabled === true;
    this.client = options.client ?? new SpritmonitorClient();
    this.now = options.now ?? Date.now;
    this.setTimeoutFn = options.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = options.clearTimeoutFn ?? (timer => clearTimeout(timer as NodeJS.Timeout));
    if (this.enabled) {
      for (const [vin, config] of normalizeSpritmonitorVehicles(options.vehicles)) {
        this.runs.set(vin, {
          config,
          log: null,
          plug: null,
          plugReadAt: null,
          pluggedAt: null,
          charged: false,
          pending: new Map(),
          noPercent: new Set(),
          pausedUntil: 0,
          priceWarned: false,
          fetchTimer: null,
          sendTimer: null,
          busy: null,
          percentWarned: false,
        });
      }
    }
  }

  /**
   * Whether a VIN's charges are sent.
   *
   * @param vin - Vehicle VIN.
   * @returns True when configured.
   */
  hasVehicle(vin: string): boolean {
    return this.runs.has(normalizeVin(vin));
  }

  /**
   * Configured VINs.
   *
   * @returns VIN list.
   */
  getConfiguredVins(): string[] {
    return [...this.runs.keys()];
  }

  /**
   * Load or create each vehicle's sent log. A new log starts now: no back-filling.
   */
  async start(): Promise<void> {
    for (const [vin, run] of this.runs) {
      run.log = SentLog.fromJSON(await this.options.loadLog(vin));
      if (!run.log) {
        run.log = SentLog.create(this.now());
        await this.saveLog(vin, run);
        this.options.log?.info(`Spritmonitor: charges of ${vin} ending from now on will be sent`);
      }
    }
  }

  /**
   * Seed the plug state from the stored stream states after a restart, so an
   * unplug that comes in as the first stream message is still seen.
   *
   * @param vin - Vehicle VIN.
   * @param data - Stored stream values in the payload format.
   */
  seedPlug(vin: string, data: unknown): void {
    const run = this.runs.get(normalizeVin(vin));
    const plug = readPlugState(data);
    if (run && plug && run.plug === null) {
      run.plug = plug.plug;
      run.plugReadAt = plug.at;
      run.pluggedAt = plug.plug === 'connected' ? plug.at : null;
      // Unknown whether it charged before the restart: expect a charge, retries are cheap.
      run.charged = plug.plug === 'connected';
    }
  }

  /**
   * Look at a stream payload for the plug and the charging state.
   *
   * @param vin - Vehicle VIN.
   * @param data - Raw BMW telematic data.
   */
  handleTelemetry(vin: string, data: unknown): void {
    const normalizedVin = normalizeVin(vin);
    const run = this.runs.get(normalizedVin);
    if (!run || this.stopped) {
      return;
    }
    let plug = readPlugState(data);
    if (plug && plug.at !== null && run.plugReadAt !== null && plug.at < run.plugReadAt) {
      plug = null;
    } else if (plug && plug.at !== null) {
      run.plugReadAt = plug.at;
    }
    if (plug?.plug === 'connected' && run.plug !== 'connected') {
      run.plug = 'connected';
      run.pluggedAt = plug.at ?? this.now();
      run.charged = false;
    }
    const charging = readCharging(data);
    if (charging && run.plug === 'connected' && (charging.at === null || run.pluggedAt === null || charging.at >= run.pluggedAt)) {
      // Only a reading from this plug-in: a periodic API refresh can carry an old one.
      run.charged = true;
    }
    if (plug?.plug === 'disconnected') {
      const wasConnected = run.plug === 'connected';
      run.plug = 'disconnected';
      if (wasConnected) {
        this.options.log?.debug(`Spritmonitor: ${normalizedVin} unplugged, asking BMW for the charge in ${FETCH_DELAY_MS / 60000} minutes`);
        this.scheduleFetch(
          normalizedVin,
          { expectCharge: run.charged, pluggedAt: run.pluggedAt, unpluggedAt: plug.at ?? this.now(), retry: 0, manual: false },
          FETCH_DELAY_MS,
        );
      }
      run.pluggedAt = null;
      run.charged = false;
    }
  }

  /**
   * Fetch BMW's history now and send what is due (the `checkNow` button).
   *
   * @param vin - Vehicle VIN.
   * @returns False when the VIN is not configured.
   */
  checkNow(vin: string): boolean {
    const normalizedVin = normalizeVin(vin);
    if (!this.runs.has(normalizedVin) || this.stopped) {
      return false;
    }
    // Not through scheduleFetch: that would cancel a retry still waiting for the last charge.
    void this.exclusive(normalizedVin, () =>
      this.fetch(normalizedVin, { expectCharge: false, pluggedAt: null, unpluggedAt: this.now(), retry: 0, manual: true }),
    );
    return true;
  }

  /** Stop all timers. */
  stop(): void {
    this.stopped = true;
    for (const run of this.runs.values()) {
      if (run.fetchTimer !== null) {
        this.clearTimeoutFn(run.fetchTimer);
        run.fetchTimer = null;
      }
      if (run.sendTimer !== null) {
        this.clearTimeoutFn(run.sendTimer);
        run.sendTimer = null;
      }
    }
  }

  /**
   * @param vin - Normalized VIN.
   * @param reason - Why the fetch runs.
   * @param delay - Delay in ms.
   */
  scheduleFetch(vin: string, reason: FetchReason, delay: number): void {
    const run = this.runs.get(vin);
    if (!run || this.stopped) {
      return;
    }
    if (run.fetchTimer !== null) {
      this.clearTimeoutFn(run.fetchTimer);
    }
    run.fetchTimer = this.setTimeoutFn(() => {
      run.fetchTimer = null;
      void this.exclusive(vin, () => this.fetch(vin, reason));
    }, delay);
  }

  /**
   * @param vin - Normalized VIN.
   * @param delay - Delay in ms.
   */
  scheduleSend(vin: string, delay: number): void {
    const run = this.runs.get(vin);
    if (!run || this.stopped || run.sendTimer !== null) {
      return;
    }
    run.sendTimer = this.setTimeoutFn(() => {
      run.sendTimer = null;
      void this.exclusive(vin, () => this.send(vin));
    }, delay);
  }

  /**
   * Run one task per vehicle at a time.
   *
   * @param vin - Normalized VIN.
   * @param task - Task.
   */
  async exclusive(vin: string, task: () => Promise<void>): Promise<void> {
    const run = this.runs.get(vin);
    if (!run) {
      return;
    }
    while (run.busy) {
      await run.busy;
    }
    if (this.stopped) {
      return;
    }
    run.busy = task()
      .catch(error => this.options.log?.warn(`Spritmonitor: ${vin} failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        run.busy = null;
      });
    await run.busy;
  }

  /**
   * Ask BMW for the history and send what is due.
   *
   * @param vin - Normalized VIN.
   * @param reason - Why the fetch runs.
   */
  async fetch(vin: string, reason: FetchReason): Promise<void> {
    const run = this.runs.get(vin);
    if (!run?.log) {
      return;
    }
    const quota = this.options.quota();
    const reserve = reason.manual || reason.retry === 0 ? 1 : QUOTA_RESERVE;
    if (quota.blocked || quota.remaining < reserve) {
      this.options.log?.debug(`Spritmonitor: BMW quota low (${quota.remaining} left${quota.blocked ? ', paused' : ''}), charging history for ${vin} waits`);
      this.retryFetch(vin, reason, 'BMW CarData quota low');
      return;
    }

    const now = this.now();
    // An hour before the switch-on, so a charge ending just after it is in the window;
    // never further back than BMW keeps its history.
    const from = new Date(Math.max(run.log.since - 60 * 60 * 1000, now - HISTORY_WINDOW_MS + 60 * 1000));
    const raw = await this.options.fetchHistory(vin, from, new Date(now));
    if (raw === null) {
      this.retryFetch(vin, reason, 'BMW charging history unavailable');
      return;
    }
    const sessions = raw.map(parseChargeSession).filter((session): session is ChargeSession => session !== null);
    for (const session of dueSessions(sessions, run.log)) {
      run.pending.set(session.start, session);
    }

    if (reason.expectCharge) {
      const after = (reason.pluggedAt ?? reason.unpluggedAt - 24 * 60 * 60 * 1000) / 1000;
      const found = sessions.some(session => session.end !== null && session.end >= after);
      if (!found) {
        this.retryFetch(vin, reason, null);
      }
    }
    if (run.pending.size === 0) {
      this.options.log?.debug(`Spritmonitor: no new charge of ${vin} in BMW's history`);
      return;
    }
    await this.send(vin);
  }

  /**
   * Ask BMW again later, a limited number of times.
   *
   * @param vin - Normalized VIN.
   * @param reason - The fetch that found nothing.
   * @param problem - Why, when it was not just a missing charge.
   */
  retryFetch(vin: string, reason: FetchReason, problem: string | null): void {
    if (reason.retry >= FETCH_RETRY_DELAYS_MS.length) {
      this.options.log?.info(
        problem
          ? `Spritmonitor: gave up asking BMW for the last charge of ${vin}: ${problem}`
          : `Spritmonitor: BMW's history has no charge for the last plug-in of ${vin}`,
      );
      return;
    }
    const delay = FETCH_RETRY_DELAYS_MS[reason.retry];
    this.options.log?.debug(`Spritmonitor: ${problem ?? 'charge not in BMW history yet'} for ${vin}, asking again in ${Math.round(delay / 60000)} minutes`);
    this.scheduleFetch(vin, { ...reason, retry: reason.retry + 1 }, delay);
  }

  /**
   * Send the pending charges of a vehicle, oldest first.
   *
   * @param vin - Normalized VIN.
   */
  async send(vin: string): Promise<void> {
    const run = this.runs.get(vin);
    const log = run?.log;
    if (!run || !log || run.pending.size === 0) {
      return;
    }
    const now = this.now();
    if (run.pausedUntil > now) {
      this.scheduleSend(vin, run.pausedUntil - now);
      return;
    }

    const found = await this.client.target(run.config.token, run.config.vehicle);
    if (found.result !== 'ok' || !found.target) {
      this.refused(vin, run, found.result, found.message);
      return;
    }
    const target = found.target;
    const retargeted = log.retarget(`${target.vehicle}:${target.tank}`, now);
    if (retargeted !== 'same') {
      this.options.log?.info(`Spritmonitor: charges of ${vin} go to ${target.label} (vehicle ${target.vehicle}, tank ${target.tank})`);
      await this.saveLog(vin, run);
      if (retargeted === 'changed') {
        // Another tank: only charges from now on go there.
        run.pending.clear();
        return;
      }
    }

    const home = this.options.home ?? null;
    let price: EntryPrice | null = null;
    if (run.config.homePrice !== null && home && [...run.pending.values()].some(session => isHomeCharge(session, home))) {
      const code = (this.options.currency ?? 'EUR').trim().toUpperCase() || 'EUR';
      const currencies = await this.client.currencies(run.config.token);
      if (currencies.result !== 'ok' || !currencies.ids) {
        // A priced charge waits rather than go without its price.
        this.refused(vin, run, currencies.result);
        return;
      }
      const currencyId = currencies.ids.get(code);
      if (currencyId === undefined) {
        if (!run.priceWarned) {
          run.priceWarned = true;
          this.options.log?.warn(`Spritmonitor does not know the currency ${code}; home charges of ${vin} are sent without a price`);
        }
      } else {
        price = { perKwh: run.config.homePrice, currencyId };
      }
    }

    let empty = target.empty;
    for (const session of [...run.pending.values()].sort((left, right) => left.start - right.start)) {
      if (log.has(session)) {
        run.pending.delete(session.start);
        continue;
      }
      const earlier = log.attempts.get(session.start);
      const first = earlier ? earlier.first : empty;
      const atHome = isHomeCharge(session, home);
      const extras = { price: atHome ? price : null, location: run.config.sendLocation, home: atHome };
      let entry = chargeEntry(session, { vin, salt: log.salt, target, first, withPercent: !run.noPercent.has(session.start), ...extras });
      let added = await this.client.add(run.config.token, target, entry);
      if (added.result === 'invalid' && added.percentRefused && entry.percent) {
        // A battery-electric Spritmonitor vehicle without its battery capacity
        // refuses any charge level. File the charge without it rather than lose it.
        if (!run.percentWarned) {
          run.percentWarned = true;
          this.options.log?.warn(
            `Spritmonitor refused the charge level for ${target.label}: enter its battery capacity on spritmonitor.de (My account → Edit vehicle). Charges are sent without the level until then.`,
          );
        }
        run.noPercent.add(session.start);
        entry = chargeEntry(session, { vin, salt: log.salt, target, first, withPercent: false, ...extras });
        added = await this.client.add(run.config.token, target, entry);
      }

      if (added.result === 'ok') {
        log.note(session, added.entryId ?? null);
        run.pending.delete(session.start);
        run.noPercent.delete(session.start);
        empty = false;
        await this.saveLog(vin, run);
        this.options.log?.info(
          `Spritmonitor: filed the charge of ${vin} ending ${entry.date} (${entry.quantity} kWh${entry.percent ? `, ${entry.percent} %` : entry.type === 'full' ? ', full' : ''}${entry.price ? `, ${entry.price} at home` : ''}) in ${target.label}`,
        );
        this.emit(vin, { status: 'ok', entryId: added.entryId ?? undefined, sessionStart: session.start });
        continue;
      }
      if (added.result === 'invalid') {
        // The values are refused; sending them again would not change that.
        log.note(session, null);
        run.pending.delete(session.start);
        await this.saveLog(vin, run);
        const message = `Spritmonitor refused the charge of ${entry.date}: ${(added.messages ?? []).join('; ') || 'invalid entry'}`;
        this.options.log?.warn(`${message} (${vin})`);
        this.emit(vin, { status: 'error', message, sessionStart: session.start });
        continue;
      }
      if (added.result === 'unreachable') {
        const attempt = log.noteAttempt(session, added.status !== undefined, first);
        if (attempt.failures >= MAX_SERVER_FAILURES) {
          log.note(session, null);
          run.pending.delete(session.start);
          await this.saveLog(vin, run);
          const message = `gave up the charge of ${entry.date} after ${attempt.failures} server errors (HTTP ${added.status})`;
          this.options.log?.warn(`Spritmonitor: ${message} (${vin})`);
          this.emit(vin, { status: 'error', message, sessionStart: session.start });
          continue;
        }
        await this.saveLog(vin, run);
        const message = added.status !== undefined ? `Spritmonitor answered HTTP ${added.status}` : 'Spritmonitor not reachable';
        this.options.log?.debug(`Spritmonitor: ${message} for ${vin}, retrying in ${SEND_RETRY_MS / 60000} minutes`);
        this.emit(vin, { status: 'waiting', message });
        this.scheduleSend(vin, SEND_RETRY_MS);
        return;
      }
      // Token, application or vehicle refused: no other charge would fare better.
      this.refused(vin, run, added.result, (added.messages ?? []).join('; ') || undefined);
      return;
    }
  }

  /**
   * Spritmonitor refused the token, the application or the vehicle, or did not answer.
   *
   * @param vin - Normalized VIN.
   * @param run - Vehicle state.
   * @param result - Call result.
   * @param detail - Spritmonitor's message, if any.
   */
  refused(vin: string, run: VehicleRun, result: CallResult, detail?: string): void {
    if (result === 'unreachable') {
      this.emit(vin, { status: 'waiting', message: 'Spritmonitor not reachable' });
      this.scheduleSend(vin, SEND_RETRY_MS);
      return;
    }
    let status: SpritmonitorStatus;
    let message: string;
    if (result === 'token_refused') {
      status = 'token_refused';
      message = 'Spritmonitor refused the API token; create a new one on spritmonitor.de (Change password → API Access Tokens)';
    } else if (result === 'app_refused') {
      status = 'app_refused';
      message = "Spritmonitor refused this adapter's application id; update the adapter";
    } else {
      status = 'no_vehicle';
      message = `Spritmonitor vehicle not usable: ${detail ?? 'unknown vehicle'}`;
    }
    run.pausedUntil = this.now() + PAUSE_MS;
    this.options.log?.warn(`${message} (${vin}); charges wait`);
    this.emit(vin, { status, message });
    this.scheduleSend(vin, PAUSE_MS);
  }

  /**
   * @param vin - Normalized VIN.
   * @param run - Vehicle state.
   */
  async saveLog(vin: string, run: VehicleRun): Promise<void> {
    if (!run.log) {
      return;
    }
    try {
      await this.options.saveLog(vin, run.log.toJSON());
    } catch (error) {
      this.options.log?.warn(`Spritmonitor: could not store the sent log of ${vin}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Emit status without letting state-writing failures affect sending.
   *
   * @param vin - Vehicle VIN.
   * @param event - Status event.
   */
  emit(vin: string, event: SpritmonitorStatusEvent): void {
    if (!this.options.onStatus || this.stopped) {
      return;
    }
    try {
      const result = this.options.onStatus(vin, event);
      if (result && typeof result.catch === 'function') {
        result.catch(() => undefined);
      }
    } catch {
      // Status reporting is isolated from sending.
    }
  }
}
