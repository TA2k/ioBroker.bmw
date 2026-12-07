/**
 * Adapter-side ABRP integration: service setup from the config, startup seeding
 * from stored states and the `<vin>.abrp.*` status states.
 */
import {
  BMW_AUX_KEYS,
  BMW_SOC_KEYS,
  AbrpTelemetryService,
  normalizeVehicleTokens,
  normalizeVin,
  recoverDoubleEncryptedVehicleTokens,
  type AbrpStatusEvent,
} from './abrp';
import type { BmwAdapterHost } from './adapterHost';
import type { StoredTelematicMap } from './types';
import { errorMessage } from './errors';

/** Adapter members used by the ABRP integration. */
export type AbrpStatesHost = Pick<
  BmwAdapterHost,
  | 'abrp'
  | 'abrpConnectedVins'
  | 'clearTimeout'
  | 'config'
  | 'createAbrpStates'
  | 'decrypt'
  | 'extendObject'
  | 'getStateAsync'
  | 'log'
  | 'setStateAsync'
  | 'setTimeout'
  | 'updateAbrpStatus'
>;

/**
 * Initialize the optional ABRP telemetry service without affecting BMW startup.
 *
 * @param adapter - The adapter instance.
 */
export async function initializeAbrp(adapter: AbrpStatesHost): Promise<void> {
  const enabled = adapter.config.abrpEnabled === true;
  const apiKey = typeof adapter.config.abrpApiKey === 'string' ? adapter.config.abrpApiKey.trim() : '';
  const recovery = recoverDoubleEncryptedVehicleTokens(adapter.config.abrpVehicles, value => adapter.decrypt(value));
  const abrpVehicles = recovery.vehicles;
  const vehicleTokens = normalizeVehicleTokens(abrpVehicles);

  adapter.abrp = new AbrpTelemetryService({
    enabled,
    apiKey,
    vehicles: abrpVehicles,
    setTimeoutFn: (callback, delay) => adapter.setTimeout(callback, delay),
    clearTimeoutFn: timer => adapter.clearTimeout(timer as ioBroker.Timeout | undefined),
    onStatus: (vin, event) => adapter.updateAbrpStatus(vin, event),
    onRequestDebug: message => adapter.log.debug(message),
  });

  if (!enabled) {
    adapter.log.debug('ABRP live telemetry is disabled');
    return;
  }
  if (recovery.recovered > 0) {
    adapter.log.warn(
      `Recovered ${recovery.recovered} ABRP Generic token(s) from legacy double encryption. Re-enter and save each token once to migrate the stored configuration.`,
    );
  }
  if (!apiKey) {
    adapter.log.warn('ABRP live telemetry is enabled but no Telemetry API key is configured');
  }
  if (vehicleTokens.size === 0) {
    adapter.log.warn('ABRP live telemetry is enabled but no enabled VIN/Generic token mapping is configured');
  } else {
    adapter.log.info(`ABRP live telemetry enabled for ${vehicleTokens.size} vehicle(s); shared limit is 2 requests per second per API key`);
  }

  // These diagnostics depend only on the locally configured VINs. Create them
  // before BMW vehicle discovery so they remain available during CU-429 quota
  // lockouts and after a user deletes the ABRP object channel manually.
  for (const vin of adapter.abrp.getConfiguredVins()) {
    await adapter.createAbrpStates(vin);
  }
}

/**
 * Queue one last-known SoC per configured vehicle after an adapter restart.
 *
 * @param adapter - The adapter instance.
 */
export async function seedAbrpFromStoredStates(adapter: AbrpStatesHost): Promise<void> {
  if (!adapter.abrp) {
    return;
  }

  for (const vin of adapter.abrp.getConfiguredVins()) {
    const data: StoredTelematicMap = {};
    for (const key of [...BMW_SOC_KEYS, ...BMW_AUX_KEYS]) {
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
    } catch (error) {
      adapter.log.warn(`ABRP startup initialization failed for ${vin}: ${errorMessage(error)}`);
    }
  }
}

/**
 * Create ABRP status and manual-send states for a configured VIN.
 *
 * @param adapter - The adapter instance.
 * @param vin - Vehicle VIN.
 */
export async function createAbrpStates(adapter: AbrpStatesHost, vin: string): Promise<void> {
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
    } as ioBroker.StateCommon;
    if (state.unit) {
      common.unit = state.unit;
    }
    await adapter.extendObject(`${vin}.abrp.${state.id}`, { type: 'state', common, native: {} });
  }
  await adapter.setStateAsync(`${vin}.abrp.status`, 'waiting', true);
}

/**
 * Reflect sanitized ABRP delivery status in ioBroker states.
 *
 * @param adapter - The adapter instance.
 * @param vin - Vehicle VIN.
 * @param event - Delivery event.
 */
export async function updateAbrpStatus(adapter: AbrpStatesHost, vin: string, event: AbrpStatusEvent): Promise<void> {
  if (!adapter.abrp?.hasVehicle(vin)) {
    return;
  }
  const base = `${normalizeVin(vin)}.abrp`;
  if (event.type === 'attempt') {
    adapter.log.debug(`Sending ABRP telemetry for ${vin}${event.telemetry ? `: SoC ${event.telemetry.soc}%` : ''}`);
    await adapter.setStateAsync(`${base}.lastAttempt`, new Date().toISOString(), true);
    await adapter.setStateAsync(`${base}.status`, 'waiting', true);
  } else if (event.type === 'success') {
    await adapter.setStateAsync(`${base}.lastSuccess`, new Date().toISOString(), true);
    if (event.telemetry) {
      await adapter.setStateAsync(`${base}.lastSoc`, event.telemetry.soc, true);
    }
    await adapter.setStateAsync(`${base}.lastError`, '', true);
    await adapter.setStateAsync(`${base}.status`, 'ok', true);
    const successMessage = `ABRP accepted telemetry for ${vin}${event.telemetry ? `: SoC ${event.telemetry.soc}%` : ''}`;
    if (adapter.abrpConnectedVins.has(normalizeVin(vin))) {
      adapter.log.debug(successMessage);
    } else {
      adapter.abrpConnectedVins.add(normalizeVin(vin));
      adapter.log.info(successMessage);
    }
  } else if (event.type === 'error') {
    const message = event.message || 'ABRP telemetry error';
    adapter.log.warn(`ABRP telemetry failed for ${vin}: ${message}`);
    await adapter.setStateAsync(`${base}.lastError`, message, true);
    await adapter.setStateAsync(`${base}.status`, 'error', true);
  } else if (event.type === 'waiting') {
    if (event.message) {
      adapter.log.warn(`ABRP telemetry waiting for ${vin}: ${event.message}`);
      await adapter.setStateAsync(`${base}.lastError`, event.message, true);
    }
    await adapter.setStateAsync(`${base}.status`, 'waiting', true);
  }
}
