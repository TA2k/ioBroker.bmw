/**
 * BMW CarData MQTT streaming: connection, subscription status and incoming messages.
 */
import * as mqtt from 'mqtt';
import type { BmwAdapterHost } from './adapterHost';
import type { StreamMessage } from './types';
import { errorMessage } from './errors';
import { isDebugLogEnabled } from './logLevel';

/** Adapter members used for MQTT streaming. */
export type MqttStreamHost = Pick<
  BmwAdapterHost,
  | 'checkPositionFromData'
  | 'createVehicleStates'
  | 'handleMQTTMessage'
  | 'log'
  | 'mqtt'
  | 'processTelematicData'
  | 'refreshToken'
  | 'session'
  | 'setState'
  | 'vinArray'
>;

/**
 * Connect to the BMW CarData MQTT stream and subscribe to vehicle topics.
 *
 * @param adapter - The adapter instance.
 * @returns False when MQTT credentials are missing, otherwise true after starting the client.
 */
// eslint-disable-next-line @typescript-eslint/require-await -- kept async: callers await the former Promise-returning API
export async function connectMQTT(adapter: MqttStreamHost): Promise<boolean> {
  if (!adapter.session.id_token) {
    adapter.log.warn(`No MQTT credentials available (missing ID token)`);
    return false;
  }

  // BMW's streaming broker authenticates with the id_token as password and expects the
  // account's gcid as the MQTT username. The topic ACL only permits '{gcid}/#', so
  // subscribing under anything else is refused with "Unspecified error" (SUBACK failure)
  // even though the connection succeeds. The gcid is returned in the token response.
  const mqttUsername = adapter.session.gcid;
  if (!mqttUsername) {
    adapter.log.error(`No gcid in the session - MQTT streaming cannot authenticate. Re-authorize the adapter to obtain the gcid from the token.`);
    return false;
  }

  //export interface IClientOptions extends ISecureClientOptions {
  const brokerUrl = 'mqtts://customer.streaming-cardata.bmwgroup.com:9000';
  const options = {
    username: mqttUsername,
    password: adapter.session.id_token,
    keepalive: 30,
    clean: true,
    rejectUnauthorized: true,
    reconnectPeriod: 30000, // Built-in reconnection every 30 seconds
    connectTimeout: 30000,
    // The 'connect' handler below subscribes on every (re)connect itself. MQTT.js's own
    // resubscribe cache would make that call skip the already cached topic and return an
    // empty grant list, so the subscription could never be confirmed.
    resubscribe: false,
  };

  adapter.log.debug(`Connecting to BMW MQTT: ${brokerUrl}`);
  adapter.log.debug(`MQTT Username (gcid): ${mqttUsername}`);
  const client = (adapter.mqtt = mqtt.connect(brokerUrl, options));
  // Invalidate pending SUBACK callbacks whenever this connection is no longer usable.
  let subscriptionGeneration = 0;
  const resetSubscriptionStatus = (): void => {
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

    // Subscribe to all vehicle topics for this account. The topic prefix is the gcid,
    // matching the username; '{gcid}/+' delivers every VIN mapped to the account.
    const topic = `${mqttUsername}/+`;
    // Plain subscription map: since mqtt 5.18.1 every key is treated as a topic, so the former
    // `resubscribe: true` key was sent as topic "resubscribe" and failed with "Invalid qos".
    const subscriptions: mqtt.ISubscriptionMap = { [topic]: { qos: 0 } };
    client.subscribe(subscriptions, (err, granted) => {
      if (adapter.mqtt !== client || generation !== subscriptionGeneration || !client.connected || client.disconnecting) {
        return;
      }
      const confirmed = granted?.length === 1 && granted[0].topic === topic && [0, 1, 2].includes(granted[0].qos);
      void adapter.setState('info.mqttConnected', !err && confirmed, true);
      if (err) {
        adapter.log.error(`MQTT subscription failed: ${err.message}`);
      } else if (!confirmed) {
        adapter.log.warn('MQTT subscription was not confirmed; streaming status remains disconnected');
      } else {
        adapter.log.debug(`Subscribed to MQTT topic: ${topic}`);
      }
    });
  });

  adapter.mqtt.on('message', (topic, message) => {
    void adapter.handleMQTTMessage(topic, message);
  });

  adapter.mqtt.on('error', async error => {
    resetSubscriptionStatus();

    // Check if it's a connection timeout (server not reachable)
    if (error.message && error.message.includes('connack timeout')) {
      adapter.log.warn(`BMW MQTT server not reachable (Connack timeout) - will retry automatically`);
      return;
    }

    // Check if it's an authentication error indicating expired token
    if (
      error.message &&
      (error.message.includes('Bad username or password') || error.message.includes('Connection refused') || error.message.includes('Not authorized'))
    ) {
      adapter.log.warn(`MQTT authentication failed - refreshing token for next auto-reconnect`);
      try {
        await adapter.refreshToken();
        adapter.log.debug(`Token refreshed - MQTT client will auto-reconnect with new credentials`);
      } catch (refreshError) {
        adapter.log.error(`Token refresh failed: ${String(refreshError)}`);
        adapter.log.warn(`MQTT will retry connection with current token via built-in reconnection`);
      }
    } else {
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

/**
 * Handle an incoming BMW MQTT payload and forward telematic data for the VIN.
 *
 * @param adapter - The adapter instance.
 * @param topic - MQTT topic, expected as `{gcid}/{vin}`.
 * @param message - Raw MQTT payload.
 */
export async function handleMQTTMessage(adapter: MqttStreamHost, topic: string, message: Buffer): Promise<void> {
  try {
    const data = JSON.parse(message.toString()) as StreamMessage;
    if (isDebugLogEnabled(adapter.log)) {
      adapter.log.debug(`MQTT message on ${topic}: ${JSON.stringify(data)}`);
    }
    const topicParts = topic.split('/');

    if (topicParts.length >= 2) {
      /*
 34ddc38-93220-423330-93101-fcd292373/WBY11HH: {"vin":"WBY11HH","entityId":"34ddc38-93220-423330-93101-fcd292373","topic":"WBY11HH","timestamp":"2025-10-01T10:12:40.809Z","data":{"vehicle.powertrain.electric.battery.charging.preferenceSmartCharging":{"timestamp":"2025-10-01T10:12:39Z","value":"PRICE_OPTIMIZED"}}}
 */
      const vin = topicParts[1];

      if (data.vin && data.data) {
        adapter.log.debug(`MQTT: ${vin} - ${Object.keys(data.data).length} data points`);

        // Ensure VIN is in our array and create structure if new
        if (!adapter.vinArray.includes(vin)) {
          adapter.vinArray.push(vin);
          // Create complete vehicle structure for newly discovered vehicle
          await adapter.createVehicleStates(vin);
        }

        // Process data in stream/ and forward a fresh configured SoC to ABRP.
        await adapter.processTelematicData(vin, data.data, {
          channelName: 'MQTT Stream Data',
        });

        await adapter.setState(`${vin}.lastStreamUpdate`, new Date().toISOString(), true);

        // Check for position updates and trigger reverse geocoding
        adapter.checkPositionFromData(vin, data.data);
      }
    }
  } catch (error) {
    adapter.log.warn(`Failed to parse MQTT message: ${errorMessage(error)}`);
  }
}
