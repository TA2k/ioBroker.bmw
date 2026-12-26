/**
 * BMW CarData telematic container lifecycle (reuse, validate, staged creation,
 * cleanup) and telematic data retrieval.
 */
import * as fs from 'node:fs';
import type { AxiosResponse } from 'axios';
import type { BmwAdapterHost } from './adapterHost';
import { isDebugLogEnabled } from './logLevel';
import type {
  BmwContainer,
  ContainerCreateResponse,
  ContainerListResponse,
  TelematicCatalogueItem,
  TelematicContainerResponse,
  TelematicDataMap,
} from './types';
import { asRequestError, errorMessage } from './errors';
import { REDUCED_TELEMATIC_KEYS, TELEMATIC_CONTAINER_VERSION, TELEMATIC_JSON_PATH } from './telematicCatalogue';

/** Adapter members used for the telematic container. */
export type TelematicContainerHost = Pick<
  BmwAdapterHost,
  | 'abrp'
  | 'carDataApiBase'
  | 'cleanupAllContainers'
  | 'config'
  | 'containerId'
  | 'createTelematicContainer'
  | 'delObjectAsync'
  | 'extendObject'
  | 'getStateAsync'
  | 'getTelematicContainer'
  | 'log'
  | 'makeCarDataApiRequest'
  | 'processTelematicData'
  | 'session'
  | 'setState'
  | 'telematicFetchError'
  | 'vinArray'
>;

/**
 * Clean up existing containers that start with "ioBroker"
 *
 * @param adapter - The adapter instance.
 */
export async function cleanupAllContainers(adapter: TelematicContainerHost): Promise<boolean> {
  try {
    const headers = {
      Authorization: `Bearer ${adapter.session.access_token}`,
      'x-version': 'v1',
      Accept: 'application/json',
    };

    adapter.log.info(`Cleaning up existing ioBroker containers...`);

    // Get all existing containers
    const response = await adapter.makeCarDataApiRequest<ContainerListResponse>(
      {
        method: 'get',
        url: `${adapter.carDataApiBase}/customers/containers`,
        headers: headers,
      },
      'list containers',
    );

    const containers: BmwContainer[] = response.data.containers || [];
    // DELETED containers are already gone (they only linger in the list until BMW purges
    // them after 29 days); re-deleting them wastes API calls against the daily quota.
    const ioBrokerContainers = containers.filter((container: BmwContainer) => container.state !== 'DELETED');

    adapter.log.info(`Found ${containers.length} total containers, ${ioBrokerContainers.length} to delete`);

    // Delete only ioBroker containers
    for (const container of ioBrokerContainers) {
      try {
        await adapter.makeCarDataApiRequest(
          {
            method: 'delete',
            url: `${adapter.carDataApiBase}/customers/containers/${container.containerId}`,
            headers: headers,
          },
          `delete container ${container.containerId}`,
        );
        adapter.log.debug(`Deleted ioBroker container: ${container.containerId} (${container.name})`);
      } catch (error) {
        adapter.log.warn(`Failed to delete container ${container.containerId}: ${errorMessage(error)}`);
      }
    }

    adapter.log.info(`Container cleanup completed - deleted ${ioBrokerContainers.length} ioBroker containers`);
    return true;
  } catch (caught) {
    const error = asRequestError(caught);
    adapter.log.error(`Failed to cleanup containers: ${error.message}`);
    if (error.response) {
      adapter.log.error(`Response: ${JSON.stringify(error.response.data)}`);
    }
    return false;
  }
}

/**
 * Create a new telematic container. Uses all technical identifiers from
 * telematic.json, or a reduced curated set when config.reducedContainer is enabled
 * (in which case all existing containers are deleted first).
 *
 * @param adapter - The adapter instance.
 */
