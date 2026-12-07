import { expect } from 'chai';
import { createAbrpStates, updateAbrpStatus } from './abrpStates';
import { createFakeAdapter } from './libTestHelpers.test';

const VIN = 'WBY11AA0000000001';

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function fixture(configured = true) {
  const f = createFakeAdapter();
  f.adapter.abrpConnectedVins = new Set<string>();
  f.adapter.abrp = { hasVehicle: () => configured };
  return f;
}

describe('lib/abrpStates', () => {
  it('logs the first accepted telemetry as info and later ones as debug', async () => {
    const f = fixture();
    const event = { type: 'success', telemetry: { soc: 55 } } as any;
    await updateAbrpStatus(f.adapter, VIN, event);
    await updateAbrpStatus(f.adapter, VIN, event);
    expect(f.logs.info).to.deep.equal([`ABRP accepted telemetry for ${VIN}: SoC 55%`]);
    expect(f.logs.debug).to.deep.equal([`ABRP accepted telemetry for ${VIN}: SoC 55%`]);
    expect(f.states.get(`${VIN}.abrp.lastSoc`)?.val).to.equal(55);
    expect(f.states.get(`${VIN}.abrp.status`)?.val).to.equal('ok');
  });

  it('stores errors and warns', async () => {
    const f = fixture();
    await updateAbrpStatus(f.adapter, VIN, { type: 'error', message: 'invalid token' } as any);
    expect(f.states.get(`${VIN}.abrp.lastError`)?.val).to.equal('invalid token');
    expect(f.states.get(`${VIN}.abrp.status`)?.val).to.equal('error');
    expect(f.logs.warn).to.deep.equal([`ABRP telemetry failed for ${VIN}: invalid token`]);
  });

  it('ignores vehicles without ABRP configuration', async () => {
    const f = fixture(false);
    await updateAbrpStatus(f.adapter, VIN, { type: 'error', message: 'x' } as any);
    await createAbrpStates(f.adapter, VIN);
    expect(f.states.size).to.equal(0);
    expect(f.objects.size).to.equal(0);
  });

  it('creates the ABRP channel and states for a configured vehicle', async () => {
    const f = fixture();
    await createAbrpStates(f.adapter, VIN);
    expect([...f.objects.keys()]).to.include.members([VIN, `${VIN}.abrp`, `${VIN}.abrp.sendNow`, `${VIN}.abrp.lastSoc`]);
    expect((f.objects.get(`${VIN}.abrp.lastSoc`) as any).common.unit).to.equal('%');
    expect(f.states.get(`${VIN}.abrp.status`)?.val).to.equal('waiting');
  });
});
