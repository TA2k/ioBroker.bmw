/**
 * Adapter-side Spritmonitor integration: service setup from the config, the
 * plug state restored from stored states, and the `<vin>.spritmonitor.*` states.
 */
import { BMW_PLUG_KEYS, SpritmonitorService, normalizeVin, type HomeLocation, type SpritmonitorStatusEvent } from './spritmonitor';
import { API_QUOTA_LIMIT } from './cardataApi';
import type { BmwAdapterHost } from './adapterHost';
import type { StoredTelematicMap } from './types';

/** Adapter members used by the Spritmonitor integration. */
export type SpritmonitorStatesHost = Pick<
  BmwAdapterHost,
  | 'apiCalls'
  | 'carDataQuotaBlockedUntil'
  | 'clearTimeout'
  | 'config'
  | 'createSpritmonitorStates'
  | 'extendObject'
  | 'fetchChargingHistory'
  | 'getStateAsync'
  | 'getStatesAsync'
  | 'getForeignObjectAsync'
  | 'log'
  | 'setStateAsync'
  | 'setTimeout'
  | 'spritmonitor'
  | 'updateQuotaStates'
  | 'updateSpritmonitorStatus'
>;

/**
 * Initialize the optional Spritmonitor charging log without affecting BMW startup.
 *
 * @param adapter - The adapter instance.
 */
export async function initializeSpritmonitor(adapter: SpritmonitorStatesHost): Promise<void> {
  const enabled = adapter.config.spritmonitorEnabled === true;
  const home = enabled ? await readHomeLocation(adapter) : null;
  adapter.spritmonitor = new SpritmonitorService({
    enabled,
    vehicles: adapter.config.spritmonitorVehicles,
    home,
    currency: typeof adapter.config.spritmonitorCurrency === 'string' ? adapter.config.spritmonitorCurrency : 'EUR',
    fetchHistory: async (vin, from, to) => {
      const history = await adapter.fetchChargingHistory(vin, from.toISOString(), to.toISOString());
      return history ? history.data : null;
    },
    quota: () => ({
      remaining: adapter.updateQuotaStates().remaining,
      blocked: adapter.carDataQuotaBlockedUntil > Date.now(),
    }),
    loadLog: async vin => {
      const state = await adapter.getStateAsync(`${vin}.spritmonitor.sentLog`);
      return typeof state?.val === 'string' ? state.val : null;
    },
    saveLog: async (vin, json) => {
      await adapter.setStateAsync(`${vin}.spritmonitor.sentLog`, json, true);
    },
    onStatus: (vin, event) => adapter.updateSpritmonitorStatus(vin, event),
    log: {
      info: message => adapter.log.info(message),
      warn: message => adapter.log.warn(message),
      debug: message => adapter.log.debug(message),
    },
    setTimeoutFn: (callback, delay) => adapter.setTimeout(callback, delay),
    clearTimeoutFn: timer => adapter.clearTimeout(timer as ioBroker.Timeout | undefined),
  });

  // A vehicle that is not sending forgets what it sent: switched on again, it
  // starts from then, rather than back-filling the charges of the break.
  const vins = adapter.spritmonitor.getConfiguredVins();
  const stored = await adapter.getStatesAsync('*.spritmonitor.sentLog');
  for (const [id, state] of Object.entries(stored ?? {})) {
    const parts = id.split('.');
    const vin = parts[parts.length - 3];
    if (state?.val && !vins.includes(vin)) {
      await adapter.setStateAsync(id, '', true);
      adapter.log.debug(`Spritmonitor: ${vin} no longer sends; its sent log was reset`);
    }
  }

  if (!enabled) {
    adapter.log.debug('Spritmonitor charging log is disabled');
    return;
  }
  if (vins.length === 0) {
    adapter.log.warn('Spritmonitor charging log is enabled but no enabled VIN/token row is configured');
    return;
  }
  adapter.log.info(
    `Spritmonitor charging log enabled for ${vins.length} vehicle(s); each finished charge costs one of the ${API_QUOTA_LIMIT} daily BMW CarData calls`,
  );
  if (!home && vins.some(vin => adapter.spritmonitor?.runs.get(vin)?.config.homePrice !== null)) {
    adapter.log.warn(
      "Spritmonitor: a home price is set, but ioBroker's own location is not (System settings → Main settings), so no charge can be told to be a home charge and none gets a price",
    );
  }

  // Like the ABRP states: created from the local configuration, before BMW
  // vehicle discovery, so they exist during a CU-429 quota lockout too.
  for (const vin of vins) {
    await adapter.createSpritmonitorStates(vin);
  }
  await adapter.spritmonitor.start();

  for (const vin of vins) {
    const data: StoredTelematicMap = {};
    for (const key of BMW_PLUG_KEYS) {
      const base = `${vin}.stream.${key}`;
      const [valueState, timestampState] = await Promise.all([adapter.getStateAsync(`${base}.value`), adapter.getStateAsync(`${base}.timestamp`)]);
      if (valueState?.val !== null && valueState?.val !== undefined && typeof timestampState?.val === 'string') {
        data[key] = { value: valueState.val, timestamp: timestampState.val };
      }
    }
    adapter.spritmonitor.seedPlug(vin, data);
  }
}

