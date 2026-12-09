"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.SpritmonitorService = exports.SpritmonitorClient = exports.SentLog = exports.MAX_SERVER_FAILURES = exports.PAUSE_MS = exports.SEND_RETRY_MS = exports.QUOTA_RESERVE = exports.FETCH_RETRY_DELAYS_MS = exports.FETCH_DELAY_MS = exports.HOME_RADIUS_M = exports.FULL_AT_PERCENT = exports.QUANTITY_UNIT_KWH = exports.FUELSORT_GREEN_ELECTRICITY = exports.FUELSORT_ELECTRICITY = exports.TANKTYPE_ELECTRICITY = exports.BMW_CHARGING_KEYS = exports.BMW_PLUG_KEYS = exports.SPRITMONITOR_USER_AGENT = exports.SPRITMONITOR_APP_ID = exports.SPRITMONITOR_API_URL = void 0;
exports.parsePrice = parsePrice;
exports.normalizeVin = normalizeVin;
exports.parseVehicleId = parseVehicleId;
exports.normalizeSpritmonitorVehicles = normalizeSpritmonitorVehicles;
exports.distanceM = distanceM;
exports.isHomeCharge = isHomeCharge;
exports.parseChargeSession = parseChargeSession;
exports.skipReason = skipReason;
exports.clientId = clientId;
exports.dueSessions = dueSessions;
exports.entryDate = entryDate;
exports.chargeEntry = chargeEntry;
exports.readPlugState = readPlugState;
exports.readCharging = readCharging;
const axios_1 = __importDefault(require("axios"));
const crypto = __importStar(require("node:crypto"));
exports.SPRITMONITOR_API_URL = 'https://api.spritmonitor.de/v1/';
exports.SPRITMONITOR_APP_ID = '83bcf0e9fa3c4174b5ccddeda337439c';
exports.SPRITMONITOR_USER_AGENT = 'ioBroker.bmw (https://github.com/TA2k/ioBroker.bmw)';
exports.BMW_PLUG_KEYS = ['vehicle.body.chargingPort.combinedStatus', 'vehicle.body.chargingPort.status', 'vehicle.body.chargingPort.statusClearText'];
exports.BMW_CHARGING_KEYS = ['vehicle.drivetrain.electricEngine.charging.hvStatus', 'vehicle.drivetrain.electricEngine.charging.status'];
exports.TANKTYPE_ELECTRICITY = 5;
exports.FUELSORT_ELECTRICITY = 19;
exports.FUELSORT_GREEN_ELECTRICITY = 24;
const ELECTRIC_FUELSORTS = new Set([exports.FUELSORT_ELECTRICITY, exports.FUELSORT_GREEN_ELECTRICITY]);
exports.QUANTITY_UNIT_KWH = 5;
const KM_PER_MILE = 1.609344;
exports.FULL_AT_PERCENT = 99.5;
const POWER_KW_RANGE = [1, 1000];
const DURATION_MAX_MIN = 60000;
const TEXT_MAX = 50;
exports.HOME_RADIUS_M = 200;
exports.FETCH_DELAY_MS = 5 * 60 * 1000;
exports.FETCH_RETRY_DELAYS_MS = [30 * 60 * 1000, 2 * 60 * 60 * 1000, 6 * 60 * 60 * 1000, 24 * 60 * 60 * 1000];
const HISTORY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
exports.QUOTA_RESERVE = 10;
exports.SEND_RETRY_MS = 60 * 60 * 1000;
exports.PAUSE_MS = 6 * 60 * 60 * 1000;
exports.MAX_SERVER_FAILURES = 3;
const SENT_LOG_SIZE = 200;
const REQUEST_TIMEOUT_MS = 20 * 1000;
function parsePrice(value) {
    const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim().replace(',', '.') : '';
    if (!/^\d+(\.\d+)?$/.test(text)) {
        return null;
    }
    const price = Number(text);
    return price > 0 && price < 100 ? price : null;
}
function normalizeVin(vin) {
    return typeof vin === 'string' ? vin.trim().toUpperCase() : '';
}
function parseVehicleId(value) {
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
function normalizeSpritmonitorVehicles(rows) {
    const vehicles = new Map();
    if (!Array.isArray(rows)) {
        return vehicles;
    }
    for (const row of rows) {
        if (!row || typeof row !== 'object' || Reflect.get(row, 'enabled') === false) {
            continue;
        }
        const vin = normalizeVin(Reflect.get(row, 'vin'));
        const tokenValue = Reflect.get(row, 'token');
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
function cleanText(value) {
    return typeof value === 'string'
        ? value
            .replace(/[\u{10000}-\u{10FFFF}]/gu, '')
            .replace(/\s+/g, ' ')
            .trim()
        : '';
}
function shortAddress(location) {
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
function operatorOf(point) {
    const matches = point && typeof point === 'object' ? Reflect.get(point, 'potentialChargingPointMatches') : null;
    if (!Array.isArray(matches)) {
        return null;
    }
    const names = new Set(matches.map(match => (match && typeof match === 'object' ? cleanText(Reflect.get(match, 'providerName')) : '')).filter(Boolean));
    return names.size === 1 ? [...[...names][0]].slice(0, TEXT_MAX).join('') : null;
}
function distanceM(lat1, lon1, lat2, lon2) {
    const rad = Math.PI / 180;
    const a = Math.sin(((lat2 - lat1) * rad) / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
    return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(a)));
}
function isHomeCharge(session, home) {
    if (!home || session.latitude === null || session.longitude === null) {
        return false;
    }
    return distanceM(home.latitude, home.longitude, session.latitude, session.longitude) <= exports.HOME_RADIUS_M;
}
function toNumber(value) {
    if (typeof value === 'boolean' || value === null || value === undefined || value === '') {
        return null;
    }
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}
function parseChargeSession(raw) {
    if (!raw || typeof raw !== 'object') {
        return null;
    }
    const get = (key) => Reflect.get(raw, key);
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
    let peakKw = null;
    const blocks = get('chargingBlocks');
    if (Array.isArray(blocks)) {
        for (const block of blocks) {
            const kw = block && typeof block === 'object' ? toNumber(Reflect.get(block, 'averagePowerGridKw')) : null;
            if (kw !== null && (peakKw === null || kw > peakKw)) {
                peakKw = kw;
            }
        }
    }
    const duration = toNumber(get('totalChargingDurationSec'));
    const timeZone = get('timeZone');
    const location = get('chargingLocation');
    const coordinate = (key) => (location && typeof location === 'object' ? toNumber(Reflect.get(location, key)) : null);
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
function skipReason(session) {
    if (session.end === null) {
        return 'open';
    }
    if (session.gridKwh === null || Math.round(session.gridKwh * 100) <= 0) {
        return 'no energy';
    }
    if (session.mileageKm === null || session.mileageKm <= 0) {
        return 'no odometer';
    }
    return null;
}
class SentLog {
    since;
    salt;
    target = '';
    sent = new Map();
    attempts = new Map();
    constructor(since, salt) {
        this.since = since;
        this.salt = salt;
    }
    static create(now) {
        return new SentLog(now, crypto.randomBytes(16).toString('hex'));
    }
    static fromJSON(text) {
        if (typeof text !== 'string' || !text) {
            return null;
        }
        let data;
        try {
            data = JSON.parse(text);
        }
        catch {
            return null;
        }
        if (!data || typeof data !== 'object') {
            return null;
        }
        const since = toNumber(Reflect.get(data, 'since'));
        const salt = Reflect.get(data, 'salt');
        if (since === null || typeof salt !== 'string' || !/^[0-9a-f]{32}$/.test(salt)) {
            return null;
        }
        const log = new SentLog(since, salt);
        const target = Reflect.get(data, 'target');
        log.target = typeof target === 'string' ? target : '';
        const sent = Reflect.get(data, 'sent');
        if (sent && typeof sent === 'object') {
            for (const [key, value] of Object.entries(sent)) {
                const start = toNumber(key);
                if (start !== null) {
                    log.sent.set(start, toNumber(value));
                }
            }
        }
        const attempts = Reflect.get(data, 'attempts');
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
    toJSON() {
        return JSON.stringify({
            since: this.since,
            salt: this.salt,
            target: this.target,
            sent: Object.fromEntries(this.sent),
            attempts: Object.fromEntries(this.attempts),
        });
    }
    has(session) {
        return this.sent.has(session.start);
    }
    note(session, entryId) {
        this.sent.set(session.start, entryId);
        this.attempts.delete(session.start);
        while (this.sent.size > SENT_LOG_SIZE) {
            const oldest = Math.min(...this.sent.keys());
            this.sent.delete(oldest);
        }
    }
    noteAttempt(session, failed, first) {
        const attempt = this.attempts.get(session.start) ?? { failures: 0, first };
        if (failed) {
            attempt.failures++;
        }
        this.attempts.set(session.start, attempt);
        return attempt;
    }
    retarget(target, now) {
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
exports.SentLog = SentLog;
function clientId(salt, vin, start) {
    return crypto.createHash('sha256').update(`iobroker.bmw|${salt}|${vin}|${start}`).digest('hex').slice(0, 32);
}
function dueSessions(sessions, log) {
    return sessions
        .filter(session => session.end !== null && session.end * 1000 > log.since && !log.has(session) && skipReason(session) === null)
        .sort((left, right) => left.start - right.start);
}
function formatNumber(value, digits) {
    return String(Number(value.toFixed(digits)));
}
function entryDate(epochSeconds, timeZone) {
    const moment = new Date(epochSeconds * 1000);
    const format = (zone) => {
        const parts = new Intl.DateTimeFormat('en-GB', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(moment);
        const part = (type) => parts.find(item => item.type === type)?.value ?? '';
        return `${part('day')}.${part('month')}.${part('year')}`;
    };
    if (timeZone) {
        try {
            return format(timeZone);
        }
        catch {
        }
    }
    return format();
}
function chargeEntry(session, options) {
    const { target, first } = options;
    const withPercent = options.withPercent !== false;
    const end = session.end ?? session.start;
    let odometer = session.mileageKm ?? 0;
    if (target.tripUnit === 'mi') {
        odometer /= KM_PER_MILE;
    }
    const entry = {
        date: entryDate(end, session.timeZone),
        odometer: String(Math.round(odometer)),
        quantity: formatNumber(session.gridKwh ?? 0, 2),
        quantityunitid: String(exports.QUANTITY_UNIT_KWH),
        fuelsortid: String(target.fuelsort),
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
    }
    else if (soc !== null && soc >= exports.FULL_AT_PERCENT) {
        entry.type = 'full';
    }
    else {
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
        entry.pricetype = '0';
    }
    if (options.location) {
        if (session.latitude !== null && session.longitude !== null) {
            entry.position = `${formatNumber(session.latitude, 6)},${formatNumber(session.longitude, 6)}`;
        }
        if (session.address) {
            entry.location = session.address;
        }
        if (session.operator && !options.home) {
            entry.stationname = session.operator;
        }
    }
    return entry;
}
function messagesOf(errors, prefix = '') {
    if (Array.isArray(errors)) {
        return errors.flatMap(item => messagesOf(item, prefix));
    }
    if (errors && typeof errors === 'object') {
        return Object.entries(errors).flatMap(([key, value]) => messagesOf(value, prefix ? `${prefix}.${key}` : key));
    }
    const text = String(errors).replace(/\s+/g, ' ').trim().slice(0, 200);
    return [prefix ? `${prefix}: ${text}` : text];
}
function namesField(errors, name) {
    return Boolean(errors && typeof errors === 'object' && !Array.isArray(errors) && Object.entries(errors).some(([key, value]) => key === name || namesField(value, name)));
}
class SpritmonitorClient {
    httpClient;
    constructor(httpClient) {
        this.httpClient = httpClient ?? axios_1.default.create();
    }
    async call(token, path, options = {}) {
        try {
            const response = await this.httpClient.request({
                method: options.form ? 'post' : 'get',
                url: exports.SPRITMONITOR_API_URL + path,
                headers: {
                    'Application-Id': exports.SPRITMONITOR_APP_ID,
                    Authorization: `Bearer ${token}`,
                    'User-Agent': exports.SPRITMONITOR_USER_AGENT,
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
                }
                catch {
                    return { result: 'unreachable', body: null };
                }
            }
            return { result: 'ok', body };
        }
        catch {
            return { result: 'unreachable', body: null };
        }
    }
    async target(token, vehicleId) {
        const vehicles = await this.call(token, 'vehicles.json');
        if (vehicles.result !== 'ok') {
            return { result: vehicles.result };
        }
        if (!Array.isArray(vehicles.body)) {
            return { result: 'unreachable' };
        }
        const candidates = [];
        for (const vehicle of vehicles.body) {
            const id = vehicle && typeof vehicle === 'object' ? toNumber(Reflect.get(vehicle, 'id')) : null;
            if (id === null || (vehicleId !== null && id !== vehicleId)) {
                continue;
            }
            const tanks = await this.call(token, `vehicle/${id}/tanks.json`);
            if (tanks.result !== 'ok') {
                return { result: tanks.result };
            }
            const electric = Array.isArray(tanks.body)
                ? tanks.body.filter(tank => tank && typeof tank === 'object' && toNumber(Reflect.get(tank, 'fuelsorttype')) === exports.TANKTYPE_ELECTRICITY)
                : [];
            for (const tank of electric) {
                const tankId = toNumber(Reflect.get(tank, 'id'));
                if (tankId === null) {
                    continue;
                }
                const text = (key) => {
                    const value = Reflect.get(vehicle, key);
                    return typeof value === 'string' ? value.trim() : '';
                };
                const name = [text('make'), text('model')].filter(Boolean).join(' ') || `#${id}`;
                candidates.push({
                    vehicle: id,
                    tank: tankId,
                    label: text('sign') ? `${name} (${text('sign')})` : name,
                    tripUnit: text('tripunit') === 'mi' ? 'mi' : 'km',
                    fuelsort: exports.FUELSORT_ELECTRICITY,
                    empty: false,
                });
            }
        }
        if (candidates.length === 0) {
            return {
                result: 'no_vehicle',
                message: vehicleId === null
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
        const last = newest.body[0];
        const sort = last && typeof last === 'object' ? toNumber(Reflect.get(last, 'fuelsortid')) : null;
        if (sort !== null && ELECTRIC_FUELSORTS.has(sort)) {
            target.fuelsort = sort;
        }
        return { result: 'ok', target };
    }
    async currencies(token) {
        const response = await this.call(token, 'currencies.json');
        if (response.result !== 'ok') {
            return { result: response.result };
        }
        if (!Array.isArray(response.body)) {
            return { result: 'unreachable' };
        }
        const ids = new Map();
        for (const item of response.body) {
            const name = item && typeof item === 'object' ? cleanText(Reflect.get(item, 'name')).toUpperCase() : '';
            const id = item && typeof item === 'object' ? toNumber(Reflect.get(item, 'id')) : null;
            if (name && id !== null) {
                ids.set(name, id);
            }
        }
        return { result: 'ok', ids };
    }
    async add(token, target, entry) {
        const response = await this.call(token, `vehicle/${target.vehicle}/tank/${target.tank}/fueling.json`, { form: entry });
        if (response.result !== 'ok') {
            return { result: response.result, status: typeof response.body === 'number' ? response.body : undefined };
        }
        const body = response.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return { result: 'unreachable' };
        }
        if (toNumber(Reflect.get(body, 'errors'))) {
            const errors = Reflect.get(body, 'errormessages');
            if (!errors || typeof errors !== 'object' || Array.isArray(errors)) {
                return { result: 'no_vehicle', messages: messagesOf(errors) };
            }
            return { result: 'invalid', messages: messagesOf(errors), percentRefused: namesField(errors, 'percent') };
        }
        return { result: 'ok', entryId: toNumber(Reflect.get(body, 'id')) };
    }
}
exports.SpritmonitorClient = SpritmonitorClient;
function readStreamText(data, keys) {
    if (!data || typeof data !== 'object') {
        return null;
    }
    for (const key of keys) {
        const entry = Reflect.get(data, key);
        const value = entry && typeof entry === 'object' ? Reflect.get(entry, 'value') : undefined;
        if (typeof value === 'string' && value.trim() && !['INVALID', '-NA-', 'UNKNOWN'].includes(value.trim().toUpperCase())) {
            const at = Date.parse(Reflect.get(entry, 'timestamp'));
            return { value: value.trim().toUpperCase(), at: Number.isFinite(at) ? at : null };
        }
    }
    return null;
}
function readPlugState(data) {
    const entry = readStreamText(data, exports.BMW_PLUG_KEYS);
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
function readCharging(data) {
    const entry = readStreamText(data, exports.BMW_CHARGING_KEYS);
    return entry !== null && ['CHARGING', 'CHARGINGACTIVE', 'CHARGING_ACTIVE'].includes(entry.value) ? { at: entry.at } : null;
}
class SpritmonitorService {
    enabled;
    runs = new Map();
    client;
    options;
    now;
    setTimeoutFn;
    clearTimeoutFn;
    stopped = false;
    constructor(options) {
        this.options = options;
        this.enabled = options.enabled === true;
        this.client = options.client ?? new SpritmonitorClient();
        this.now = options.now ?? Date.now;
        this.setTimeoutFn = options.setTimeoutFn ?? setTimeout;
        this.clearTimeoutFn = options.clearTimeoutFn ?? (timer => clearTimeout(timer));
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
    hasVehicle(vin) {
        return this.runs.has(normalizeVin(vin));
    }
    getConfiguredVins() {
        return [...this.runs.keys()];
    }
    async start() {
        for (const [vin, run] of this.runs) {
            run.log = SentLog.fromJSON(await this.options.loadLog(vin));
            if (!run.log) {
                run.log = SentLog.create(this.now());
                await this.saveLog(vin, run);
                this.options.log?.info(`Spritmonitor: charges of ${vin} ending from now on will be sent`);
            }
        }
    }
    seedPlug(vin, data) {
        const run = this.runs.get(normalizeVin(vin));
        const plug = readPlugState(data);
        if (run && plug && run.plug === null) {
            run.plug = plug.plug;
            run.plugReadAt = plug.at;
            run.pluggedAt = plug.plug === 'connected' ? plug.at : null;
            run.charged = plug.plug === 'connected';
        }
    }
    handleTelemetry(vin, data) {
        const normalizedVin = normalizeVin(vin);
        const run = this.runs.get(normalizedVin);
        if (!run || this.stopped) {
            return;
        }
        let plug = readPlugState(data);
        if (plug && plug.at !== null && run.plugReadAt !== null && plug.at < run.plugReadAt) {
            plug = null;
        }
        else if (plug && plug.at !== null) {
            run.plugReadAt = plug.at;
        }
        if (plug?.plug === 'connected' && run.plug !== 'connected') {
            run.plug = 'connected';
            run.pluggedAt = plug.at ?? this.now();
            run.charged = false;
        }
        const charging = readCharging(data);
        if (charging && run.plug === 'connected' && (charging.at === null || run.pluggedAt === null || charging.at >= run.pluggedAt)) {
            run.charged = true;
        }
        if (plug?.plug === 'disconnected') {
            const wasConnected = run.plug === 'connected';
            run.plug = 'disconnected';
            if (wasConnected) {
                this.options.log?.debug(`Spritmonitor: ${normalizedVin} unplugged, asking BMW for the charge in ${exports.FETCH_DELAY_MS / 60000} minutes`);
                this.scheduleFetch(normalizedVin, { expectCharge: run.charged, pluggedAt: run.pluggedAt, unpluggedAt: plug.at ?? this.now(), retry: 0, manual: false }, exports.FETCH_DELAY_MS);
            }
            run.pluggedAt = null;
            run.charged = false;
        }
    }
    checkNow(vin) {
        const normalizedVin = normalizeVin(vin);
        if (!this.runs.has(normalizedVin) || this.stopped) {
            return false;
        }
        void this.exclusive(normalizedVin, () => this.fetch(normalizedVin, { expectCharge: false, pluggedAt: null, unpluggedAt: this.now(), retry: 0, manual: true }));
        return true;
    }
    stop() {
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
    scheduleFetch(vin, reason, delay) {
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
    scheduleSend(vin, delay) {
        const run = this.runs.get(vin);
        if (!run || this.stopped || run.sendTimer !== null) {
            return;
        }
        run.sendTimer = this.setTimeoutFn(() => {
            run.sendTimer = null;
            void this.exclusive(vin, () => this.send(vin));
        }, delay);
    }
    async exclusive(vin, task) {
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
    async fetch(vin, reason) {
        const run = this.runs.get(vin);
        if (!run?.log) {
            return;
        }
        const quota = this.options.quota();
        const reserve = reason.manual || reason.retry === 0 ? 1 : exports.QUOTA_RESERVE;
        if (quota.blocked || quota.remaining < reserve) {
            this.options.log?.debug(`Spritmonitor: BMW quota low (${quota.remaining} left${quota.blocked ? ', paused' : ''}), charging history for ${vin} waits`);
            this.retryFetch(vin, reason, 'BMW CarData quota low');
            return;
        }
        const now = this.now();
        const from = new Date(Math.max(run.log.since - 60 * 60 * 1000, now - HISTORY_WINDOW_MS + 60 * 1000));
        const raw = await this.options.fetchHistory(vin, from, new Date(now));
        if (raw === null) {
            this.retryFetch(vin, reason, 'BMW charging history unavailable');
            return;
        }
        const sessions = raw.map(parseChargeSession).filter((session) => session !== null);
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
    retryFetch(vin, reason, problem) {
        if (reason.retry >= exports.FETCH_RETRY_DELAYS_MS.length) {
            this.options.log?.info(problem
                ? `Spritmonitor: gave up asking BMW for the last charge of ${vin}: ${problem}`
                : `Spritmonitor: BMW's history has no charge for the last plug-in of ${vin}`);
            return;
        }
        const delay = exports.FETCH_RETRY_DELAYS_MS[reason.retry];
        this.options.log?.debug(`Spritmonitor: ${problem ?? 'charge not in BMW history yet'} for ${vin}, asking again in ${Math.round(delay / 60000)} minutes`);
        this.scheduleFetch(vin, { ...reason, retry: reason.retry + 1 }, delay);
    }
    async send(vin) {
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
                run.pending.clear();
                return;
            }
        }
        const home = this.options.home ?? null;
        let price = null;
        if (run.config.homePrice !== null && home && [...run.pending.values()].some(session => isHomeCharge(session, home))) {
            const code = (this.options.currency ?? 'EUR').trim().toUpperCase() || 'EUR';
            const currencies = await this.client.currencies(run.config.token);
            if (currencies.result !== 'ok' || !currencies.ids) {
                this.refused(vin, run, currencies.result);
                return;
            }
            const currencyId = currencies.ids.get(code);
            if (currencyId === undefined) {
                if (!run.priceWarned) {
                    run.priceWarned = true;
                    this.options.log?.warn(`Spritmonitor does not know the currency ${code}; home charges of ${vin} are sent without a price`);
                }
            }
            else {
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
                if (!run.percentWarned) {
                    run.percentWarned = true;
                    this.options.log?.warn(`Spritmonitor refused the charge level for ${target.label}: enter its battery capacity on spritmonitor.de (My account → Edit vehicle). Charges are sent without the level until then.`);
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
                this.options.log?.info(`Spritmonitor: filed the charge of ${vin} ending ${entry.date} (${entry.quantity} kWh${entry.percent ? `, ${entry.percent} %` : entry.type === 'full' ? ', full' : ''}${entry.price ? `, ${entry.price} at home` : ''}) in ${target.label}`);
                this.emit(vin, { status: 'ok', entryId: added.entryId ?? undefined, sessionStart: session.start });
                continue;
            }
            if (added.result === 'invalid') {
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
                if (attempt.failures >= exports.MAX_SERVER_FAILURES) {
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
                this.options.log?.debug(`Spritmonitor: ${message} for ${vin}, retrying in ${exports.SEND_RETRY_MS / 60000} minutes`);
                this.emit(vin, { status: 'waiting', message });
                this.scheduleSend(vin, exports.SEND_RETRY_MS);
                return;
            }
            this.refused(vin, run, added.result, (added.messages ?? []).join('; ') || undefined);
            return;
        }
    }
    refused(vin, run, result, detail) {
        if (result === 'unreachable') {
            this.emit(vin, { status: 'waiting', message: 'Spritmonitor not reachable' });
            this.scheduleSend(vin, exports.SEND_RETRY_MS);
            return;
        }
        let status;
        let message;
        if (result === 'token_refused') {
            status = 'token_refused';
            message = 'Spritmonitor refused the API token; create a new one on spritmonitor.de (Change password → API Access Tokens)';
        }
        else if (result === 'app_refused') {
            status = 'app_refused';
            message = "Spritmonitor refused this adapter's application id; update the adapter";
        }
        else {
            status = 'no_vehicle';
            message = `Spritmonitor vehicle not usable: ${detail ?? 'unknown vehicle'}`;
        }
        run.pausedUntil = this.now() + exports.PAUSE_MS;
        this.options.log?.warn(`${message} (${vin}); charges wait`);
        this.emit(vin, { status, message });
        this.scheduleSend(vin, exports.PAUSE_MS);
    }
    async saveLog(vin, run) {
        if (!run.log) {
            return;
        }
        try {
            await this.options.saveLog(vin, run.log.toJSON());
        }
        catch (error) {
            this.options.log?.warn(`Spritmonitor: could not store the sent log of ${vin}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    emit(vin, event) {
        if (!this.options.onStatus || this.stopped) {
            return;
        }
        try {
            const result = this.options.onStatus(vin, event);
            if (result && typeof result.catch === 'function') {
                result.catch(() => undefined);
            }
        }
        catch {
        }
    }
}
exports.SpritmonitorService = SpritmonitorService;
//# sourceMappingURL=spritmonitor.js.map