export async function createTelematicContainer(adapter: TelematicContainerHost): Promise<boolean> {
  try {
    const reducedContainer = adapter.config.reducedContainer === true;

    const headers = {
      Authorization: `Bearer ${adapter.session.access_token}`,
      'x-version': 'v1',
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };

    // In reduced mode, always start clean: delete all existing containers and
    // create a fresh reduced container. This avoids reusing a previously created
    // full container and frees up the 10-container limit.
    if (reducedContainer) {
      adapter.log.info(`Reduced container mode enabled - deleting all existing containers before creating a reduced one`);
      await adapter.cleanupAllContainers();
      await adapter.delObjectAsync('containerInfo.containerId').catch(() => {});
      adapter.containerId = null;
    }

    // Check if we already have a stored container ID (skipped in reduced mode)
    const storedContainerId = reducedContainer ? null : await adapter.getStateAsync('containerInfo.containerId');
    if (storedContainerId && storedContainerId.val) {
      adapter.containerId = storedContainerId.val as string;
      adapter.log.info(`Using existing container ID: ${adapter.containerId}`);

      // Inspect the stored container against the account's container list. This logs
      // details (name, state, purpose/version/type) for diagnostics and replaces only an
      // outdated reduced container or a non-ACTIVE one; full containers are kept untouched.
      // Non-fatal: on any error we just skip the check.
      try {
        const listResponse = await adapter.makeCarDataApiRequest<ContainerListResponse>(
          {
            method: 'get',
            url: `${adapter.carDataApiBase}/customers/containers`,
            headers: headers,
          },
          'list containers',
        );
        const existingContainers: BmwContainer[] = listResponse.data?.containers || [];
        const activeCount = existingContainers.filter((container: BmwContainer) => container.state === 'ACTIVE').length;
        adapter.log.debug(`Account has ${existingContainers.length}/10 containers (${activeCount} ACTIVE)`);
        for (const container of existingContainers) {
          const marker = container.containerId === adapter.containerId ? ' <- active' : '';
          adapter.log.debug(`Container ${container.containerId} state=${container.state} name=${container.name} purpose=${container.purpose}${marker}`);
        }

        const activeContainer = existingContainers.find((container: BmwContainer) => container.containerId === adapter.containerId);
        if (activeContainer) {
          // The list endpoint returns name and purpose but NOT technicalDescriptors, so the
          // key set of an existing container cannot be read back (evcc confirms this). We
          // identify outdated containers by the version marker we wrote into their purpose:
          // any container missing the current marker predates the current descriptor set
          // (e.g. the old full-catalogue container that BMW now rejects on retrieval with
          // CU-400) and is deleted and recreated. Containers that are no longer ACTIVE are
          // replaced too.
          const purpose = activeContainer.purpose || '';
          const isCurrentVersion = purpose.includes(`[${TELEMATIC_CONTAINER_VERSION}]`);
          const isReducedContainer = /reduced container/i.test(purpose);
          adapter.log.info(
            `Active container ${adapter.containerId}: state=${activeContainer.state} version=${isCurrentVersion ? TELEMATIC_CONTAINER_VERSION : 'older'} type=${isReducedContainer ? 'reduced' : 'full'} name=${activeContainer.name}`,
          );

          const replaceDead = activeContainer.state !== 'ACTIVE';
          const replaceOutdated = !isCurrentVersion;
          if (replaceDead || replaceOutdated) {
            adapter.log.warn(
              `Replacing container ${adapter.containerId}: ${replaceDead ? `state=${activeContainer.state} (not ACTIVE)` : `outdated (missing ${TELEMATIC_CONTAINER_VERSION} marker)`}. Deleting and creating a new one.`,
            );
            try {
              await adapter.makeCarDataApiRequest(
                {
                  method: 'delete',
                  url: `${adapter.carDataApiBase}/customers/containers/${adapter.containerId}`,
                  headers: headers,
                },
                `delete outdated container ${adapter.containerId}`,
              );
            } catch (deleteError) {
              adapter.log.warn(`Failed to delete outdated container ${adapter.containerId}: ${errorMessage(deleteError)}`);
            }
            await adapter.delObjectAsync('containerInfo.containerId').catch(() => {});
            adapter.containerId = null;
          }
        } else {
          adapter.log.warn(`Stored container ID ${adapter.containerId} not found in the account container list - will recreate`);
          await adapter.delObjectAsync('containerInfo.containerId').catch(() => {});
          adapter.containerId = null;
        }
      } catch (inspectError) {
        adapter.log.debug(`Could not inspect stored container: ${errorMessage(inspectError)}`);
      }
    }

    if (adapter.containerId) {
      // Test if the existing container is still valid by attempting real telematic data fetching
      try {
        // Container exists, now test with real telematic data fetching if we have vehicles
        if (adapter.vinArray && adapter.vinArray.length > 0) {
          adapter.log.debug(`Testing container ${adapter.containerId} with real telematic data fetch`);

          // Try to validate container by fetching data for any available vehicle
          let containerValid = false;
          for (const vin of adapter.vinArray) {
            // Once validated, only additional ABRP vehicles still need a startup value.
            if (containerValid && !adapter.abrp?.hasVehicle(vin)) {
              continue;
            }
            try {
              const telematicData = await adapter.getTelematicContainer(vin, adapter.containerId);
              if (telematicData && telematicData.telematicData) {
                // Store validation data and forward a fresh configured SoC to ABRP.
                await adapter.processTelematicData(vin, telematicData.telematicData);

                // Update lastAPIUpdate timestamp
                await adapter.setState(`${vin}.lastStreamViaAPIUpdate`, new Date().toISOString(), true);

                adapter.log.info(
                  `Existing container is valid and working - retrieved ${Object.keys(telematicData.telematicData).length} telematic data points`,
                );
                containerValid = true;
              }
            } catch (vinError) {
              adapter.log.debug(`Container validation failed for ${vin}: ${errorMessage(vinError)}`);
              // Continue testing with other vehicles
            }
          }

          if (containerValid) {
            return true;
          }
          // Retrieval failed for every VIN. The container was just confirmed ACTIVE and
          // current in the account list above, so a failed fetch does not by itself mean
          // the container is broken. Only CU-105 means the containerId is genuinely
          // invalid; any other failure (notably the server-side CU-400 "Bad request" BMW
          // returns on the retrieval endpoint) is treated as transient. In that case the
          // ACTIVE container is preserved and periodic polling retries, instead of deleting
          // and recreating it every restart against the daily request and 10-container limits.
          const fetchError = adapter.telematicFetchError;
          if (fetchError && fetchError.exveErrorId === 'CU-105') {
            adapter.log.warn(`Container ${adapter.containerId} rejected with CU-105 (no longer valid), will recreate`);
          } else {
            const code = fetchError && fetchError.exveErrorId ? ` (${fetchError.exveErrorId})` : '';
            adapter.log.warn(
              `Container ${adapter.containerId} is ACTIVE but telematic retrieval is currently failing${code}. Keeping the existing container; periodic polling will retry.`,
            );
            return true;
          }
        } else {
          adapter.log.info(`Existing container exists, reusing it (no vehicles available for telematic test)`);
          return true;
        }
      } catch (validationError) {
        adapter.log.warn(`Existing container ID ${adapter.containerId} validation failed: ${errorMessage(validationError)}`);
        adapter.log.info(`Will create a new container`);
      }
    }

    // List existing containers before creating a new one. BMW allows a maximum of
    // 10 containers per user (CU-124); at the limit, creation fails. Logging the
    // current containers also helps diagnose CU-403 issues. Skipped in reduced mode
    // because all containers were already deleted above.
    if (!reducedContainer) {
      try {
        const listResponse = await adapter.makeCarDataApiRequest<ContainerListResponse>(
          {
            method: 'get',
            url: `${adapter.carDataApiBase}/customers/containers`,
            headers: headers,
          },
          'list containers',
        );
        const existingContainers: BmwContainer[] = listResponse.data?.containers || [];
        const activeCount = existingContainers.filter((container: BmwContainer) => container.state === 'ACTIVE').length;
        adapter.log.info(`Found ${existingContainers.length}/10 existing containers (${activeCount} ACTIVE) before creating a new one`);
        for (const container of existingContainers) {
          adapter.log.debug(`Existing container: ${container.containerId} state=${container.state} name=${container.name}`);
        }
        // BMW's 10-container limit (CU-124) counts only ACTIVE containers; DELETED/INACTIVE
        // ones linger in the list for 29 days but do not block creation, so only the ACTIVE
        // count gates the cleanup.
        if (activeCount >= 10) {
          adapter.log.warn(`Container limit (10) reached. Cleaning up existing containers before creating a new one.`);
          await adapter.cleanupAllContainers();
        }
      } catch (listError) {
        // Non-fatal: continue to creation, which will surface the real error.
        adapter.log.warn(`Could not list existing containers before creation: ${errorMessage(listError)}`);
      }
    }

    // Read telematic.json file
    const telematicPath = TELEMATIC_JSON_PATH;

    if (!fs.existsSync(telematicPath)) {
      adapter.log.error(`telematic.json file not found`);
      return false;
    }

    const telematicData = JSON.parse(fs.readFileSync(telematicPath, 'utf8')) as TelematicCatalogueItem[];

    // Container descriptor set. Seven catalogue keys are documented as not retrievable
    // via the telematicData endpoint (they return via dedicated endpoints or the BASIC_DATA
    // endpoint); including them in the container is harmless (they return null) but adds
    // nothing, so they are excluded. All other 287 catalogue keys create and retrieve
    // cleanly and carry both streaming and non-streaming values (e.g. charging.level).
    const NON_RETRIEVABLE_KEYS = [
      'vehicle.look.image',
      'vehicle.powertrain.electric.battery.charging.history.sessionsList',
      'vehicle.powertrain.electric.battery.charging.settingsList',
      'vehicle.chassis.axle.wheel.tire.diagnosis',
      'vehicle.vehicleIdentification.basicVehicleData',
      'vehicle.sim.status',
      'vehicle.vehicleIdentification.connectedDriveContractList',
    ];
    const fullDescriptors = telematicData
      .map(item => item.technical_identifier)
      .filter((identifier): identifier is string => !!identifier && !NON_RETRIEVABLE_KEYS.includes(identifier));
    const streamingDescriptors = telematicData
      .filter(item => !!(item.streaming_capable && item.technical_identifier))
      // the filter above guarantees a technical identifier
      .map(item => item.technical_identifier as string);

    // POST a new container with the given descriptors and return the API response so the
    // caller can persist the containerId.
    /**
     * @param descriptors - Technical identifiers to include in the container.
     * @param label - Purpose label written into the container.
     * @returns The axios response of the container create call.
     */
    const postContainer = (descriptors: string[], label: string): Promise<AxiosResponse<ContainerCreateResponse>> =>
      adapter.makeCarDataApiRequest<ContainerCreateResponse>(
        {
          method: 'post',
          url: `${adapter.carDataApiBase}/customers/containers`,
          headers: headers,
          data: {
            name: `ioBroker BMW Telematic Data - ${new Date().toISOString()}`,
            purpose: `${label} [${TELEMATIC_CONTAINER_VERSION}] for BMW telematic data used by ioBroker adapter`,
            technicalDescriptors: descriptors,
          },
        },
        'create telematic container',
      );

    let response: AxiosResponse<ContainerCreateResponse> | undefined;
    if (reducedContainer) {
      adapter.log.info(`Creating REDUCED container with ${REDUCED_TELEMATIC_KEYS.length} technical identifiers`);
      response = await postContainer(REDUCED_TELEMATIC_KEYS, 'Reduced container');
    } else {
      // Staged fallback: the full retrievable set (287) is the primary; on an account
      // that refuses it with CU-403, fall back to the streaming-only set and then to the
      // curated reduced set.
      const tiers = [
        { descriptors: fullDescriptors, label: 'Full container' },
        { descriptors: streamingDescriptors, label: 'Streaming container (auto-fallback)' },
        { descriptors: REDUCED_TELEMATIC_KEYS, label: 'Reduced container (auto-fallback)' },
      ];
      for (let i = 0; i < tiers.length; i++) {
        const tier = tiers[i];
        adapter.log.info(`Creating container (tier ${i + 1}/${tiers.length}) with ${tier.descriptors.length} technical identifiers - ${tier.label}`);
        try {
          response = await postContainer(tier.descriptors, tier.label);
          break;
        } catch (caught) {
          const tierError = asRequestError(caught);
          const status = tierError.response?.status;
          const exveErrorId = tierError.response?.data?.exveErrorId;
          // Only a 403 is retried with a smaller set; on the last tier or any other error
          // we rethrow so the outer catch reports it with the usual CU-403/CU-124 hints.
          if (status === 403 && i < tiers.length - 1) {
            adapter.log.warn(
              `Container creation with ${tier.descriptors.length} keys refused by BMW (${exveErrorId || 'HTTP 403'}). Trying a smaller set (${tiers[i + 1].descriptors.length} keys).`,
            );
            continue;
          }
          throw tierError;
        }
      }
    }

    if (!response) {
      throw new Error('BMW did not return a container creation response');
    }

    adapter.containerId = response.data.containerId;
    adapter.log.info(`Container created successfully with ID: ${adapter.containerId}`);
    if (isDebugLogEnabled(adapter.log)) {
      adapter.log.debug(`Container details: ${JSON.stringify(response.data)}`);
    }

    // Store container ID in adapter state for persistence
    await adapter.extendObject('containerInfo', {
      type: 'channel',
      common: {
        name: 'Container Information',
      },
      native: {},
    });

    await adapter.extendObject('containerInfo.containerId', {
      type: 'state',
      common: {
        name: 'Container ID',
        type: 'string',
        role: 'info',
        read: true,
        write: false,
      },
      native: {},
    });

    await adapter.setState('containerInfo.containerId', adapter.containerId, true);

    // Fetch initial telematic data for all vehicles with new container
    for (const vin of adapter.vinArray) {
      adapter.log.info(`Fetching initial telematic data for ${vin} using new container`);
      try {
        const telematicData = await adapter.getTelematicContainer(vin, adapter.containerId);
        if (telematicData && telematicData.telematicData) {
          // Store telematic data and forward a fresh configured SoC to ABRP.
          await adapter.processTelematicData(vin, telematicData.telematicData);

          // Update lastAPIUpdate timestamp
          await adapter.setState(`${vin}.lastStreamViaAPIUpdate`, new Date().toISOString(), true);

          adapter.log.info(`✓ Initial telematic data fetched for ${vin}: ${Object.keys(telematicData.telematicData).length} data points`);
        } else {
          adapter.log.warn(`No initial telematic data retrieved for ${vin}`);
        }
      } catch (error) {
        adapter.log.error(`Failed to fetch initial telematic data for ${vin}: ${errorMessage(error)}`);
      }
    }
    return true;
  } catch (caught) {
    const error = asRequestError(caught);
    adapter.log.error(`Failed to create telematic container: ${error.message}`);
    if (error.response) {
      const status = error.response.status;
      const exveErrorId = error.response.data?.exveErrorId;
      adapter.log.error(`Response status: ${status}`);
      adapter.log.error(`Response data: ${JSON.stringify(error.response.data)}`);
      adapter.log.error(`Token scope on this session: ${adapter.session?.scope || 'unknown'}`);

      // Targeted hints (CarData Integration Guide v1.6).
      if (status === 403) {
        const hasApiScope = adapter.session?.scope?.includes('cardata:api:read');
        if (exveErrorId === 'CU-103' || !hasApiScope) {
          // CU-103 "The token-scope is not CarData": the token was granted without
          // cardata:api:read. Either the device-code request omitted the scope, or the
          // Client ID is not subscribed to the CarData API in the BMW portal.
          adapter.log.error(
            `HTTP 403 (${exveErrorId || 'CU-103'}) - the token was not granted the CarData scope (granted: ${adapter.session?.scope || 'unknown'}). Subscribe to the CarData API for this Client ID in the BMW portal, then delete the Client ID and re-authorize.`,
          );
        } else {
          adapter.log.error(
            `HTTP 403 (${exveErrorId || 'CU-403'}) on container creation although the token has 'cardata:api:read'. This is a BMW-side authorization refusal on the container endpoint, not a data problem. Known checklist: (1) both CarData API AND CarData Streaming subscribed to this Client ID, (2) you are the PRIMARY user of the VIN, (3) fewer than 10 containers exist on the account. If all apply, this is likely a BMW backend/entitlement issue - report it with this log.`,
          );
        }
      } else if (exveErrorId === 'CU-124') {
        adapter.log.error(
          `Container limit reached (max 10 per user). Delete unused containers - the adapter can clean up its own containers via cleanupAllContainers.`,
        );
      }
    }
    return false;
  }
}

