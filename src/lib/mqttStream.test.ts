import { expect } from 'chai';
import { handleMQTTMessage } from './mqttStream';
import { createFakeAdapter } from './libTestHelpers.test';

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function fixture() {
  const f = createFakeAdapter();
  const created: string[] = [];
  const processed: Array<{ vin: string; data: unknown; options: unknown }> = [];
  const positions: string[] = [];
  Object.assign(f.adapter, {
    vinArray: ['KNOWN'],
    createVehicleStates: async (vin: string) => {
      created.push(vin);
    },
    processTelematicData: async (vin: string, data: unknown, options: unknown) => {
      processed.push({ vin, data, options });
    },
    checkPositionFromData: (vin: string) => {
      positions.push(vin);
    },
  });
  return { ...f, created, processed, positions };
}

const payload = (vin: string): Buffer =>
  Buffer.from(JSON.stringify({ vin, data: { 'vehicle.vehicle.travelledDistance': { value: 1, timestamp: '2026-01-01T00:00:00Z' } } }));

describe('lib/mqttStream handleMQTTMessage', () => {
  it('creates the structure for a new VIN and stores the stream data', async () => {
    const f = fixture();
    await handleMQTTMessage(f.adapter, 'gcid/NEWVIN', payload('NEWVIN'));
    expect(f.adapter.vinArray).to.deep.equal(['KNOWN', 'NEWVIN']);
    expect(f.created).to.deep.equal(['NEWVIN']);
    expect(f.processed).to.have.length(1);
    expect(f.processed[0].options).to.deep.equal({ channelName: 'MQTT Stream Data' });
    expect(f.states.get('NEWVIN.lastStreamUpdate')?.ack).to.equal(true);
    expect(f.positions).to.deep.equal(['NEWVIN']);
  });

  it('does not recreate the structure for a known VIN', async () => {
    const f = fixture();
    await handleMQTTMessage(f.adapter, 'gcid/KNOWN', payload('KNOWN'));
    expect(f.created).to.deep.equal([]);
    expect(f.processed).to.have.length(1);
  });

  it('ignores topics without VIN and payloads without data', async () => {
    const f = fixture();
    await handleMQTTMessage(f.adapter, 'gcid', payload('KNOWN'));
    await handleMQTTMessage(f.adapter, 'gcid/KNOWN', Buffer.from(JSON.stringify({ vin: 'KNOWN' })));
    expect(f.processed).to.have.length(0);
  });

  it('logs a warning for invalid JSON', async () => {
    const f = fixture();
    await handleMQTTMessage(f.adapter, 'gcid/KNOWN', Buffer.from('not json'));
    expect(f.processed).to.have.length(0);
    expect(f.logs.warn[0]).to.match(/^Failed to parse MQTT message: /);
  });
});
