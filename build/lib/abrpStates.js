"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.initializeAbrp = initializeAbrp;
exports.seedAbrpFromStoredStates = seedAbrpFromStoredStates;
exports.createAbrpStates = createAbrpStates;
exports.updateAbrpStatus = updateAbrpStatus;
const abrp_1 = require("./abrp");
const errors_1 = require("./errors");
async function initializeAbrp(adapter) {
    const enabled = adapter.config.abrpEnabled === true;
    const apiKey = typeof adapter.config.abrpApiKey === 'string' ? adapter.config.abrpApiKey.trim() : '';
    const recovery = (0, abrp_1.recoverDoubleEncryptedVehicleTokens)(adapter.config.abrpVehicles, value => adapter.decrypt(value));
    const abrpVehicles = recovery.vehicles;
    const vehicleTokens = (0, abrp_1.normalizeVehicleTokens)(abrpVehicles);
    adapter.abrp = new abrp_1.AbrpTelemetryService({
        enabled,
        apiKey,
        vehicles: abrpVehicles,
        setTimeoutFn: (callback, delay) => adapter.setTimeout(callback, delay),
        clearTimeoutFn: timer => adapter.clearTimeout(timer),
        onStatus: (vin, event) => adapter.updateAbrpStatus(vin, event),
        onRequestDebug: message => adapter.log.debug(message),
    });
    if (!enabled) {
        adapter.log.debug('ABRP live telemetry is disabled');
        return;
    }
    if (recovery.recovered > 0) {
        adapter.log.warn(`Recovered ${recovery.recovered} ABRP Generic token(s) from legacy double encryption. Re-enter and save each token once to migrate the stored configuration.`);
    }
    if (!apiKey) {
        adapter.log.warn('ABRP live telemetry is enabled but no Telemetry API key is configured');
    }
    if (vehicleTokens.size === 0) {
        adapter.log.warn('ABRP live telemetry is enabled but no enabled VIN/Generic token mapping is configured');
    }
    else {
        adapter.log.info(`ABRP live telemetry enabled for ${vehicleTokens.size} vehicle(s); shared limit is 2 requests per second per API key`);
    }
    for (const vin of adapter.abrp.getConfiguredVins()) {
        await adapter.createAbrpStates(vin);
    }
}
async function seedAbrpFromStoredStates(adapter) {
    if (!adapter.abrp) {
        return;
    }
    for (const vin of adapter.abrp.getConfiguredVins()) {
        const data = {};
        for (const key of [...abrp_1.BMW_SOC_KEYS, ...abrp_1.BMW_AUX_KEYS]) {
            const base = `${vin}.stream.${key}`;
            const [valueState, timestampState] = await Promise.all([adapter.getStateAsync(`${base}.value`), adapter.getStateAsync(`${base}.timestamp`)]);
            if (valueState?.val !== null && valueState?.val !== undefined && typeof timestampState?.val === 'string') {
                data[key] = { value: valueState.val, timestamp: timestampState.val };
            }
        }
        try {
            const result = adapter.abrp.handleTelemetry(vin, data);
            if (result.queued) {
                adapter.log.info(`Queued last-known SoC for ABRP startup initialization (${vin})`);
            }
        }
        catch (error) {
            adapter.log.warn(`ABRP startup initialization failed for ${vin}: ${(0, errors_1.errorMessage)(error)}`);
        }
    }
}
async function createAbrpStates(adapter, vin) {
    if (!adapter.abrp?.hasVehicle(vin)) {
        return;
    }
    await adapter.extendObject(vin, {
        type: 'device',
        common: { name: vin },
        native: {},
    });
    await adapter.extendObject(`${vin}.abrp`, {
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
        };
        if (state.unit) {
            common.unit = state.unit;
        }
        await adapter.extendObject(`${vin}.abrp.${state.id}`, { type: 'state', common, native: {} });
    }
    await adapter.setStateAsync(`${vin}.abrp.status`, 'waiting', true);
}
async function updateAbrpStatus(adapter, vin, event) {
    if (!adapter.abrp?.hasVehicle(vin)) {
        return;
    }
    const base = `${(0, abrp_1.normalizeVin)(vin)}.abrp`;
    if (event.type === 'attempt') {
        adapter.log.debug(`Sending ABRP telemetry for ${vin}${event.telemetry ? `: SoC ${event.telemetry.soc}%` : ''}`);
        await adapter.setStateAsync(`${base}.lastAttempt`, new Date().toISOString(), true);
        await adapter.setStateAsync(`${base}.status`, 'waiting', true);
    }
    else if (event.type === 'success') {
        await adapter.setStateAsync(`${base}.lastSuccess`, new Date().toISOString(), true);
        if (event.telemetry) {
            await adapter.setStateAsync(`${base}.lastSoc`, event.telemetry.soc, true);
        }
        await adapter.setStateAsync(`${base}.lastError`, '', true);
        await adapter.setStateAsync(`${base}.status`, 'ok', true);
        const successMessage = `ABRP accepted telemetry for ${vin}${event.telemetry ? `: SoC ${event.telemetry.soc}%` : ''}`;
        if (adapter.abrpConnectedVins.has((0, abrp_1.normalizeVin)(vin))) {
            adapter.log.debug(successMessage);
        }
        else {
            adapter.abrpConnectedVins.add((0, abrp_1.normalizeVin)(vin));
            adapter.log.info(successMessage);
        }
    }
    else if (event.type === 'error') {
        const message = event.message || 'ABRP telemetry error';
        adapter.log.warn(`ABRP telemetry failed for ${vin}: ${message}`);
        await adapter.setStateAsync(`${base}.lastError`, message, true);
        await adapter.setStateAsync(`${base}.status`, 'error', true);
    }
    else if (event.type === 'waiting') {
        if (event.message) {
            adapter.log.warn(`ABRP telemetry waiting for ${vin}: ${event.message}`);
            await adapter.setStateAsync(`${base}.lastError`, event.message, true);
        }
        await adapter.setStateAsync(`${base}.status`, 'waiting', true);
    }
}
//# sourceMappingURL=abrpStates.js.map