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
exports.REDUCED_TELEMATIC_KEYS = exports.TELEMATIC_CONTAINER_VERSION = exports.TELEMATIC_JSON_PATH = void 0;
exports.initializeTelematicData = initializeTelematicData;
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const errors_1 = require("./errors");
exports.TELEMATIC_JSON_PATH = path.join(__dirname, '..', '..', 'telematic.json');
exports.TELEMATIC_CONTAINER_VERSION = 'v5';
exports.REDUCED_TELEMATIC_KEYS = [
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
    'vehicle.drivetrain.lastRemainingRange',
    'vehicle.cabin.infotainment.navigation.remainingRange',
    'vehicle.vehicle.travelledDistance',
    'vehicle.drivetrain.fuelSystem.level',
    'vehicle.drivetrain.fuelSystem.remainingFuel',
    'vehicle.drivetrain.engine.isIgnitionOn',
    'vehicle.cabin.infotainment.navigation.currentLocation.latitude',
    'vehicle.cabin.infotainment.navigation.currentLocation.longitude',
    'vehicle.cabin.infotainment.navigation.currentLocation.altitude',
    'vehicle.cabin.infotainment.navigation.currentLocation.heading',
    'vehicle.cabin.door.status',
    'vehicle.cabin.door.row1.driver.isOpen',
    'vehicle.cabin.door.row1.passenger.isOpen',
    'vehicle.cabin.door.row2.driver.isOpen',
    'vehicle.cabin.door.row2.passenger.isOpen',
    'vehicle.cabin.window.row1.driver.status',
    'vehicle.cabin.window.row1.passenger.status',
    'vehicle.cabin.window.row2.driver.status',
    'vehicle.cabin.window.row2.passenger.status',
    'vehicle.body.trunk.isOpen',
    'vehicle.body.trunk.isLocked',
    'vehicle.body.hood.isOpen',
    'vehicle.body.lights.isRunningOn',
    'vehicle.chassis.axle.row1.wheel.left.tire.pressure',
    'vehicle.chassis.axle.row1.wheel.right.tire.pressure',
    'vehicle.chassis.axle.row2.wheel.left.tire.pressure',
    'vehicle.chassis.axle.row2.wheel.right.tire.pressure',
    'vehicle.chassis.axle.row1.wheel.left.tire.temperature',
    'vehicle.chassis.axle.row1.wheel.right.tire.temperature',
    'vehicle.chassis.axle.row2.wheel.left.tire.temperature',
    'vehicle.chassis.axle.row2.wheel.right.tire.temperature',
    'vehicle.status.serviceDistance.next',
    'vehicle.status.serviceTime.inspectionDateLegal',
    'vehicle.vehicle.antiTheftAlarmSystem.alarm.armStatus',
    'vehicle.channel.teleservice.status',
    'vehicle.vehicle.antiTheftAlarmSystem.alarm.isOn',
    'vehicle.vehicle.deepSleepModeActive',
    'vehicle.drivetrain.totalRemainingRange',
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
function initializeTelematicData(adapter) {
    try {
        const telematicData = JSON.parse(fs.readFileSync(exports.TELEMATIC_JSON_PATH, 'utf8'));
        telematicData.forEach((item) => {
            if (item.technical_identifier && item.cardata_element) {
                adapter.description[item.technical_identifier] = item.cardata_element;
                if (Array.isArray(item.typical_value_range)) {
                    adapter.states[item.technical_identifier] = item.typical_value_range;
                }
            }
        });
        adapter.log.info(`Initialized ${Object.keys(adapter.description).length} descriptions, ${Object.keys(adapter.states).length} states`);
    }
    catch (error) {
        adapter.log.error(`Error initializing telematic data: ${(0, errors_1.errorMessage)(error)}`);
    }
}
//# sourceMappingURL=telematicCatalogue.js.map