/**
 * ioBroker's own location from the system settings, where home charges happen.
 *
 * @param adapter - The adapter instance.
 * @returns Location, or null when it is not set.
 */
async function readHomeLocation(adapter: SpritmonitorStatesHost): Promise<HomeLocation | null> {
  try {
    const config = await adapter.getForeignObjectAsync('system.config');
    const common: unknown = config?.common;
    const read = (key: string): number => Number(common && typeof common === 'object' ? Reflect.get(common, key) : NaN);
    const latitude = read('latitude');
    const longitude = read('longitude');
    if (
      Number.isFinite(latitude) &&
      Number.isFinite(longitude) &&
      (latitude !== 0 || longitude !== 0) &&
      Math.abs(latitude) <= 90 &&
      Math.abs(longitude) <= 180
    ) {
      return { latitude, longitude };
    }
  } catch {
    // No location: no charge counts as a home charge.
  }
  return null;
}

/**
 * Create the Spritmonitor status, sent-log and check-now states for a configured VIN.
 *
 * @param adapter - The adapter instance.
 * @param vin - Vehicle VIN.
 */
export async function createSpritmonitorStates(adapter: SpritmonitorStatesHost, vin: string): Promise<void> {
  if (!adapter.spritmonitor?.hasVehicle(vin)) {
    return;
  }

  await adapter.extendObject(vin, {
    type: 'device',
    common: { name: vin },
    native: {},
  });

  await adapter.extendObject(`${vin}.spritmonitor`, {
    type: 'channel',
    common: { name: 'Spritmonitor.de charging log' },
    native: {},
  });

  const states = [
    { id: 'status', name: 'Spritmonitor status', type: 'string', role: 'text', read: true, write: false, def: 'waiting' },
    { id: 'lastSuccess', name: 'Last charge filed in Spritmonitor', type: 'string', role: 'date', read: true, write: false, def: '' },
    { id: 'lastEntryId', name: 'Spritmonitor id of the last filed charge', type: 'number', role: 'value', read: true, write: false, def: 0 },
    { id: 'lastError', name: 'Last Spritmonitor error', type: 'string', role: 'text', read: true, write: false, def: '' },
    { id: 'sentLog', name: 'Charges already sent (internal)', type: 'string', role: 'json', read: true, write: false, def: '' },
    {
      id: 'checkNow',
      name: 'Ask BMW for new charges now (one CarData call)',
      type: 'boolean',
      role: 'button',
      read: false,
      write: true,
      def: false,
    },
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
    await adapter.extendObject(`${vin}.spritmonitor.${state.id}`, { type: 'state', common, native: {} });
  }
}

/**
 * Reflect a Spritmonitor event in the vehicle's states.
 *
 * @param adapter - The adapter instance.
 * @param vin - Vehicle VIN.
 * @param event - Status event.
 */
export async function updateSpritmonitorStatus(adapter: SpritmonitorStatesHost, vin: string, event: SpritmonitorStatusEvent): Promise<void> {
  if (!adapter.spritmonitor?.hasVehicle(vin)) {
    return;
  }
  const base = `${normalizeVin(vin)}.spritmonitor`;
  await adapter.setStateAsync(`${base}.status`, event.status, true);
  if (event.status === 'ok') {
    await adapter.setStateAsync(`${base}.lastSuccess`, new Date().toISOString(), true);
    if (event.entryId !== undefined) {
      await adapter.setStateAsync(`${base}.lastEntryId`, event.entryId, true);
    }
    await adapter.setStateAsync(`${base}.lastError`, '', true);
  } else if (event.message) {
    await adapter.setStateAsync(`${base}.lastError`, event.message, true);
  }
}
