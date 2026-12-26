import { expect } from 'chai';
import { isDebugLogEnabled } from './logLevel';
import { handleMQTTMessage } from './mqttStream';
import { createFakeAdapter } from './libTestHelpers.test';

describe('lib/logLevel isDebugLogEnabled', () => {
  it('is true for debug and silly', () => {
    expect(isDebugLogEnabled({ level: 'debug' })).to.equal(true);
    expect(isDebugLogEnabled({ level: 'silly' })).to.equal(true);
  });

  it('is false for info, warn, error and a missing logger', () => {
    expect(isDebugLogEnabled({ level: 'info' })).to.equal(false);
    expect(isDebugLogEnabled({ level: 'warn' })).to.equal(false);
    expect(isDebugLogEnabled({ level: 'error' })).to.equal(false);
    expect(isDebugLogEnabled(undefined)).to.equal(false);
    expect(isDebugLogEnabled(null)).to.equal(false);
    expect(isDebugLogEnabled({} as Pick<ioBroker.Log, 'level'>)).to.equal(false);
  });
});

describe('MQTT debug payload serialization', () => {
  const originalStringify = JSON.stringify;

  afterEach(() => {
    JSON.stringify = originalStringify;
  });

  /**
   * @param level - Log level exposed by the fake logger (undefined = no level property).
   */
  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
  function fixture(level?: string) {
    const f = createFakeAdapter();
    if (level !== undefined) {
      f.adapter.log.level = level;
    }
    Object.assign(f.adapter, {
      vinArray: ['KNOWN'],
      createVehicleStates: async () => {},
      processTelematicData: async () => {},
      checkPositionFromData: () => {},
    });
    return f;
  }

  const message = (): Buffer =>
    Buffer.from(originalStringify({ vin: 'KNOWN', data: { 'vehicle.vehicle.travelledDistance': { value: 1, timestamp: '2026-01-01T00:00:00Z' } } }));

  /**
   * Count JSON.stringify calls while handling one MQTT message.
   *
   * @param adapter - Fake adapter.
   */
  async function stringifyCallsDuringMessage(adapter: any): Promise<number> {
    let calls = 0;
    JSON.stringify = function (this: unknown, ...args: Parameters<typeof JSON.stringify>) {
      calls++;
      return originalStringify.apply(this, args);
    } as typeof JSON.stringify;
    try {
      await handleMQTTMessage(adapter, 'gcid/KNOWN', message());
    } finally {
      JSON.stringify = originalStringify;
    }
    return calls;
  }

  for (const level of ['info', 'warn', 'error', undefined]) {
    it(`does not serialize the MQTT payload at log level ${level ?? 'unknown'}`, async () => {
      const f = fixture(level);
      expect(await stringifyCallsDuringMessage(f.adapter)).to.equal(0);
      expect(f.logs.debug.some(msg => msg.startsWith('MQTT message on '))).to.equal(false);
      expect(f.states.get('KNOWN.lastStreamUpdate')?.ack).to.equal(true);
    });
  }

  for (const level of ['debug', 'silly']) {
    it(`still logs the serialized MQTT payload at log level ${level}`, async () => {
      const f = fixture(level);
      expect(await stringifyCallsDuringMessage(f.adapter)).to.equal(1);
      const line = f.logs.debug.find(msg => msg.startsWith('MQTT message on gcid/KNOWN: '));
      expect(line).to.be.a('string');
      expect(line).to.include('"vehicle.vehicle.travelledDistance"');
    });
  }
});
