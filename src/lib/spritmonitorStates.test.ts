import { expect } from 'chai';
import { createSpritmonitorStates, initializeSpritmonitor, updateSpritmonitorStatus } from './spritmonitorStates';
import { createFakeAdapter } from './libTestHelpers.test';

const VIN = 'WBY11AA0000000001';

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function fixture(config: Record<string, unknown> = {}) {
  const f = createFakeAdapter(config);
  f.adapter.apiCalls = [];
  f.adapter.carDataQuotaBlockedUntil = 0;
  f.adapter.updateQuotaStates = () => ({ used: 0, remaining: 50 });
  f.adapter.fetchChargingHistory = async () => ({ data: [], totalSessions: 0 });
  f.adapter.getStatesAsync = async (pattern: string) => {
    const suffix = pattern.replace(/^\*/, '');
    return Object.fromEntries([...f.states].filter(([id]) => id.endsWith(suffix)));
  };
  f.adapter.getForeignObjectAsync = async (id: string) => f.objects.get(id) ?? null;
  f.adapter.setTimeout = () => undefined;
  f.adapter.clearTimeout = () => undefined;
  f.adapter.createSpritmonitorStates = (vin: string) => createSpritmonitorStates(f.adapter, vin);
  f.adapter.updateSpritmonitorStatus = (vin: string, event: any) => updateSpritmonitorStatus(f.adapter, vin, event);
  return f;
}

describe('lib/spritmonitorStates', () => {
  it('stays off and creates nothing when disabled', async () => {
    const f = fixture({ spritmonitorEnabled: false, spritmonitorVehicles: [{ enabled: true, vin: VIN, token: 't' }] });
    await initializeSpritmonitor(f.adapter);
    expect(f.adapter.spritmonitor.hasVehicle(VIN)).to.equal(false);
    expect(f.objects.size).to.equal(0);
  });

  it('warns when enabled without a vehicle row', async () => {
    const f = fixture({ spritmonitorEnabled: true, spritmonitorVehicles: [] });
    await initializeSpritmonitor(f.adapter);
    expect(f.logs.warn[0]).to.contain('no enabled VIN/token row');
  });

  it('creates the states, starts the sent log and restores the plug state', async () => {
    const f = fixture({ spritmonitorEnabled: true, spritmonitorVehicles: [{ enabled: true, vin: VIN, token: 't', vehicle: '' }] });
    f.states.set(`${VIN}.stream.vehicle.body.chargingPort.combinedStatus.value`, { val: 'CONNECTED', ack: true });
    f.states.set(`${VIN}.stream.vehicle.body.chargingPort.combinedStatus.timestamp`, { val: '2026-12-10T17:00:00Z', ack: true });
    await initializeSpritmonitor(f.adapter);
    expect([...f.objects.keys()]).to.include.members([VIN, `${VIN}.spritmonitor`, `${VIN}.spritmonitor.checkNow`, `${VIN}.spritmonitor.sentLog`]);
    const log = JSON.parse(String(f.states.get(`${VIN}.spritmonitor.sentLog`)?.val));
    expect(log.salt).to.match(/^[0-9a-f]{32}$/);
    expect(f.adapter.spritmonitor.runs.get(VIN).plug).to.equal('connected');
    expect(f.logs.info.some((line: string) => line.includes('enabled for 1 vehicle'))).to.equal(true);
  });

  it('resets the sent log of a vehicle that no longer sends, so switching on again does not back-fill', async () => {
    const f = fixture({ spritmonitorEnabled: true, spritmonitorVehicles: [{ enabled: false, vin: VIN, token: 't' }] });
    f.states.set(`${VIN}.spritmonitor.sentLog`, { val: '{"since":1,"salt":"' + 'a'.repeat(32) + '"}', ack: true });
    f.states.set(`WBY11AA0000000002.spritmonitor.sentLog`, { val: '', ack: true });
    await initializeSpritmonitor(f.adapter);
    expect(f.states.get(`${VIN}.spritmonitor.sentLog`)?.val).to.equal('');

    const g = fixture({ spritmonitorEnabled: true, spritmonitorVehicles: [{ enabled: true, vin: VIN, token: 't' }] });
    g.states.set(`${VIN}.spritmonitor.sentLog`, { val: '{"since":1,"salt":"' + 'a'.repeat(32) + '"}', ack: true });
    await initializeSpritmonitor(g.adapter);
    expect(JSON.parse(String(g.states.get(`${VIN}.spritmonitor.sentLog`)?.val)).since).to.equal(1);
  });

  it("uses ioBroker's own location for home charges, and warns when a price has none", async () => {
    const f = fixture({ spritmonitorEnabled: true, spritmonitorVehicles: [{ enabled: true, vin: VIN, token: 't', price: '0.3' }] });
    await initializeSpritmonitor(f.adapter);
    expect(f.logs.warn.some((line: string) => line.includes("ioBroker's own location is not"))).to.equal(true);
    expect(f.adapter.spritmonitor.options.home).to.equal(null);

    const g = fixture({ spritmonitorEnabled: true, spritmonitorVehicles: [{ enabled: true, vin: VIN, token: 't', price: '0.3' }] });
    g.objects.set('system.config', { common: { latitude: '48.13715', longitude: '11.57612' } });
    await initializeSpritmonitor(g.adapter);
    expect(g.adapter.spritmonitor.options.home).to.deep.equal({ latitude: 48.13715, longitude: 11.57612 });
    expect(g.logs.warn).to.deep.equal([]);
  });

  it('reflects a filed charge and an error in the states', async () => {
    const f = fixture({ spritmonitorEnabled: true, spritmonitorVehicles: [{ enabled: true, vin: VIN, token: 't' }] });
    await initializeSpritmonitor(f.adapter);
    await updateSpritmonitorStatus(f.adapter, VIN, { status: 'token_refused', message: 'refused' });
    expect(f.states.get(`${VIN}.spritmonitor.status`)?.val).to.equal('token_refused');
    expect(f.states.get(`${VIN}.spritmonitor.lastError`)?.val).to.equal('refused');
    await updateSpritmonitorStatus(f.adapter, VIN, { status: 'ok', entryId: 901 });
    expect(f.states.get(`${VIN}.spritmonitor.lastEntryId`)?.val).to.equal(901);
    expect(f.states.get(`${VIN}.spritmonitor.lastError`)?.val).to.equal('');
    expect(f.states.get(`${VIN}.spritmonitor.lastSuccess`)?.val).to.be.a('string');
  });
});
