/**
 * Remote API buttons (`<vin>.remote.*`): on-demand CarData REST calls such as
 * basic data, charging history, vehicle image and tyre diagnosis.
 */
import type { BmwAdapterHost } from './adapterHost';
import type { BasicDataResponse, ChargingHistoryParams, ChargingHistoryResponse } from './types';
import { asRequestError } from './errors';

/** Adapter members used by the remote API buttons. */
export type RemoteApiHost = Pick<
  BmwAdapterHost,
  | 'apiCalls'
  | 'carDataApiBase'
  | 'containerId'
  | 'delObjectAsync'
  | 'description'
  | 'extendObject'
  | 'fetchChargingHistory'
  | 'getTelematicContainer'
  | 'json2iob'
  | 'log'
  | 'makeCarDataApiRequest'
  | 'processTelematicData'
  | 'requestClient'
  | 'session'
  | 'setState'
  | 'setupTelematicContainer'
>;

/**
 * Fetch charging history with pagination support
 *
 * @param adapter - The adapter instance.
 * @param vin - The vehicle VIN
 * @param fromDate - Start date in ISO format
 * @param toDate - End date in ISO format
 * @param nextToken - Optional pagination token
 */
export async function fetchChargingHistory(
  adapter: RemoteApiHost,
  vin: string,
  fromDate: string,
  toDate: string,
  nextToken: string | null = null,
): Promise<{ data: unknown[]; totalSessions: number } | null> {
  try {
    const headers = {
      Authorization: `Bearer ${adapter.session.access_token}`,
      'x-version': 'v1',
      Accept: 'application/json',
    };

    const params: ChargingHistoryParams = nextToken ? { from: fromDate, to: toDate, nextToken } : { from: fromDate, to: toDate };

    adapter.log.debug(`Fetching charging history for ${vin} from ${fromDate} to ${toDate}${nextToken ? ` (page token: ${nextToken})` : ''}`);

    const response = await adapter.makeCarDataApiRequest<ChargingHistoryResponse>(
      {
        method: 'get',
        url: `${adapter.carDataApiBase}/customers/vehicles/${vin}/chargingHistory`,
        headers: headers,
        params: params,
      },
      `fetch charging history for ${vin}${nextToken ? ' (paginated)' : ''}`,
    );

    const chargingData = response.data;
    adapter.log.info(`Retrieved ${chargingData.data?.length || 0} charging sessions for ${vin}`);

    // If there's a next token, fetch additional pages
    let allData = chargingData.data || [];
    if (chargingData.next_token) {
      adapter.log.debug(`Found next_token, fetching additional charging history pages...`);
      const nextPageData = await adapter.fetchChargingHistory(vin, fromDate, toDate, chargingData.next_token);
      if (nextPageData && nextPageData.data) {
        allData = allData.concat(nextPageData.data);
      }
    }

    return {
      data: allData,
      totalSessions: allData.length,
    };
  } catch (caught) {
    const error = asRequestError(caught);
    adapter.log.error(`Failed to fetch charging history for ${vin}: ${error.message}`);
    if (error.response) {
      adapter.log.error(`Response status: ${error.response.status}`);
      adapter.log.error(`Response data: ${JSON.stringify(error.response.data)}`);
    }
    return null;
  }
}

/**
 * Handle remote API calls generically based on button name
 *
 * @param adapter - The adapter instance.
 * @param vin - Vehicle VIN
 * @param buttonName - Name of the button pressed
 */
