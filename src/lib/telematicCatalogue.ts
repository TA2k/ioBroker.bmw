/**
 * BMW telematic catalogue (telematic.json): location, container key sets and the
 * descriptions/value lists used for the ioBroker objects.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BmwAdapterHost } from './adapterHost';
import type { TelematicCatalogueItem } from './types';
import { errorMessage } from './errors';

/**
 * Path of the BMW telematic catalogue; it ships in the package root, next to build/ and src/.
 * This module lives in src/lib (compiled to build/lib), hence two levels up.
 */
export const TELEMATIC_JSON_PATH = path.join(__dirname, '..', '..', 'telematic.json');

// Version marker embedded in every container's purpose. The container list endpoint
// returns name and purpose but NOT technicalDescriptors, so the descriptor set of an
// existing container cannot be read back. We tag the purpose with this version (evcc
// uses the same name+purpose pattern) and bump it whenever the descriptor set changes.
// On startup any stored container whose purpose lacks the current marker is deleted and
// recreated, so existing users migrate to the current key set. Bump this on every change
// to the container descriptors.
export const TELEMATIC_CONTAINER_VERSION = 'v5';

// Reduced set of telematic keys used when the "reducedContainer" option is enabled
// or as an automatic fallback when BMW refuses the full catalogue container with
// HTTP 403 (CU-403). Starts from the EV keys the evcc project uses successfully and
// adds elementary status data (doors, windows, locks, tyres, fuel, mileage, ignition,
// location, service) so combustion and general vehicle status are covered too.
// All keys verified against telematic.json.
export const REDUCED_TELEMATIC_KEYS = [
  // Charging / high-voltage battery (EV)
  'vehicle.body.chargingPort.status',
  'vehicle.body.chargingPort.dcStatus',
  'vehicle.body.chargingPort.combinedStatus',
  'vehicle.cabin.hvac.preconditioning.status.comfortState',
  'vehicle.cabin.infotainment.displayUnit.distance',
  'vehicle.cabin.infotainment.hmi.distanceUnit',
  'vehicle.drivetrain.batteryManagement.header',
  'vehicle.drivetrain.electricEngine.charging.hvStatus',
  'vehicle.drivetrain.electricEngine.charging.status',
  'vehicle.drivetrain.electricEngine.charging.timeRemaining',
  'vehicle.drivetrain.electricEngine.kombiRemainingElectricRange',
  'vehicle.powertrain.electric.battery.stateOfCharge.displayed',
  'vehicle.powertrain.electric.battery.stateOfCharge.target',
  'vehicle.vehicle.preConditioning.activity',
  // Range / mileage / fuel (EV + combustion)
  'vehicle.drivetrain.lastRemainingRange',
  'vehicle.cabin.infotainment.navigation.remainingRange',
  'vehicle.vehicle.travelledDistance',
  'vehicle.drivetrain.fuelSystem.level',
  'vehicle.drivetrain.fuelSystem.remainingFuel',
  'vehicle.drivetrain.engine.isIgnitionOn',
  // Location
  'vehicle.cabin.infotainment.navigation.currentLocation.latitude',
  'vehicle.cabin.infotainment.navigation.currentLocation.longitude',
  'vehicle.cabin.infotainment.navigation.currentLocation.altitude',
  'vehicle.cabin.infotainment.navigation.currentLocation.heading',
  // Doors
  'vehicle.cabin.door.status',
  'vehicle.cabin.door.row1.driver.isOpen',
  'vehicle.cabin.door.row1.passenger.isOpen',
  'vehicle.cabin.door.row2.driver.isOpen',
  'vehicle.cabin.door.row2.passenger.isOpen',
  // Windows
  'vehicle.cabin.window.row1.driver.status',
  'vehicle.cabin.window.row1.passenger.status',
  'vehicle.cabin.window.row2.driver.status',
  'vehicle.cabin.window.row2.passenger.status',
  // Trunk / hood / lights
  'vehicle.body.trunk.isOpen',
  'vehicle.body.trunk.isLocked',
  'vehicle.body.hood.isOpen',
  'vehicle.body.lights.isRunningOn',
  // Tyre pressure + temperature (all four wheels)
  'vehicle.chassis.axle.row1.wheel.left.tire.pressure',
  'vehicle.chassis.axle.row1.wheel.right.tire.pressure',
  'vehicle.chassis.axle.row2.wheel.left.tire.pressure',
  'vehicle.chassis.axle.row2.wheel.right.tire.pressure',
  'vehicle.chassis.axle.row1.wheel.left.tire.temperature',
  'vehicle.chassis.axle.row1.wheel.right.tire.temperature',
  'vehicle.chassis.axle.row2.wheel.left.tire.temperature',
  'vehicle.chassis.axle.row2.wheel.right.tire.temperature',
  // Service / security
  'vehicle.status.serviceDistance.next',
  'vehicle.status.serviceTime.inspectionDateLegal',
  'vehicle.vehicle.antiTheftAlarmSystem.alarm.armStatus',
  'vehicle.channel.teleservice.status',
  'vehicle.vehicle.antiTheftAlarmSystem.alarm.isOn',
  // General driving / status
  'vehicle.vehicle.deepSleepModeActive',
  'vehicle.drivetrain.totalRemainingRange',
  // Detailed charging / HV battery (mirrors the bmw-cardata-ha HV_BATTERY set)
  'vehicle.drivetrain.electricEngine.charging.acAmpere',
  'vehicle.drivetrain.electricEngine.charging.acVoltage',
  'vehicle.drivetrain.electricEngine.charging.level',
  'vehicle.drivetrain.electricEngine.charging.method',
  'vehicle.drivetrain.electricEngine.charging.phaseNumber',
  'vehicle.drivetrain.electricEngine.charging.profile.mode',
  'vehicle.drivetrain.electricEngine.charging.timeToFullyCharged',
  'vehicle.drivetrain.electricEngine.charging.lastChargingReason',
  'vehicle.drivetrain.electricEngine.charging.lastChargingResult',
  'vehicle.drivetrain.electricEngine.charging.reasonChargingEnd',
  'vehicle.drivetrain.electricEngine.remainingElectricRange',
  'vehicle.drivetrain.batteryManagement.batterySizeMax',
  'vehicle.drivetrain.batteryManagement.maxEnergy',
  'vehicle.powertrain.electric.battery.charging.acLimit.selected',
  'vehicle.powertrain.electric.battery.charging.power',
  'vehicle.powertrain.electric.battery.stateOfHealth.displayed',
  'vehicle.powertrain.electric.battery.preconditioning.automaticMode.statusFeedback',
  'vehicle.powertrain.electric.battery.preconditioning.manualMode.statusFeedback',
  'vehicle.powertrain.tractionBattery.charging.port.anyPosition.flap.isOpen',
  'vehicle.powertrain.tractionBattery.charging.port.anyPosition.isPlugged',
  'vehicle.body.chargingPort.lockedStatus',
  'vehicle.body.chargingPort.plugEventId',
  'vehicle.trip.segment.end.drivetrain.batteryManagement.hvSoc',
  'vehicle.trip.segment.accumulated.drivetrain.electricEngine.recuperationTotal',
  'vehicle.vehicle.avgAuxPower',
  'vehicle.vehicleIdentification.basicVehicleData',
];

/** Adapter members used to load the catalogue. */
export type TelematicCatalogueHost = Pick<BmwAdapterHost, 'description' | 'log' | 'states'>;

/**
 * Initialize descriptions and states from telematic.json
 *
 * @param adapter - The adapter instance.
 */
export function initializeTelematicData(adapter: TelematicCatalogueHost): void {
  try {
    const telematicData = JSON.parse(fs.readFileSync(TELEMATIC_JSON_PATH, 'utf8')) as TelematicCatalogueItem[];

    telematicData.forEach((item: TelematicCatalogueItem) => {
      if (item.technical_identifier && item.cardata_element) {
        adapter.description[item.technical_identifier] = item.cardata_element;
        if (Array.isArray(item.typical_value_range)) {
          adapter.states[item.technical_identifier] = item.typical_value_range;
        }
      }
    });

    adapter.log.info(`Initialized ${Object.keys(adapter.description).length} descriptions, ${Object.keys(adapter.states).length} states`);
  } catch (error) {
    adapter.log.error(`Error initializing telematic data: ${errorMessage(error)}`);
  }
}
