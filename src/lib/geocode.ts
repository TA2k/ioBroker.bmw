/**
 * Reverse geocoding of the vehicle position via OpenStreetMap Nominatim, debounced per VIN.
 */
import axios from 'axios';
import type { BmwAdapterHost } from './adapterHost';
import type { NominatimReverseResponse, TelematicDataMap } from './types';
import { errorMessage } from './errors';

/** Adapter members used for reverse geocoding. */
export type GeocodeHost = Pick<
  BmwAdapterHost,
  'checkAndTriggerReverseGeocode' | 'config' | 'json2iob' | 'lastPosition' | 'log' | 'clearTimeout' | 'reverseGeocodeTimers' | 'reversePosition' | 'setTimeout'
>;

/**
 * Check for position data and trigger reverse geocoding if available
 *
 * @param adapter - The adapter instance.
 * @param vin - The vehicle VIN
 * @param data - The data object containing telematic data
 */
export function checkPositionFromData(adapter: GeocodeHost, vin: string, data: TelematicDataMap): void {
  if (!adapter.config.reverseGeocode) {
    return;
  }

  const latKey = 'vehicle.cabin.infotainment.navigation.currentLocation.latitude';
  const lonKey = 'vehicle.cabin.infotainment.navigation.currentLocation.longitude';

  const latData = data[latKey];
  const lonData = data[lonKey];

  if (latData?.value != null && lonData?.value != null) {
    const latitude = parseFloat(latData.value as string);
    const longitude = parseFloat(lonData.value as string);

    if (!isNaN(latitude) && !isNaN(longitude)) {
      adapter.checkAndTriggerReverseGeocode(vin, latitude, longitude);
    }
  }
}

/**
 * Reverse geocode position using OpenStreetMap Nominatim
 *
 * @param adapter - The adapter instance.
 * @param latitude - The latitude value
 * @param longitude - The longitude value
 * @param vin - The vehicle VIN
 */
export async function reversePosition(adapter: GeocodeHost, latitude: number, longitude: number, vin: string): Promise<void> {
  adapter.log.debug(`Reverse geocoding for ${vin}: ${latitude}, ${longitude}`);

  try {
    const response = await axios.get<NominatimReverseResponse | undefined>('https://nominatim.openstreetmap.org/reverse', {
      params: { lat: latitude, lon: longitude, format: 'json', zoom: 18 },
      headers: { 'User-Agent': 'ioBroker/bmw-adapter' },
      timeout: 10000,
    });

    const body = response.data;
    if (!body?.display_name) {
      adapter.log.debug(`No address found for ${latitude}, ${longitude}`);
      return;
    }

    const address = body.address || {};
    const road = address.road || address.street || '';
    const number = address.house_number || '';
    const postcode = address.postcode || '';
    const city = address.city || address.town || address.village || address.municipality || '';
    const country = address.country || '';

    let fullAddress = road;
    if (number) {
      fullAddress += ` ${number}`;
    }
    if (city) {
      fullAddress += `, ${postcode ? `${postcode} ` : ''}${city}`;
    }
    if (country) {
      fullAddress += `, ${country}`;
    }

    // Store address data using json2iob
    await adapter.json2iob.parse(
      `${vin}.position.address`,
      {
        displayName: fullAddress,
        road: road,
        house_number: number,
        postcode: postcode,
        city: city,
        country: country,
        latitude: latitude,
        longitude: longitude,
      },
      { channelName: 'Reverse Geocoded Address', setStateChanged: true },
    );

    adapter.log.info(`Address updated for ${vin}: ${fullAddress}`);
  } catch (error) {
    adapter.log.error(`Reverse geocoding failed: ${errorMessage(error)}`);
  }
}

/**
 * Check and trigger reverse geocoding with debounce
 * Only triggers if position hasn't changed for 30 seconds
 *
 * @param adapter - The adapter instance.
 * @param vin - The vehicle VIN
 * @param latitude - Current latitude
 * @param longitude - Current longitude
 */
export function checkAndTriggerReverseGeocode(adapter: GeocodeHost, vin: string, latitude: number, longitude: number): void {
  if (!adapter.config.reverseGeocode) {
    return;
  }

  const DEBOUNCE_MS = 30000; // 30 seconds
  const lastPos = adapter.lastPosition[vin];

  // Check if position has changed
  const positionChanged = !lastPos || lastPos.lat !== latitude || lastPos.lon !== longitude;

  if (positionChanged) {
    // Position changed - update tracking and reset timer
    adapter.lastPosition[vin] = { lat: latitude, lon: longitude };

    // Clear existing timer
    if (adapter.reverseGeocodeTimers[vin]) {
      adapter.clearTimeout(adapter.reverseGeocodeTimers[vin]);
    }

    // Set new debounce timer
    adapter.reverseGeocodeTimers[vin] = adapter.setTimeout(() => {
      adapter.log.debug(`Position stable for 30s, triggering reverse geocode for ${vin}`);
      void adapter.reversePosition(latitude, longitude, vin);
    }, DEBOUNCE_MS);

    adapter.log.debug(`Position changed for ${vin}, debounce timer reset`);
  }
}
