/**
 * Vehicle discovery via the CarData mappings endpoint and the per-vehicle object tree.
 */
import type { BmwAdapterHost } from './adapterHost';
import type { VehicleMapping } from './types';
import { asRequestError, errorMessage } from './errors';
import { isDebugLogEnabled } from './logLevel';

/** Adapter members used for vehicle discovery and the vehicle object tree. */
export type VehiclesHost = Pick<
  BmwAdapterHost,
  | 'carDataApiBase'
  | 'cleanObjects'
  | 'config'
  | 'createAbrpStates'
  | 'createSpritmonitorStates'
  | 'createVehicleStates'
  | 'delObjectAsync'
  | 'discoverySucceeded'
  | 'extendObject'
  | 'getObjectAsync'
  | 'handleRemoteApiCall'
  | 'initialLogin'
  | 'log'
  | 'makeCarDataApiRequest'
  | 'session'
  | 'setState'
  | 'sleep'
  | 'vinArray'
>;

/**
 * Discover vehicles from the CarData mappings endpoint.
 *
 * @param adapter - The adapter instance.
 * @param firstStart - True on the first discovery pass after adapter start.
 */
export async function getVehiclesv2(adapter: VehiclesHost, firstStart: boolean): Promise<void> {
  const headers = {
    Authorization: `Bearer ${adapter.session.access_token}`,
    'x-version': 'v1',
    Accept: 'application/json',
  };

  adapter.log.debug('Fetching BMW CarData vehicle mappings');
  await adapter
    .makeCarDataApiRequest<VehicleMapping[]>(
      {
        method: 'get',
        url: `${adapter.carDataApiBase}/customers/vehicles/mappings`,
        headers: headers,
      },
      'fetch vehicle mappings',
    )
    .then(async res => {
      if (isDebugLogEnabled(adapter.log)) {
        adapter.log.debug(JSON.stringify(res.data));
      }
      const mappings = res.data;

      if (!Array.isArray(mappings)) {
        adapter.log.warn('Unexpected BMW CarData vehicle mappings response');
        return;
      }

      adapter.discoverySucceeded = true;

      if (firstStart) {
        adapter.log.info(`Found ${mappings.length} BMW vehicles`);
      }

      if (mappings.length === 0) {
        adapter.log.info(`No BMW vehicles found in CarData mappings`);
        return;
      }

      for (const mapping of mappings) {
        if (mapping.vin) {
          const vin = mapping.vin;

          // Check ignore list
          if (adapter.config.ignorelist) {
            const ignoreListArray = adapter.config.ignorelist.replace(/\s/g, '').split(',');
            if (ignoreListArray.includes(vin)) {
              adapter.log.info(`Ignoring ${vin} (in ignore list)`);
              continue;
            }
          }

          if (adapter.vinArray.includes(vin)) {
            adapter.log.debug(`Vehicle ${vin} already registered, skipping duplicate discovery`);
            continue;
          }

          adapter.vinArray.push(vin);
          adapter.log.info(`Added vehicle: ${vin}`);
          if (firstStart) {
            void adapter.cleanObjects(vin);
          }

          // Create complete vehicle structure (device, states, channels, and remotes)
          await adapter.createVehicleStates(vin);

          // Fetch basicData only after real login (not adapter restart)
          if (adapter.initialLogin) {
            try {
              await adapter.handleRemoteApiCall(vin, 'basicData');
              adapter.log.info(`✓ BasicData fetched for ${vin} after initial login`);
            } catch (error) {
              adapter.log.warn(`Failed to fetch basicData for ${vin} after initial login: ${errorMessage(error)}`);
            }
          }
        }
      }
    })
    .catch((caught: unknown) => {
      const error = asRequestError(caught);
      adapter.log.error(`BMW CarData vehicle discovery failed: ${error.message}`);
      if (error.response) {
        adapter.log.error(`Response: ${JSON.stringify(error.response.data)}`);
        if (error.response.status === 403 || error.response.status === 429) {
          adapter.log.warn(`Rate limit exceeded or access denied`);
        }
      }
    });

  // Reset initialLogin flag after processing all vehicles
  if (adapter.initialLogin) {
    adapter.initialLogin = false;
    adapter.log.info(`Initial login basicData fetching completed`);
  }

  await adapter.sleep(2000);
}