export async function handleRemoteApiCall(adapter: RemoteApiHost, vin: string, buttonName: string): Promise<void> {
  const headers = {
    Authorization: `Bearer ${adapter.session.access_token}`,
    'x-version': 'v1',
    Accept: '*/*',
  };

  switch (buttonName) {
    case 'fetchViaAPI': {
      // Handle telematic data fetching
      if (!adapter.containerId) {
        adapter.log.warn('No container ID available, setting up telematic container first...');
        const setupSuccess = await adapter.setupTelematicContainer();
        if (!setupSuccess) {
          throw new Error('Failed to setup telematic container');
        }
      }

      const telematicData = await adapter.getTelematicContainer(vin, adapter.containerId);
      if (telematicData && telematicData.telematicData) {
        // Store telematic data and forward a fresh configured SoC to ABRP.
        await adapter.processTelematicData(vin, telematicData.telematicData);

        // Update lastAPIUpdate timestamp
        await adapter.setState(`${vin}.lastStreamViaAPIUpdate`, new Date().toISOString(), true);

        adapter.log.info(`Successfully fetched ${Object.keys(telematicData.telematicData).length} telematic data points for ${vin}`);
      } else {
        adapter.log.warn(`No telematic data retrieved for vehicle ${vin}`);
      }
      break;
    }

    case 'basicData': {
      // Handle basicData endpoint
      const basicResponse = await adapter.makeCarDataApiRequest<BasicDataResponse | undefined>(
        {
          method: 'get',
          url: `${adapter.carDataApiBase}/customers/vehicles/${vin}/basicData`,
          headers: headers,
        },
        `fetch basicData for ${vin}`,
      );

      await adapter.json2iob.parse(`${vin}.api.basicData`, basicResponse.data, {
        channelName: 'Basic Information',
        descriptions: adapter.description,
        forceIndex: true,
        setStateChanged: true,
      });

      // Update vehicle name if we got basic data
      if (basicResponse.data) {
        const vehicleName = `${basicResponse.data.modelName || basicResponse.data.series || vin}`.trim();
        await adapter.extendObject(vin, {
          type: 'device',
          common: {
            name: vehicleName,
          },
          native: {
            brand: basicResponse.data.brand,
            model: basicResponse.data.modelName,
            series: basicResponse.data.series,
            vin: vin,
          },
        });
        adapter.log.info(`Updated vehicle name: ${vehicleName} (${vin})`);
      }

      adapter.log.info(`Successfully fetched basic data for ${vin}`);
      break;
    }

    case 'chargingHistory': {
      // Handle charging history endpoint with pagination
      const now = new Date();
      const fromDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000); // 30 days ago

      const chargingData = await adapter.fetchChargingHistory(vin, fromDate.toISOString(), now.toISOString());
      if (chargingData) {
        const responseData = {
          data: chargingData.data,
          totalSessions: chargingData.totalSessions,
          dateRange: {
            from: fromDate.toISOString(),
            to: now.toISOString(),
          },
        };

        await adapter.json2iob.parse(`${vin}.api.chargingHistory`, responseData, {
          channelName: 'Charging History',
          descriptions: adapter.description,
          forceIndex: true,
          setStateChanged: true,
        });

        adapter.log.info(`Successfully fetched charging history for ${vin}: ${chargingData.totalSessions} sessions`);
      } else {
        throw new Error(`Failed to fetch charging history`);
      }
      break;
    }

    case 'image': {
      // Handle vehicle image endpoint
      //special request to receive raw image data
      const imageResponse = await adapter.requestClient<Buffer | undefined>({
        method: 'get',
        url: `${adapter.carDataApiBase}/customers/vehicles/${vin}/image`,
        headers: headers,
        responseType: 'arraybuffer', // Important to get raw binary data
      });
      adapter.apiCalls.push(Date.now());
      void adapter.setState('info.apiCallsHistory', JSON.stringify(adapter.apiCalls), true);

      if (imageResponse.data) {
        await adapter.extendObject(`${vin}.api.image`, {
          type: 'state',
          common: {
            name: 'Vehicle Image',
            type: 'string',
            role: 'image',
            read: true,
            write: false,
            desc: 'Base64 encoded vehicle image',
          },
          native: {},
        });
        //convert raw png string to base64
        const base64Image = `data:image/png;base64,${Buffer.from(imageResponse.data).toString('base64')}`;
        await adapter.setState(`${vin}.api.image`, base64Image, true);
      }

      adapter.log.info(`Successfully fetched vehicle image for ${vin}`);
      break;
    }

    case 'locationBasedChargingSettings': {
      // Handle location-based charging settings endpoint
      const locationResponse = await adapter.makeCarDataApiRequest(
        {
          method: 'get',
          url: `${adapter.carDataApiBase}/customers/vehicles/${vin}/locationBasedChargingSettings`,
          headers: headers,
        },
        `fetch locationBasedChargingSettings for ${vin}`,
      );

      await adapter.json2iob.parse(`${vin}.api.locationBasedChargingSettings`, locationResponse.data, {
        channelName: 'Location Based Charging Settings',
        descriptions: adapter.description,
        forceIndex: true,
        setStateChanged: true,
      });

      adapter.log.info(`Successfully fetched location-based charging settings for ${vin}`);
      break;
    }

    case 'smartMaintenanceTyreDiagnosis': {
      // Handle smart maintenance tyre diagnosis endpoint
      const tyreResponse = await adapter.makeCarDataApiRequest(
        {
          method: 'get',
          url: `${adapter.carDataApiBase}/customers/vehicles/${vin}/smartMaintenanceTyreDiagnosis`,
          headers: headers,
        },
        `fetch smartMaintenanceTyreDiagnosis for ${vin}`,
      );

      await adapter.json2iob.parse(`${vin}.api.smartMaintenanceTyreDiagnosis`, tyreResponse.data, {
        channelName: 'Smart Maintenance Tyre Diagnosis',
        descriptions: adapter.description,
        forceIndex: true,
        setStateChanged: true,
      });

      adapter.log.info(`Successfully fetched smart maintenance tyre diagnosis for ${vin}`);
      break;
    }

    default:
      adapter.log.warn(`Unknown remote button: ${buttonName}`);
      break;
  }

  await adapter.delObjectAsync(`${vin}.lastUpdate`);
}
