"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.checkPositionFromData = checkPositionFromData;
exports.reversePosition = reversePosition;
exports.checkAndTriggerReverseGeocode = checkAndTriggerReverseGeocode;
const axios_1 = __importDefault(require("axios"));
const errors_1 = require("./errors");
function checkPositionFromData(adapter, vin, data) {
    if (!adapter.config.reverseGeocode) {
        return;
    }
    const latKey = 'vehicle.cabin.infotainment.navigation.currentLocation.latitude';
    const lonKey = 'vehicle.cabin.infotainment.navigation.currentLocation.longitude';
    const latData = data[latKey];
    const lonData = data[lonKey];
    if (latData?.value != null && lonData?.value != null) {
        const latitude = parseFloat(latData.value);
        const longitude = parseFloat(lonData.value);
        if (!isNaN(latitude) && !isNaN(longitude)) {
            adapter.checkAndTriggerReverseGeocode(vin, latitude, longitude);
        }
    }
}
async function reversePosition(adapter, latitude, longitude, vin) {
    adapter.log.debug(`Reverse geocoding for ${vin}: ${latitude}, ${longitude}`);
    try {
        const response = await axios_1.default.get('https://nominatim.openstreetmap.org/reverse', {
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
        await adapter.json2iob.parse(`${vin}.position.address`, {
            displayName: fullAddress,
            road: road,
            house_number: number,
            postcode: postcode,
            city: city,
            country: country,
            latitude: latitude,
            longitude: longitude,
        }, { channelName: 'Reverse Geocoded Address', setStateChanged: true });
        adapter.log.info(`Address updated for ${vin}: ${fullAddress}`);
    }
    catch (error) {
        adapter.log.error(`Reverse geocoding failed: ${(0, errors_1.errorMessage)(error)}`);
    }
}
function checkAndTriggerReverseGeocode(adapter, vin, latitude, longitude) {
    if (!adapter.config.reverseGeocode) {
        return;
    }
    const DEBOUNCE_MS = 30000;
    const lastPos = adapter.lastPosition[vin];
    const positionChanged = !lastPos || lastPos.lat !== latitude || lastPos.lon !== longitude;
    if (positionChanged) {
        adapter.lastPosition[vin] = { lat: latitude, lon: longitude };
        if (adapter.reverseGeocodeTimers[vin]) {
            adapter.clearTimeout(adapter.reverseGeocodeTimers[vin]);
        }
        adapter.reverseGeocodeTimers[vin] = adapter.setTimeout(() => {
            adapter.log.debug(`Position stable for 30s, triggering reverse geocode for ${vin}`);
            void adapter.reversePosition(latitude, longitude, vin);
        }, DEBOUNCE_MS);
        adapter.log.debug(`Position changed for ${vin}, debounce timer reset`);
    }
}
//# sourceMappingURL=geocode.js.map