/**
 * Create complete vehicle structure including basic states and remote buttons
 *
 * @param adapter - The adapter instance.
 * @param vin - The vehicle VIN
 */
export async function createVehicleStates(adapter: VehiclesHost, vin: string): Promise<void> {
  // Create vehicle device
  await adapter.extendObject(vin, {
    type: 'device',
    common: {
      name: vin, // Will be updated with model name when basic data is fetched
    },
    native: {},
  });

  // Create VIN state
  await adapter.extendObject(`${vin}.vin`, {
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
  await adapter.setState(`${vin}.vin`, vin, true);

  // Create main folder structure
  await adapter.extendObject(`${vin}.api`, {
    type: 'channel',
    common: {
      name: 'API Data (Periodic Updates)',
    },
    native: {},
  });

  await adapter.extendObject(`${vin}.stream`, {
    type: 'channel',
    common: {
      name: 'Stream Data (Real-time MQTT)',
    },
    native: {},
  });

  await adapter.createAbrpStates(vin);
  await adapter.createSpritmonitorStates(vin);

  // Create lastAPIUpdate state for telematic API updates
  await adapter.extendObject(`${vin}.lastStreamViaAPIUpdate`, {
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
  await adapter.extendObject(`${vin}.lastStreamUpdate`, {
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
  await adapter.extendObject(`${vin}.remote`, {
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
    await adapter.extendObject(`${vin}.remote.${endpoint.name}`, {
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
  void adapter.delObjectAsync(`${vin}.lastUpdate`);
}

/**
 * Function to clean up old states from previous adapter versions
 *
 * @param adapter - The adapter instance.
 * @param vin - The vehicle VIN
 */
export async function cleanObjects(adapter: VehiclesHost, vin: string): Promise<void> {
  // Check if this is an upgrade from old version by looking for remotev2 states
  const remoteState = await adapter.getObjectAsync(`${vin}.remotev2`);
  if (remoteState) {
    adapter.log.info(`Cleaning old states for ${vin} (upgrading from previous version)`);

    // Delete all old state structures recursively
    await adapter.delObjectAsync(vin, { recursive: true });

    // Create fresh vehicle device
    await adapter.extendObject(vin, {
      type: 'device',
      common: { name: vin },
      native: {},
    });
  } else {
    // Standard cleanup for existing CarData installations
    const oldProperties = await adapter.getObjectAsync(`${vin}.properties`);
    if (oldProperties) {
      adapter.log.debug(`Clean old states ${vin}`);
      await adapter.delObjectAsync(`${vin}.statusv1`, { recursive: true });
      await adapter.delObjectAsync(`${vin}.lastTrip`, { recursive: true });
      await adapter.delObjectAsync(`${vin}.allTrips`, { recursive: true });
      await adapter.delObjectAsync(`${vin}.status`, { recursive: true });
      await adapter.delObjectAsync(`${vin}.properties`, { recursive: true });
      await adapter.delObjectAsync(`${vin}.capabilities`, { recursive: true });
      await adapter.delObjectAsync(`${vin}.chargingprofile`, { recursive: true });
      await adapter.delObjectAsync(`${vin}.serviceExecutionHistory`, { recursive: true });
      await adapter.delObjectAsync(`${vin}.apiV2`, { recursive: true });
      await adapter.delObjectAsync(`${vin}.remote`, { recursive: true });
    }
  }

  // Clean up old global states
  await adapter.delObjectAsync(`_DatenNeuLaden`);
  await adapter.delObjectAsync(`_LetzterDatenabrufOK`);
  await adapter.delObjectAsync(`_LetzerFehler`);

  // Clean up old authentication objects (v3.x used different auth structure)
  const oldAuthObjects = await adapter.getObjectAsync(`auth`);
  if (oldAuthObjects) {
    adapter.log.info(`Cleaning up complete old auth folder from previous version`);
    await adapter.delObjectAsync(`auth`, { recursive: true });
  }
}
