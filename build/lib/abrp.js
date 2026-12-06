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
exports.AbrpTelemetryService = exports.AbrpClient = exports.AbrpRequestError = exports.DEFAULT_REQUEST_INTERVAL_MS = exports.DEFAULT_MAX_AGE_MS = exports.BMW_AUX_KEYS = exports.BMW_DISTANCE_UNIT_KEYS = exports.BMW_RANGE_KEYS = exports.BMW_DC_CHARGING_STATUS_KEY = exports.BMW_CHARGING_STATUS_KEY = exports.BMW_SOC_KEYS = exports.BMW_SOC_FALLBACK_KEY = exports.BMW_SOC_PRIMARY_KEY = exports.ABRP_ENDPOINT = void 0;
exports.describeCredential = describeCredential;
exports.formatAbrpRequestDebug = formatAbrpRequestDebug;
exports.normalizeVin = normalizeVin;
exports.normalizeVehicleTokens = normalizeVehicleTokens;
exports.recoverDoubleEncryptedVehicleTokens = recoverDoubleEncryptedVehicleTokens;
exports.mapBmwSocTelemetry = mapBmwSocTelemetry;
exports.mapBmwAuxTelemetry = mapBmwAuxTelemetry;
exports.getAbrpResponseDetail = getAbrpResponseDetail;
exports.classifyAbrpError = classifyAbrpError;
const axios_1 = __importDefault(require("axios"));
const crypto = __importStar(require("node:crypto"));
exports.ABRP_ENDPOINT = 'https://api.iternio.com/1/tlm/send';
exports.BMW_SOC_PRIMARY_KEY = 'vehicle.drivetrain.batteryManagement.header';
exports.BMW_SOC_FALLBACK_KEY = 'vehicle.powertrain.electric.battery.stateOfCharge.displayed';
exports.BMW_SOC_KEYS = [exports.BMW_SOC_PRIMARY_KEY, exports.BMW_SOC_FALLBACK_KEY];
exports.BMW_CHARGING_STATUS_KEY = 'vehicle.drivetrain.electricEngine.charging.status';
exports.BMW_DC_CHARGING_STATUS_KEY = 'vehicle.body.chargingPort.dcStatus';
exports.BMW_RANGE_KEYS = ['vehicle.drivetrain.electricEngine.kombiRemainingElectricRange', 'vehicle.drivetrain.electricEngine.remainingElectricRange'];
exports.BMW_DISTANCE_UNIT_KEYS = ['vehicle.cabin.infotainment.displayUnit.distance', 'vehicle.cabin.infotainment.hmi.distanceUnit'];
exports.BMW_AUX_KEYS = [exports.BMW_CHARGING_STATUS_KEY, exports.BMW_DC_CHARGING_STATUS_KEY, ...exports.BMW_RANGE_KEYS, ...exports.BMW_DISTANCE_UNIT_KEYS];
exports.DEFAULT_MAX_AGE_MS = 15 * 60 * 1000;
const DEFAULT_FUTURE_SKEW_MS = 60 * 1000;
exports.DEFAULT_REQUEST_INTERVAL_MS = 550;
const DEFAULT_TIMEOUT_MS = 10 * 1000;
const DEFAULT_MAX_RETRIES = 2;
class AbrpRequestError extends Error {
    retryable;
    constructor(message, retryable) {
        super(message);
        this.name = 'AbrpRequestError';
        this.retryable = retryable;
    }
}
exports.AbrpRequestError = AbrpRequestError;
function describeCredential(value) {
    const preview = value.length > 8 ? `${value.slice(0, 4)}…${value.slice(-4)}` : '[redacted]';
    const fingerprint = crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);
    return `${preview} (length=${value.length}, sha256=${fingerprint})`;
}
function formatAbrpRequestDebug(apiKey, token, telemetry) {
    return `ABRP outgoing request: GET ${exports.ABRP_ENDPOINT} headers=${JSON.stringify({ Authorization: `APIKEY ${describeCredential(apiKey)}` })} params=${JSON.stringify({ token: describeCredential(token), tlm: telemetry })}`;
}
function normalizeVin(vin) {
    return typeof vin === 'string' ? vin.trim().toUpperCase() : '';
}
function normalizeVehicleTokens(rows) {
    const tokens = new Map();
    if (!Array.isArray(rows)) {
        return tokens;
    }
    for (const row of rows) {
        if (!row || typeof row !== 'object' || Reflect.get(row, 'enabled') === false) {
            continue;
        }
        const vin = normalizeVin(Reflect.get(row, 'vin'));
        const tokenValue = Reflect.get(row, 'token');
        const token = typeof tokenValue === 'string' ? tokenValue.trim() : '';
        if (vin && token) {
            tokens.set(vin, token);
        }
    }
    return tokens;
}
const UUID_CREDENTIAL_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function recoverDoubleEncryptedVehicleTokens(rows, decrypt) {
    if (!Array.isArray(rows)) {
        return { vehicles: rows, recovered: 0 };
    }
    let recovered = 0;
    const vehicles = rows.map(row => {
        if (!row || typeof row !== 'object') {
            return row;
        }
        const tokenValue = Reflect.get(row, 'token');
        const token = typeof tokenValue === 'string' ? tokenValue.trim() : '';
        if (!token || UUID_CREDENTIAL_PATTERN.test(token)) {
            return row;
        }
        try {
            const candidate = decrypt(tokenValue).trim();
            if (UUID_CREDENTIAL_PATTERN.test(candidate)) {
                recovered++;
                return { ...row, token: candidate };
            }
        }
        catch {
        }
        return row;
    });
    return { vehicles, recovered };
}
function readBmwEntry(data, key, now, maxAgeMs, futureSkewMs) {
    if (!data || typeof data !== 'object') {
        return null;
    }
    const entry = Reflect.get(data, key);
    if (!entry || typeof entry !== 'object') {
        return null;
    }
    const value = Reflect.get(entry, 'value');
    if (value === '' || value === null || value === undefined) {
        return null;
    }
    const measuredAt = Date.parse(Reflect.get(entry, 'timestamp'));
    if (!Number.isFinite(measuredAt) || now - measuredAt > maxAgeMs || measuredAt - now > futureSkewMs) {
        return null;
    }
    return { value, utc: Math.floor(measuredAt / 1000) };
}
function mapBmwSocTelemetry(data, options = {}) {
    if (!data || typeof data !== 'object') {
        return null;
    }
    const now = options.now ?? Date.now();
    const maxAgeMs = options.maxAgeMs ?? exports.DEFAULT_MAX_AGE_MS;
    const futureSkewMs = options.futureSkewMs ?? DEFAULT_FUTURE_SKEW_MS;
    for (const key of exports.BMW_SOC_KEYS) {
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
function mapBmwAuxTelemetry(data, options = {}) {
    const fields = {};
    if (!data || typeof data !== 'object') {
        return { fields };
    }
    const now = options.now ?? Date.now();
    const maxAgeMs = options.maxAgeMs ?? exports.DEFAULT_MAX_AGE_MS;
    const futureSkewMs = options.futureSkewMs ?? DEFAULT_FUTURE_SKEW_MS;
    let distanceUnit = options.distanceUnit;
    for (const key of exports.BMW_DISTANCE_UNIT_KEYS) {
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
    const charging = readBmwEntry(data, exports.BMW_CHARGING_STATUS_KEY, now, maxAgeMs, futureSkewMs);
    if (charging && typeof charging.value === 'string') {
        const status = charging.value
            .trim()
            .toUpperCase()
            .replace(/[_\s-]/g, '');
        if (status === 'CHARGINGACTIVE' || status === 'CHARGING') {
            fields.is_charging = { value: 1, utc: charging.utc };
        }
        else if (['NOCHARGING', 'NOTCHARGING', 'INITIALIZATION', 'CHARGINGPAUSED', 'CHARGINGENDED', 'CHARGINGERROR'].includes(status)) {
            fields.is_charging = { value: 0, utc: charging.utc };
        }
    }
    const dcCharging = readBmwEntry(data, exports.BMW_DC_CHARGING_STATUS_KEY, now, maxAgeMs, futureSkewMs);
    if (dcCharging && typeof dcCharging.value === 'string') {
        const status = dcCharging.value.trim().toUpperCase();
        if (status === 'CONNECTED') {
            fields.is_dcfc = { value: 1, utc: dcCharging.utc };
        }
        else if (status === 'DISCONNECTED') {
            fields.is_dcfc = { value: 0, utc: dcCharging.utc };
        }
    }
    for (const key of exports.BMW_RANGE_KEYS) {
        const range = readBmwEntry(data, key, now, maxAgeMs, futureSkewMs);
        if (!range) {
            continue;
        }
        const value = Number(range.value);
        if (!Number.isFinite(value) || value < 0 || value > 4000) {
            continue;
        }
        const unit = key === exports.BMW_RANGE_KEYS[1] ? 'km' : distanceUnit;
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
function sameTelemetry(left, right) {
    if (!left || !right) {
        return false;
    }
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    return [...keys].every(key => left[key] === right[key]);
}
function sanitizeAbrpResponseDetail(value) {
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
function getAbrpResponseDetail(data) {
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
        const value = Reflect.get(data, field);
        const detail = sanitizeAbrpResponseDetail(value) || (value && typeof value === 'object' ? getAbrpResponseDetail(value) : '');
        if (detail) {
            return code && detail !== code ? `${code}: ${detail}` : detail;
        }
    }
    return code;
}
function classifyAbrpError(error) {
    if (error instanceof AbrpRequestError) {
        return { message: error.message, retryable: error.retryable };
    }
    const response = error && typeof error === 'object' ? Reflect.get(error, 'response') : undefined;
    const statusValue = response && typeof response === 'object' ? Reflect.get(response, 'status') : undefined;
    const status = Number(statusValue);
    if (Number.isInteger(status) && status > 0) {
        const responseData = response && typeof response === 'object' ? Reflect.get(response, 'data') : undefined;
        const detail = getAbrpResponseDetail(responseData);
        return {
            message: `ABRP HTTP ${status}${detail ? `: ${detail}` : ''}`,
            retryable: status === 429 || status >= 500,
        };
    }
    const codeValue = error && typeof error === 'object' ? Reflect.get(error, 'code') : undefined;
    const code = typeof codeValue === 'string' && /^[A-Z0-9_]+$/.test(codeValue) ? codeValue : 'NETWORK';
    return {
        message: `ABRP network error (${code})`,
        retryable: true,
    };
}
class AbrpClient {
    apiKey;
    timeoutMs;
    httpClient;
    onRequestDebug;
    constructor(options) {
        this.apiKey = options.apiKey;
        this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        this.httpClient = options.httpClient ?? axios_1.default.create({ timeout: this.timeoutMs });
        this.onRequestDebug = options.onRequestDebug;
    }
    async send(token, telemetry, signal) {
        this.onRequestDebug?.(formatAbrpRequestDebug(this.apiKey, token, telemetry));
        const response = await this.httpClient.get(exports.ABRP_ENDPOINT, {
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
exports.AbrpClient = AbrpClient;
class AbrpTelemetryService {
    enabled;
    apiKey;
    vehicleTokens;
    vehicleOrder;
    client;
    onStatus;
    now;
    setTimeoutFn;
    clearTimeoutFn;
    maxAgeMs;
    requestIntervalMs;
    maxRetries;
    pending = new Map();
    latestTelemetry = new Map();
    latestSoc = new Map();
    lastSent = new Map();
    inFlightTelemetry = new Map();
    abortControllers = new Map();
    auxTelemetry = new Map();
    startupSeeded = new Set();
    lastRequestAt = Number.NEGATIVE_INFINITY;
    roundRobinIndex = 0;
    timer = null;
    stopped = false;
    constructor(options) {
        this.enabled = options.enabled === true;
        this.apiKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : '';
        this.vehicleTokens = normalizeVehicleTokens(options.vehicles);
        this.vehicleOrder = [...this.vehicleTokens.keys()];
        this.client = options.client ?? new AbrpClient({ apiKey: this.apiKey, onRequestDebug: options.onRequestDebug });
        this.onStatus = options.onStatus;
        this.now = options.now ?? Date.now;
        this.setTimeoutFn = options.setTimeoutFn ?? setTimeout;
        this.clearTimeoutFn = options.clearTimeoutFn ?? (timer => clearTimeout(timer));
        this.maxAgeMs = options.maxAgeMs ?? exports.DEFAULT_MAX_AGE_MS;
        this.requestIntervalMs = options.requestIntervalMs ?? exports.DEFAULT_REQUEST_INTERVAL_MS;
        this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    }
    hasVehicle(vin) {
        return this.enabled && Boolean(this.apiKey) && this.vehicleTokens.has(normalizeVin(vin));
    }
    getConfiguredVins() {
        return [...this.vehicleOrder];
    }
    handleTelemetry(vin, data) {
        const normalizedVin = normalizeVin(vin);
        if (!this.enabled || !this.apiKey || !this.vehicleTokens.has(normalizedVin) || this.stopped) {
            return { queued: false, reason: 'not-configured' };
        }
        const now = this.now();
        let telemetry = mapBmwSocTelemetry(data, { now, maxAgeMs: this.maxAgeMs });
        let startupSeed = false;
        if (!telemetry && !this.startupSeeded.has(normalizedVin)) {
            const startupTelemetry = mapBmwSocTelemetry(data, { now, maxAgeMs: Number.POSITIVE_INFINITY });
            if (startupTelemetry) {
                startupSeed = true;
                telemetry = {
                    ...startupTelemetry,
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
        const auxFields = { ...previousAux.fields };
        for (const [key, entry] of Object.entries(auxUpdate.fields)) {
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
                const newestAuxUtc = Math.max(...Object.values(auxUpdate.fields).map((entry) => entry.utc), latestSoc.utc);
                telemetry = { ...latest, ...latestSoc, utc: newestAuxUtc };
            }
        }
        if (!telemetry) {
            return { queued: false, reason: 'no-fresh-soc' };
        }
        for (const [key, entry] of Object.entries(auxFields)) {
            if ((startupSeed || now - entry.utc * 1000 <= this.maxAgeMs) && key !== 'is_dcfc') {
                telemetry[key] = entry.value;
            }
        }
        const dcEntry = auxFields.is_dcfc;
        if (telemetry.is_charging === 1 && dcEntry && (startupSeed || now - dcEntry.utc * 1000 <= this.maxAgeMs)) {
            telemetry.is_dcfc = dcEntry.value;
        }
        else {
            delete telemetry.is_dcfc;
        }
        this.startupSeeded.add(normalizedVin);
        this.latestTelemetry.set(normalizedVin, telemetry);
        return this._enqueue(normalizedVin, telemetry, false);
    }
    sendNow(vin) {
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
    stop() {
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
    _enqueue(vin, telemetry, force) {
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
    _schedule() {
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
    _dispatchNext() {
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
            .catch((error) => {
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
            }
            else if (!newerPending) {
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
    _emit(vin, event) {
        if (!this.onStatus || this.stopped) {
            return;
        }
        try {
            const result = this.onStatus(vin, event);
            if (result && typeof result.catch === 'function') {
                result.catch(() => undefined);
            }
        }
        catch {
        }
    }
}
exports.AbrpTelemetryService = AbrpTelemetryService;
//# sourceMappingURL=abrp.js.map