/**
 * Get telematic container data for a specific vehicle
 *
 * @param adapter - The adapter instance.
 * @param vin - The vehicle VIN
 * @param containerId - The container ID to retrieve data from
 */
export async function getTelematicContainer(
  adapter: TelematicContainerHost,
  vin: string,
  containerId: string | null,
): Promise<TelematicContainerResponse | null> {
  // Reset before each attempt; the catch block records the structured error so
  // callers (notably container validation) can tell a genuinely invalid container
  // (CU-105) apart from a transient/server-side rejection (e.g. CU-400).
  adapter.telematicFetchError = null;
  try {
    const headers = {
      Authorization: `Bearer ${adapter.session.access_token}`,
      'x-version': 'v1',
      Accept: 'application/json',
    };

    adapter.log.debug(`Retrieving telematic data for VIN: ${vin}, Container ID: ${containerId}`);

    const response = await adapter.makeCarDataApiRequest<TelematicContainerResponse>(
      {
        method: 'get',
        url: `${adapter.carDataApiBase}/customers/vehicles/${vin}/telematicData`,
        headers: headers,
        params: {
          containerId: containerId,
        },
      },
      `get telematic data for ${vin}`,
    );

    // Filter out telematic data entries with null timestamps (not relevant for the car)
    if (response.data.telematicData) {
      const originalCount = Object.keys(response.data.telematicData).length;
      const filteredTelematicData: TelematicDataMap = {};

      for (const [key, data] of Object.entries(response.data.telematicData)) {
        if (data.timestamp !== null || data.value !== null) {
          filteredTelematicData[key] = data;
        }
      }

      response.data.telematicData = filteredTelematicData;
      const filteredCount = Object.keys(filteredTelematicData).length;

      adapter.log.info(
        `Telematic data retrieved for ${vin}: ${filteredCount} relevant data points (${originalCount - filteredCount} null timestamp entries filtered out)`,
      );
    } else {
      adapter.log.info(`Telematic data retrieved successfully for ${vin} (no telematicData in response)`);
    }

    if (isDebugLogEnabled(adapter.log)) {
      adapter.log.debug(`Filtered telematic data: ${JSON.stringify(response.data)}`);
    }

    return response.data;
  } catch (caught) {
    const error = asRequestError(caught);
    adapter.telematicFetchError = {
      status: error.response?.status ?? null,
      exveErrorId: error.response?.data?.exveErrorId ?? null,
    };
    adapter.log.error(`Failed to retrieve telematic data for ${vin} with container ${containerId}: ${error.message}`);
    if (error.response) {
      adapter.log.error(`Response status: ${error.response.status}`);
      adapter.log.error(`Response data: ${JSON.stringify(error.response.data)}`);

      if (error.response.status === 404) {
        adapter.log.warn(`Telematic data not found for VIN ${vin} or container ${containerId} (404)`);
      }
    }
    return null;
  }
}

/**
 * Setup telematic container by reusing existing one or creating a new one
 *
 * @param adapter - The adapter instance.
 */
export async function setupTelematicContainer(adapter: TelematicContainerHost): Promise<boolean> {
  adapter.log.info(`Setting up telematic container...`);

  // Try to create/reuse container (cleanup only happens if existing container is invalid)
  const createSuccess = await adapter.createTelematicContainer();
  if (createSuccess) {
    adapter.log.info(`Telematic container setup completed. Container ID: ${adapter.containerId}`);

    // Container validation and data storage already handled in createTelematicContainer()
    // No duplicate API call needed here - saving quota
  } else {
    adapter.log.error(`Failed to setup telematic container`);
  }

  return createSuccess;
}
