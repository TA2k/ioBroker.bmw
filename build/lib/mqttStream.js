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
exports.connectMQTT = connectMQTT;
exports.handleMQTTMessage = handleMQTTMessage;
const mqtt = __importStar(require("mqtt"));
const errors_1 = require("./errors");
const logLevel_1 = require("./logLevel");
async function connectMQTT(adapter) {
    if (!adapter.session.id_token) {
        adapter.log.warn(`No MQTT credentials available (missing ID token)`);
        return false;
    }
    const mqttUsername = adapter.session.gcid;
    if (!mqttUsername) {
        adapter.log.error(`No gcid in the session - MQTT streaming cannot authenticate. Re-authorize the adapter to obtain the gcid from the token.`);
        return false;
    }
    const brokerUrl = 'mqtts://customer.streaming-cardata.bmwgroup.com:9000';
    const options = {
        username: mqttUsername,
        password: adapter.session.id_token,
        keepalive: 30,
        clean: true,
        rejectUnauthorized: true,
        reconnectPeriod: 30000,
        connectTimeout: 30000,
    };
    adapter.log.debug(`Connecting to BMW MQTT: ${brokerUrl}`);
    adapter.log.debug(`MQTT Username (gcid): ${mqttUsername}`);
    const client = (adapter.mqtt = mqtt.connect(brokerUrl, options));
    let subscriptionGeneration = 0;
    const resetSubscriptionStatus = () => {
        subscriptionGeneration++;
        if (adapter.mqtt === client) {
            void adapter.setState('info.mqttConnected', false, true);
        }
    };
    resetSubscriptionStatus();
    adapter.mqtt.on('connect', () => {
        resetSubscriptionStatus();
        const generation = subscriptionGeneration;
        adapter.log.info(`BMW MQTT stream connected`);
        const topic = `${mqttUsername}/+`;
        const subscriptions = { [topic]: { qos: 0 } };
        client.subscribe(Object.assign(subscriptions, { resubscribe: true }), (err, granted) => {
            if (adapter.mqtt !== client || generation !== subscriptionGeneration || !client.connected || client.disconnecting) {
                return;
            }
            const confirmed = granted?.length === 1 && granted[0].topic === topic && [0, 1, 2].includes(granted[0].qos);
            void adapter.setState('info.mqttConnected', !err && confirmed, true);
            if (err) {
                adapter.log.error(`MQTT subscription failed: ${err.message}`);
            }
            else if (!confirmed) {
                adapter.log.warn('MQTT subscription was not confirmed; streaming status remains disconnected');
            }
            else {
                adapter.log.debug(`Subscribed to MQTT topic: ${topic}`);
            }
        });
    });
    adapter.mqtt.on('message', (topic, message) => {
        void adapter.handleMQTTMessage(topic, message);
    });
    adapter.mqtt.on('error', async (error) => {
        resetSubscriptionStatus();
        if (error.message && error.message.includes('connack timeout')) {
            adapter.log.warn(`BMW MQTT server not reachable (Connack timeout) - will retry automatically`);
            return;
        }
        if (error.message &&
            (error.message.includes('Bad username or password') || error.message.includes('Connection refused') || error.message.includes('Not authorized'))) {
            adapter.log.warn(`MQTT authentication failed - refreshing token for next auto-reconnect`);
            try {
                await adapter.refreshToken();
                adapter.log.debug(`Token refreshed - MQTT client will auto-reconnect with new credentials`);
            }
            catch (refreshError) {
                adapter.log.error(`Token refresh failed: ${String(refreshError)}`);
                adapter.log.warn(`MQTT will retry connection with current token via built-in reconnection`);
            }
        }
        else {
            adapter.log.error(`MQTT error: ${error}`);
            adapter.log.debug(`Non-authentication MQTT error - letting built-in client handle reconnection`);
        }
    });
    adapter.mqtt.on('close', () => {
        adapter.log.info('MQTT connection closed');
        resetSubscriptionStatus();
    });
    adapter.mqtt.on('offline', resetSubscriptionStatus);
    adapter.mqtt.on('end', resetSubscriptionStatus);
    adapter.mqtt.on('reconnect', () => {
        resetSubscriptionStatus();
        adapter.log.info('MQTT reconnecting...');
    });
    return true;
}
async function handleMQTTMessage(adapter, topic, message) {
    try {
        const data = JSON.parse(message.toString());
        if ((0, logLevel_1.isDebugLogEnabled)(adapter.log)) {
            adapter.log.debug(`MQTT message on ${topic}: ${JSON.stringify(data)}`);
        }
        const topicParts = topic.split('/');
        if (topicParts.length >= 2) {
            const vin = topicParts[1];
            if (data.vin && data.data) {
                adapter.log.debug(`MQTT: ${vin} - ${Object.keys(data.data).length} data points`);
                if (!adapter.vinArray.includes(vin)) {
                    adapter.vinArray.push(vin);
                    await adapter.createVehicleStates(vin);
                }
                await adapter.processTelematicData(vin, data.data, {
                    channelName: 'MQTT Stream Data',
                });
                await adapter.setState(`${vin}.lastStreamUpdate`, new Date().toISOString(), true);
                adapter.checkPositionFromData(vin, data.data);
            }
        }
    }
    catch (error) {
        adapter.log.warn(`Failed to parse MQTT message: ${(0, errors_1.errorMessage)(error)}`);
    }
}
//# sourceMappingURL=mqttStream.js.map