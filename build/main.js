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
const utils = __importStar(require("@iobroker/adapter-core"));
const node_module_1 = require("node:module");
const axios_1 = __importDefault(require("axios"));
const json2iob_1 = __importDefault(require("json2iob"));
const errors_1 = require("./lib/errors");
const auth = __importStar(require("./lib/auth"));
const cardataApi = __importStar(require("./lib/cardataApi"));
const cardataApi_1 = require("./lib/cardataApi");
const geocode = __importStar(require("./lib/geocode"));
const mqttStream = __importStar(require("./lib/mqttStream"));
const remoteApi = __importStar(require("./lib/remoteApi"));
const telematicCatalogue = __importStar(require("./lib/telematicCatalogue"));
const telematicContainer = __importStar(require("./lib/telematicContainer"));
const vehicles = __importStar(require("./lib/vehicles"));
const parentObjects = __importStar(require("./lib/parentObjects"));
const loadOptionalModule = (0, node_module_1.createRequire)(__filename);
const DISCOVERY_RETRY_DELAY_MS = 60 * 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
const CONTROL_STATE_PATTERNS = ['*.remote.*', '*.abrp.sendNow', '*.spritmonitor.checkNow'];
class Bmw extends utils.Adapter {
    carDataApiBase = 'https://api-cardata.bmwgroup.com';
    authApiBase = 'https://customer.bmwgroup.com/gcdm/oauth';
    updateInterval;
    refreshTokenInterval;
    discoveryRetryTimeout = null;
    discoverySucceeded = false;
    discoveryInProgress = false;
    telematicUpdateInProgress = false;
    vinArray = [];
    session = {};
    json2iob;
    mqtt = null;
    abrp = null;
    abrpConnectedVins = new Set();
    spritmonitor = null;
    apiCalls = [];
    carDataQuotaBlockedUntil = 0;
    containerId = null;
    initialLogin = false;
    lastPosition = {};
    reverseGeocodeTimers = {};
    description = {};
    states = {};
    telematicFetchError;
    requestClient;
    constructor(options) {
        super({
            ...options,
            name: 'bmw',
        });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
        this.json2iob = new json2iob_1.default(this);
        this.requestClient = axios_1.default.create({
            withCredentials: true,
            timeout: REQUEST_TIMEOUT_MS,
        });
    }
    async onReady() {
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
        }
        catch (error) {
            this.log.warn(`Spritmonitor charging log could not start: ${(0, errors_1.errorMessage)(error)}`);
        }
        if (!this.config.clientId) {
            this.log.error(`BMW CarData Client ID not configured! Please set up in adapter settings.`);
            this.log.info(`Visit BMW ConnectedDrive portal, go to CarData section, and generate a client ID`);
            return;
        }
        if (this.config.interval < 10 && this.config.interval !== 0) {
            this.log.info('Setting minimum interval to 10 minutes due to API quota limits');
            this.config.interval = 10;
        }
        for (const pattern of CONTROL_STATE_PATTERNS) {
            this.subscribeStates(pattern);
        }
        this.initializeTelematicData();
        const apiCallsHistoryState = await this.getStateAsync('info.apiCallsHistory');
        if (apiCallsHistoryState?.val && typeof apiCallsHistoryState.val === 'string') {
            try {
                this.apiCalls = JSON.parse(apiCallsHistoryState.val);
                this.log.debug(`Restored ${this.apiCalls.length} API call timestamps from history`);
            }
            catch (error) {
                this.log.error(`Failed to parse API calls history: ${(0, errors_1.errorMessage)(error)}`);
                this.log.warn('Failed to parse API calls history, starting fresh');
                this.apiCalls = [];
            }
        }
        else {
            this.apiCalls = [];
        }
        const quotaBlockedState = await this.getStateAsync('info.carDataQuotaBlockedUntil');
        const quotaBlockedUntil = typeof quotaBlockedState?.val === 'string' ? Date.parse(quotaBlockedState.val) : NaN;
        if (Number.isFinite(quotaBlockedUntil) && quotaBlockedUntil > Date.now()) {
            this.carDataQuotaBlockedUntil = quotaBlockedUntil;
            const remainingMinutes = Math.max(1, Math.ceil((quotaBlockedUntil - Date.now()) / 60000));
            this.log.warn(`BMW CarData REST cooldown restored; requests remain paused for about ${remainingMinutes} minute(s). MQTT streaming continues.`);
        }
        else if (quotaBlockedState?.val) {
            await this.setStateAsync('info.carDataQuotaBlockedUntil', '', true);
        }
        this.updateQuotaStates();
        const sessionState = await this.getStateAsync('cardataauth.session');
        if (sessionState?.val && typeof sessionState.val === 'string') {
            try {
                this.session = JSON.parse(sessionState.val);
                this.log.info('Found stored BMW CarData session');
                await this.refreshToken();
            }
            catch (error) {
                this.log.warn(`Failed to parse stored session, starting new login ${(0, errors_1.errorMessage)(error)}`);
                await this.login();
            }
        }
        else {
            this.log.info('No stored session found, starting BMW CarData authorization');
            await this.login();
        }
        if (this.session.access_token && this.session.gcid) {
            this.log.info('Starting BMW CarData vehicle discovery...');
            await this.getVehiclesv2(true);
            await this.seedAbrpFromStoredStates();
            await this.setupTelematicContainer();
            await this.connectMQTT();
            this.refreshTokenInterval = this.setInterval(async () => {
                await this.refreshToken();
            }, 56 * 60 * 1000);
            if (this.config.interval > 0) {
                if (this.vinArray.length > 0) {
                    this.log.info(`Setting up periodic telematic data updates every ${this.config.interval} minutes for ${this.vinArray.length} vehicle(s)`);
                }
                else if (!this.discoverySucceeded) {
                    this.log.warn(`No vehicles discovered yet; scheduling periodic telematic data updates every ${this.config.interval} minutes and retrying vehicle discovery`);
                }
                else {
                    this.log.warn(`No BMW vehicles found; periodic telematic data updates every ${this.config.interval} minutes will wait for vehicles`);
                }
                this.updateInterval = this.setInterval(async () => {
                    await this.runPeriodicTelematicUpdate();
                }, this.config.interval * 60 * 1000);
            }
            else if (this.config.interval === 0) {
                this.log.info('Periodic telematic data updates disabled (interval = 0)');
            }
            if (!this.discoverySucceeded) {
                this.scheduleDiscoveryRetry();
            }
            this.log.info(`BMW CarData adapter startup complete`);
            this.log.info(`MQTT streaming: enabled`);
            this.log.info(`API quota: ${cardataApi_1.API_QUOTA_LIMIT - this.apiCalls.length}/${cardataApi_1.API_QUOTA_LIMIT} calls remaining for API calls. Updates via MQTT do not count against quota.`);
        }
        else {
            this.log.error('BMW CarData authentication failed');
        }
    }
    scheduleDiscoveryRetry() {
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
    async retryVehicleDiscovery() {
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
        }
        finally {
            this.discoveryInProgress = false;
        }
    }
    async runPeriodicTelematicUpdate() {
        if (this.telematicUpdateInProgress) {
            this.log.debug('Previous periodic telematic data update is still running; skipping this tick');
            return;
        }
        this.telematicUpdateInProgress = true;
        try {
            await this.runPeriodicTelematicUpdateCycle();
        }
        finally {
            this.telematicUpdateInProgress = false;
        }
    }
    async runPeriodicTelematicUpdateCycle() {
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
            }
            else {
                this.log.warn('Vehicle discovery has not succeeded yet; skipping periodic telematic data update');
            }
            return;
        }
        if (this.discoverySucceeded && this.discoveryRetryTimeout) {
            this.clearTimeout(this.discoveryRetryTimeout);
            this.discoveryRetryTimeout = null;
        }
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
                    await this.processTelematicData(vin, telematicData.telematicData);
                    await this.setState(`${vin}.lastStreamViaAPIUpdate`, new Date().toISOString(), true);
                    this.log.debug(`✓ Periodic telematic data update for ${vin}: ${Object.keys(telematicData.telematicData).length} data points`);
                }
                else {
                    this.log.warn(`No telematic data retrieved for ${vin} during periodic update`);
                }
            }
            catch (error) {
                this.log.error(`Periodic telematic data fetch failed for ${vin}: ${(0, errors_1.errorMessage)(error)}`);
            }
        }
    }
    async initializeAbrp() {
        if (this.config.abrpEnabled !== true) {
            this.abrp = null;
            this.log.debug('ABRP live telemetry is disabled');
            return;
        }
        const abrpStates = loadOptionalModule('./lib/abrpStates');
        await abrpStates.initializeAbrp(this);
    }
    async processTelematicData(vin, data, parseOptions = {}) {
        parentObjects.installParentObjectHooks(this);
        await this.json2iob.parse(`${vin}.stream`, data, {
            descriptions: this.description,
            states: this.states,
            autoCast: true,
            useCompletePathForDescriptionsAndStates: true,
            forceIndex: true,
            ...parseOptions,
            setStateChanged: true,
        });
        try {
            this.abrp?.handleTelemetry(vin, data);
        }
        catch (error) {
            this.log.warn(`ABRP telemetry processing failed for ${vin}: ${(0, errors_1.errorMessage)(error)}`);
        }
        try {
            this.spritmonitor?.handleTelemetry(vin, data);
        }
        catch (error) {
            this.log.warn(`Spritmonitor processing failed for ${vin}: ${(0, errors_1.errorMessage)(error)}`);
        }
    }
    async initializeSpritmonitor() {
        if (this.config.spritmonitorEnabled !== true) {
            this.spritmonitor = null;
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
    async createSpritmonitorStates(vin) {
        if (!this.spritmonitor?.hasVehicle(vin)) {
            return;
        }
        const spritmonitorStates = loadOptionalModule('./lib/spritmonitorStates');
        await spritmonitorStates.createSpritmonitorStates(this, vin);
    }
    async updateSpritmonitorStatus(vin, event) {
        if (!this.spritmonitor?.hasVehicle(vin)) {
            return;
        }
        const spritmonitorStates = loadOptionalModule('./lib/spritmonitorStates');
        await spritmonitorStates.updateSpritmonitorStatus(this, vin, event);
    }
    async seedAbrpFromStoredStates() {
        if (!this.abrp) {
            return;
        }
        const abrpStates = loadOptionalModule('./lib/abrpStates');
        await abrpStates.seedAbrpFromStoredStates(this);
    }
    async createAbrpStates(vin) {
        if (!this.abrp?.hasVehicle(vin)) {
            return;
        }
        const abrpStates = loadOptionalModule('./lib/abrpStates');
        await abrpStates.createAbrpStates(this, vin);
    }
    async updateAbrpStatus(vin, event) {
        if (!this.abrp?.hasVehicle(vin)) {
            return;
        }
        const abrpStates = loadOptionalModule('./lib/abrpStates');
        await abrpStates.updateAbrpStatus(this, vin, event);
    }
    login() {
        return auth.login(this);
    }
    getVehiclesv2(firstStart) {
        return vehicles.getVehiclesv2(this, firstStart);
    }
    createVehicleStates(vin) {
        return vehicles.createVehicleStates(this, vin);
    }
    updateQuotaStates() {
        return cardataApi.updateQuotaStates(this);
    }
    checkQuota() {
        return cardataApi.checkQuota(this);
    }
    makeCarDataApiRequest(requestConfig, operationName = 'API request') {
        return cardataApi.makeCarDataApiRequest(this, requestConfig, operationName);
    }
    initializeTelematicData() {
        telematicCatalogue.initializeTelematicData(this);
    }
    sleep(ms) {
        return new Promise(resolve => this.setTimeout(() => resolve(undefined), ms));
    }
    cleanObjects(vin) {
        return vehicles.cleanObjects(this, vin);
    }
    refreshToken() {
        return auth.refreshToken(this);
    }
    connectMQTT() {
        return mqttStream.connectMQTT(this);
    }
    handleMQTTMessage(topic, message) {
        return mqttStream.handleMQTTMessage(this, topic, message);
    }
    checkPositionFromData(vin, data) {
        geocode.checkPositionFromData(this, vin, data);
    }
    cleanupAllContainers() {
        return telematicContainer.cleanupAllContainers(this);
    }
    createTelematicContainer() {
        return telematicContainer.createTelematicContainer(this);
    }
    getTelematicContainer(vin, containerId) {
        return telematicContainer.getTelematicContainer(this, vin, containerId);
    }
    fetchChargingHistory(vin, fromDate, toDate, nextToken = null) {
        return remoteApi.fetchChargingHistory(this, vin, fromDate, toDate, nextToken);
    }
    setupTelematicContainer() {
        return telematicContainer.setupTelematicContainer(this);
    }
    reversePosition(latitude, longitude, vin) {
        return geocode.reversePosition(this, latitude, longitude, vin);
    }
    checkAndTriggerReverseGeocode(vin, latitude, longitude) {
        geocode.checkAndTriggerReverseGeocode(this, vin, latitude, longitude);
    }
    onUnload(callback) {
        try {
            this.clearInterval(this.updateInterval);
            this.clearInterval(this.refreshTokenInterval);
            if (this.discoveryRetryTimeout) {
                this.clearTimeout(this.discoveryRetryTimeout);
                this.discoveryRetryTimeout = null;
            }
            this.telematicUpdateInProgress = false;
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
            if (this.mqtt) {
                this.mqtt.end();
                this.mqtt = null;
            }
            void this.setState('info.connection', false, true);
            void this.setState('info.mqttConnected', false, true);
            callback();
        }
        catch (e) {
            this.log.error(e);
            callback();
        }
    }
    async onStateChange(id, state) {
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
            if (id.includes('.remote.')) {
                const idParts = id.split('.');
                const vin = idParts[idParts.length - 3];
                const buttonName = idParts[idParts.length - 1];
                this.log.info(`Remote button ${buttonName} pressed for vehicle ${vin}`);
                try {
                    await this.handleRemoteApiCall(vin, buttonName);
                }
                catch (error) {
                    this.log.error(`Failed to handle remote API call ${buttonName} for ${vin}: ${(0, errors_1.errorMessage)(error)}`);
                }
                void this.setState(id, false, true);
                return;
            }
            this.log.warn(`Remote controls not available in BMW CarData (read-only API)`);
            this.log.info(`BMW CarData only provides vehicle data, no command functionality`);
            void this.setState(id, state.val, true);
        }
    }
    handleRemoteApiCall(vin, buttonName) {
        return remoteApi.handleRemoteApiCall(this, vin, buttonName);
    }
}
if (require.main !== module) {
    module.exports = (options) => new Bmw(options);
}
else {
    (() => new Bmw())();
}
//# sourceMappingURL=main.js.map