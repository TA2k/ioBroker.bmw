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
Object.defineProperty(exports, "__esModule", { value: true });
exports.cleanupAllContainers = cleanupAllContainers;
exports.createTelematicContainer = createTelematicContainer;
exports.getTelematicContainer = getTelematicContainer;
exports.setupTelematicContainer = setupTelematicContainer;
const fs = __importStar(require("node:fs"));
const logLevel_1 = require("./logLevel");
const errors_1 = require("./errors");
const telematicCatalogue_1 = require("./telematicCatalogue");
async function cleanupAllContainers(adapter) {
    try {
        const headers = {
            Authorization: `Bearer ${adapter.session.access_token}`,
            'x-version': 'v1',
            Accept: 'application/json',
        };
        adapter.log.info(`Cleaning up existing ioBroker containers...`);
        const response = await adapter.makeCarDataApiRequest({
            method: 'get',
            url: `${adapter.carDataApiBase}/customers/containers`,
            headers: headers,
        }, 'list containers');
        const containers = response.data.containers || [];
        const ioBrokerContainers = containers.filter((container) => container.state !== 'DELETED');
        adapter.log.info(`Found ${containers.length} total containers, ${ioBrokerContainers.length} to delete`);
        for (const container of ioBrokerContainers) {
            try {
                await adapter.makeCarDataApiRequest({
                    method: 'delete',
                    url: `${adapter.carDataApiBase}/customers/containers/${container.containerId}`,
                    headers: headers,
                }, `delete container ${container.containerId}`);
                adapter.log.debug(`Deleted ioBroker container: ${container.containerId} (${container.name})`);
            }
            catch (error) {
                adapter.log.warn(`Failed to delete container ${container.containerId}: ${(0, errors_1.errorMessage)(error)}`);
            }
        }
        adapter.log.info(`Container cleanup completed - deleted ${ioBrokerContainers.length} ioBroker containers`);
        return true;
    }
    catch (caught) {
        const error = (0, errors_1.asRequestError)(caught);
        adapter.log.error(`Failed to cleanup containers: ${error.message}`);
        if (error.response) {
            adapter.log.error(`Response: ${JSON.stringify(error.response.data)}`);
        }
        return false;
    }
}
async function createTelematicContainer(adapter) {
    try {
        const reducedContainer = adapter.config.reducedContainer === true;
        const headers = {
            Authorization: `Bearer ${adapter.session.access_token}`,
            'x-version': 'v1',
            Accept: 'application/json',
            'Content-Type': 'application/json',
        };
        if (reducedContainer) {
            adapter.log.info(`Reduced container mode enabled - deleting all existing containers before creating a reduced one`);
            await adapter.cleanupAllContainers();
            await adapter.delObjectAsync('containerInfo.containerId').catch(() => { });
            adapter.containerId = null;
        }
        const storedContainerId = reducedContainer ? null : await adapter.getStateAsync('containerInfo.containerId');
        if (storedContainerId && storedContainerId.val) {
            adapter.containerId = storedContainerId.val;
            adapter.log.info(`Using existing container ID: ${adapter.containerId}`);
            try {
                const listResponse = await adapter.makeCarDataApiRequest({
                    method: 'get',
                    url: `${adapter.carDataApiBase}/customers/containers`,
                    headers: headers,
                }, 'list containers');
                const existingContainers = listResponse.data?.containers || [];
                const activeCount = existingContainers.filter((container) => container.state === 'ACTIVE').length;
                adapter.log.debug(`Account has ${existingContainers.length}/10 containers (${activeCount} ACTIVE)`);
                for (const container of existingContainers) {
                    const marker = container.containerId === adapter.containerId ? ' <- active' : '';
                    adapter.log.debug(`Container ${container.containerId} state=${container.state} name=${container.name} purpose=${container.purpose}${marker}`);
                }
                const activeContainer = existingContainers.find((container) => container.containerId === adapter.containerId);
                if (activeContainer) {
                    const purpose = activeContainer.purpose || '';
                    const isCurrentVersion = purpose.includes(`[${telematicCatalogue_1.TELEMATIC_CONTAINER_VERSION}]`);
                    const isReducedContainer = /reduced container/i.test(purpose);
                    adapter.log.info(`Active container ${adapter.containerId}: state=${activeContainer.state} version=${isCurrentVersion ? telematicCatalogue_1.TELEMATIC_CONTAINER_VERSION : 'older'} type=${isReducedContainer ? 'reduced' : 'full'} name=${activeContainer.name}`);
                    const replaceDead = activeContainer.state !== 'ACTIVE';
                    const replaceOutdated = !isCurrentVersion;
                    if (replaceDead || replaceOutdated) {
                        adapter.log.warn(`Replacing container ${adapter.containerId}: ${replaceDead ? `state=${activeContainer.state} (not ACTIVE)` : `outdated (missing ${telematicCatalogue_1.TELEMATIC_CONTAINER_VERSION} marker)`}. Deleting and creating a new one.`);
                        try {
                            await adapter.makeCarDataApiRequest({
                                method: 'delete',
                                url: `${adapter.carDataApiBase}/customers/containers/${adapter.containerId}`,
                                headers: headers,
                            }, `delete outdated container ${adapter.containerId}`);
                        }
                        catch (deleteError) {
                            adapter.log.warn(`Failed to delete outdated container ${adapter.containerId}: ${(0, errors_1.errorMessage)(deleteError)}`);
                        }
                        await adapter.delObjectAsync('containerInfo.containerId').catch(() => { });
                        adapter.containerId = null;
                    }
                }
                else {
                    adapter.log.warn(`Stored container ID ${adapter.containerId} not found in the account container list - will recreate`);
                    await adapter.delObjectAsync('containerInfo.containerId').catch(() => { });
                    adapter.containerId = null;
                }
            }
            catch (inspectError) {
                adapter.log.debug(`Could not inspect stored container: ${(0, errors_1.errorMessage)(inspectError)}`);
            }
        }
        if (adapter.containerId) {
            try {
                if (adapter.vinArray && adapter.vinArray.length > 0) {
                    adapter.log.debug(`Testing container ${adapter.containerId} with real telematic data fetch`);
                    let containerValid = false;
                    for (const vin of adapter.vinArray) {
                        if (containerValid && !adapter.abrp?.hasVehicle(vin)) {
                            continue;
                        }
                        try {
                            const telematicData = await adapter.getTelematicContainer(vin, adapter.containerId);
                            if (telematicData && telematicData.telematicData) {
                                await adapter.processTelematicData(vin, telematicData.telematicData);
                                await adapter.setState(`${vin}.lastStreamViaAPIUpdate`, new Date().toISOString(), true);
                                adapter.log.info(`Existing container is valid and working - retrieved ${Object.keys(telematicData.telematicData).length} telematic data points`);
                                containerValid = true;
                            }
                        }
                        catch (vinError) {
                            adapter.log.debug(`Container validation failed for ${vin}: ${(0, errors_1.errorMessage)(vinError)}`);
                        }
                    }
                    if (containerValid) {
                        return true;
                    }
                    const fetchError = adapter.telematicFetchError;
                    if (fetchError && fetchError.exveErrorId === 'CU-105') {
                        adapter.log.warn(`Container ${adapter.containerId} rejected with CU-105 (no longer valid), will recreate`);
                    }
                    else {
                        const code = fetchError && fetchError.exveErrorId ? ` (${fetchError.exveErrorId})` : '';
                        adapter.log.warn(`Container ${adapter.containerId} is ACTIVE but telematic retrieval is currently failing${code}. Keeping the existing container; periodic polling will retry.`);
                        return true;
                    }
                }
                else {
                    adapter.log.info(`Existing container exists, reusing it (no vehicles available for telematic test)`);
                    return true;
                }
            }
            catch (validationError) {
                adapter.log.warn(`Existing container ID ${adapter.containerId} validation failed: ${(0, errors_1.errorMessage)(validationError)}`);
                adapter.log.info(`Will create a new container`);
            }
        }
        if (!reducedContainer) {
            try {
                const listResponse = await adapter.makeCarDataApiRequest({
                    method: 'get',
                    url: `${adapter.carDataApiBase}/customers/containers`,
                    headers: headers,
                }, 'list containers');
                const existingContainers = listResponse.data?.containers || [];
                const activeCount = existingContainers.filter((container) => container.state === 'ACTIVE').length;
                adapter.log.info(`Found ${existingContainers.length}/10 existing containers (${activeCount} ACTIVE) before creating a new one`);
                for (const container of existingContainers) {
                    adapter.log.debug(`Existing container: ${container.containerId} state=${container.state} name=${container.name}`);
                }
                if (activeCount >= 10) {
                    adapter.log.warn(`Container limit (10) reached. Cleaning up existing containers before creating a new one.`);
                    await adapter.cleanupAllContainers();
                }
            }
            catch (listError) {
                adapter.log.warn(`Could not list existing containers before creation: ${(0, errors_1.errorMessage)(listError)}`);
            }
        }
        const telematicPath = telematicCatalogue_1.TELEMATIC_JSON_PATH;
        if (!fs.existsSync(telematicPath)) {
            adapter.log.error(`telematic.json file not found`);
            return false;
        }
        const telematicData = JSON.parse(fs.readFileSync(telematicPath, 'utf8'));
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
            .filter((identifier) => !!identifier && !NON_RETRIEVABLE_KEYS.includes(identifier));
        const streamingDescriptors = telematicData
            .filter(item => !!(item.streaming_capable && item.technical_identifier))
            .map(item => item.technical_identifier);
        const postContainer = (descriptors, label) => adapter.makeCarDataApiRequest({
            method: 'post',
            url: `${adapter.carDataApiBase}/customers/containers`,
            headers: headers,
            data: {
                name: `ioBroker BMW Telematic Data - ${new Date().toISOString()}`,
                purpose: `${label} [${telematicCatalogue_1.TELEMATIC_CONTAINER_VERSION}] for BMW telematic data used by ioBroker adapter`,
                technicalDescriptors: descriptors,
            },
        }, 'create telematic container');
        let response;
        if (reducedContainer) {
            adapter.log.info(`Creating REDUCED container with ${telematicCatalogue_1.REDUCED_TELEMATIC_KEYS.length} technical identifiers`);
            response = await postContainer(telematicCatalogue_1.REDUCED_TELEMATIC_KEYS, 'Reduced container');
        }
        else {
            const tiers = [
                { descriptors: fullDescriptors, label: 'Full container' },
                { descriptors: streamingDescriptors, label: 'Streaming container (auto-fallback)' },
                { descriptors: telematicCatalogue_1.REDUCED_TELEMATIC_KEYS, label: 'Reduced container (auto-fallback)' },
            ];
            for (let i = 0; i < tiers.length; i++) {
                const tier = tiers[i];
                adapter.log.info(`Creating container (tier ${i + 1}/${tiers.length}) with ${tier.descriptors.length} technical identifiers - ${tier.label}`);
                try {
                    response = await postContainer(tier.descriptors, tier.label);
                    break;
                }
                catch (caught) {
                    const tierError = (0, errors_1.asRequestError)(caught);
                    const status = tierError.response?.status;
                    const exveErrorId = tierError.response?.data?.exveErrorId;
                    if (status === 403 && i < tiers.length - 1) {
                        adapter.log.warn(`Container creation with ${tier.descriptors.length} keys refused by BMW (${exveErrorId || 'HTTP 403'}). Trying a smaller set (${tiers[i + 1].descriptors.length} keys).`);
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
        if ((0, logLevel_1.isDebugLogEnabled)(adapter.log)) {
            adapter.log.debug(`Container details: ${JSON.stringify(response.data)}`);
        }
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
        for (const vin of adapter.vinArray) {
            adapter.log.info(`Fetching initial telematic data for ${vin} using new container`);
            try {
                const telematicData = await adapter.getTelematicContainer(vin, adapter.containerId);
                if (telematicData && telematicData.telematicData) {
                    await adapter.processTelematicData(vin, telematicData.telematicData);
                    await adapter.setState(`${vin}.lastStreamViaAPIUpdate`, new Date().toISOString(), true);
                    adapter.log.info(`✓ Initial telematic data fetched for ${vin}: ${Object.keys(telematicData.telematicData).length} data points`);
                }
                else {
                    adapter.log.warn(`No initial telematic data retrieved for ${vin}`);
                }
            }
            catch (error) {
                adapter.log.error(`Failed to fetch initial telematic data for ${vin}: ${(0, errors_1.errorMessage)(error)}`);
            }
        }
        return true;
    }
    catch (caught) {
        const error = (0, errors_1.asRequestError)(caught);
        adapter.log.error(`Failed to create telematic container: ${error.message}`);
        if (error.response) {
            const status = error.response.status;
            const exveErrorId = error.response.data?.exveErrorId;
            adapter.log.error(`Response status: ${status}`);
            adapter.log.error(`Response data: ${JSON.stringify(error.response.data)}`);
            adapter.log.error(`Token scope on this session: ${adapter.session?.scope || 'unknown'}`);
            if (status === 403) {
                const hasApiScope = adapter.session?.scope?.includes('cardata:api:read');
                if (exveErrorId === 'CU-103' || !hasApiScope) {
                    adapter.log.error(`HTTP 403 (${exveErrorId || 'CU-103'}) - the token was not granted the CarData scope (granted: ${adapter.session?.scope || 'unknown'}). Subscribe to the CarData API for this Client ID in the BMW portal, then delete the Client ID and re-authorize.`);
                }
                else {
                    adapter.log.error(`HTTP 403 (${exveErrorId || 'CU-403'}) on container creation although the token has 'cardata:api:read'. This is a BMW-side authorization refusal on the container endpoint, not a data problem. Known checklist: (1) both CarData API AND CarData Streaming subscribed to this Client ID, (2) you are the PRIMARY user of the VIN, (3) fewer than 10 containers exist on the account. If all apply, this is likely a BMW backend/entitlement issue - report it with this log.`);
                }
            }
            else if (exveErrorId === 'CU-124') {
                adapter.log.error(`Container limit reached (max 10 per user). Delete unused containers - the adapter can clean up its own containers via cleanupAllContainers.`);
            }
        }
        return false;
    }
}
async function getTelematicContainer(adapter, vin, containerId) {
    adapter.telematicFetchError = null;
    try {
        const headers = {
            Authorization: `Bearer ${adapter.session.access_token}`,
            'x-version': 'v1',
            Accept: 'application/json',
        };
        adapter.log.debug(`Retrieving telematic data for VIN: ${vin}, Container ID: ${containerId}`);
        const response = await adapter.makeCarDataApiRequest({
            method: 'get',
            url: `${adapter.carDataApiBase}/customers/vehicles/${vin}/telematicData`,
            headers: headers,
            params: {
                containerId: containerId,
            },
        }, `get telematic data for ${vin}`);
        if (response.data.telematicData) {
            const originalCount = Object.keys(response.data.telematicData).length;
            const filteredTelematicData = {};
            for (const [key, data] of Object.entries(response.data.telematicData)) {
                if (data.timestamp !== null || data.value !== null) {
                    filteredTelematicData[key] = data;
                }
            }
            response.data.telematicData = filteredTelematicData;
            const filteredCount = Object.keys(filteredTelematicData).length;
            adapter.log.info(`Telematic data retrieved for ${vin}: ${filteredCount} relevant data points (${originalCount - filteredCount} null timestamp entries filtered out)`);
        }
        else {
            adapter.log.info(`Telematic data retrieved successfully for ${vin} (no telematicData in response)`);
        }
        if ((0, logLevel_1.isDebugLogEnabled)(adapter.log)) {
            adapter.log.debug(`Filtered telematic data: ${JSON.stringify(response.data)}`);
        }
        return response.data;
    }
    catch (caught) {
        const error = (0, errors_1.asRequestError)(caught);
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
async function setupTelematicContainer(adapter) {
    adapter.log.info(`Setting up telematic container...`);
    const createSuccess = await adapter.createTelematicContainer();
    if (createSuccess) {
        adapter.log.info(`Telematic container setup completed. Container ID: ${adapter.containerId}`);
    }
    else {
        adapter.log.error(`Failed to setup telematic container`);
    }
    return createSuccess;
}
//# sourceMappingURL=telematicContainer.js.map