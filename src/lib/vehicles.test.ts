import { expect } from 'chai';
import { cleanObjects, getVehiclesv2 } from './vehicles';
import { createFakeAdapter } from './libTestHelpers.test';

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function fixture(mappings: unknown, config: Record<string, unknown> = {}) {
  const f = createFakeAdapter(config);
  const created: string[] = [];
  const cleaned: string[] = [];
  const remoteCalls: string[] = [];
  Object.assign(f.adapter, {
    carDataApiBase: 'https://api-cardata.bmwgroup.com',
    session: { access_token: 'mock-access' },
    vinArray: [],
    discoverySucceeded: false,
    initialLogin: false,
    makeCarDataApiRequest: async () => ({ data: mappings }),
    createVehicleStates: async (vin: string) => {
      created.push(vin);
    },
    cleanObjects: async (vin: string) => {
      cleaned.push(vin);
    },
    handleRemoteApiCall: async (vin: string, button: string) => {
      remoteCalls.push(`${vin}:${button}`);
    },
  });
  return { ...f, created, cleaned, remoteCalls };
}

describe('lib/vehicles getVehiclesv2', () => {
  it('adds new VINs, honours the ignore list and skips duplicates', async () => {
    const f = fixture([{ vin: 'VIN1' }, { vin: 'VIN2' }, { vin: 'VIN1' }, {}], { ignorelist: ' VIN2 ' });
    await getVehiclesv2(f.adapter, true);
    expect(f.adapter.discoverySucceeded).to.equal(true);
    expect(f.adapter.vinArray).to.deep.equal(['VIN1']);
    expect(f.created).to.deep.equal(['VIN1']);
    expect(f.cleaned).to.deep.equal(['VIN1']);
    expect(f.logs.info).to.include('Ignoring VIN2 (in ignore list)');
  });

  it('cleans old objects only on the first start', async () => {
    const f = fixture([{ vin: 'VIN1' }]);
    await getVehiclesv2(f.adapter, false);
    expect(f.cleaned).to.deep.equal([]);
    expect(f.created).to.deep.equal(['VIN1']);
  });

  it('fetches basicData once after an initial login and resets the flag', async () => {
    const f = fixture([{ vin: 'VIN1' }]);
    f.adapter.initialLogin = true;
    await getVehiclesv2(f.adapter, true);
    expect(f.remoteCalls).to.deep.equal(['VIN1:basicData']);
    expect(f.adapter.initialLogin).to.equal(false);
  });

  it('does not mark discovery as successful for an unexpected response', async () => {
    const f = fixture({ unexpected: true });
    await getVehiclesv2(f.adapter, true);
    expect(f.adapter.discoverySucceeded).to.equal(false);
    expect(f.logs.warn).to.include('Unexpected BMW CarData vehicle mappings response');
  });
});

describe('lib/vehicles cleanObjects', () => {
  it('recreates the device when upgrading from a remotev2 installation', async () => {
    const f = fixture([]);
    f.objects.set('VIN1.remotev2', { type: 'channel' });
    await cleanObjects(f.adapter, 'VIN1');
    expect(f.deleted[0]).to.deep.equal({ id: 'VIN1', options: { recursive: true } });
    expect(f.objects.get('VIN1')).to.deep.equal({ type: 'device', common: { name: 'VIN1' }, native: {} });
  });
});
