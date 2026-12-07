import { expect } from 'chai';
import { API_QUOTA_LIMIT, BMW_QUOTA_COOLDOWN_MS, checkQuota, makeCarDataApiRequest, updateQuotaStates } from './cardataApi';
import { createFakeAdapter, httpError } from './libTestHelpers.test';

const DAY_MS = 24 * 60 * 60 * 1000;

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function fixture(apiCalls: number[] = []) {
  const f = createFakeAdapter();
  const requests: unknown[] = [];
  f.adapter.apiCalls = apiCalls;
  f.adapter.carDataQuotaBlockedUntil = 0;
  f.adapter.updateQuotaStates = () => updateQuotaStates(f.adapter);
  f.adapter.checkQuota = () => checkQuota(f.adapter);
  f.adapter.requestClient = async (config: unknown) => {
    requests.push(config);
    return { data: { ok: true } };
  };
  return { ...f, requests };
}

describe('lib/cardataApi quota tracking', () => {
  it('drops calls older than 24h and only persists the history when it changed', () => {
    const now = Date.now();
    const f = fixture([now - DAY_MS - 1000, now - 1000]);
    expect(updateQuotaStates(f.adapter)).to.deep.equal({ used: 1, remaining: API_QUOTA_LIMIT - 1 });
    expect(f.states.get('info.apiCallsHistory')?.val).to.equal(JSON.stringify([now - 1000]));

    f.states.clear();
    updateQuotaStates(f.adapter);
    expect(f.states.has('info.apiCallsHistory')).to.equal(false);
  });

  it('records a call and refuses it with a warning once the quota is used up', () => {
    const now = Date.now();
    const f = fixture(Array.from({ length: API_QUOTA_LIMIT - 1 }, (_, i) => now - i));
    expect(checkQuota(f.adapter)).to.equal(true);
    expect(f.adapter.apiCalls).to.have.length(API_QUOTA_LIMIT);
    expect(checkQuota(f.adapter)).to.equal(false);
    expect(f.adapter.apiCalls).to.have.length(API_QUOTA_LIMIT);
    expect(f.logs.warn.some(line => line.includes(`${API_QUOTA_LIMIT}/${API_QUOTA_LIMIT} calls used`))).to.equal(true);
  });
});

describe('lib/cardataApi makeCarDataApiRequest', () => {
  it('counts a successful request against the quota', async () => {
    const f = fixture();
    const response = await makeCarDataApiRequest(f.adapter, { url: 'https://example.invalid' }, 'test call');
    expect(response.data).to.deep.equal({ ok: true });
    expect(f.adapter.apiCalls).to.have.length(1);
  });

  it('does not count network errors without an HTTP response', async () => {
    const f = fixture();
    f.adapter.requestClient = async () => {
      throw Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' });
    };
    let thrown: unknown;
    await makeCarDataApiRequest(f.adapter, {}, 'test call').catch((error: unknown) => (thrown = error));
    expect((thrown as Error).message).to.equal('getaddrinfo EAI_AGAIN');
    expect(f.adapter.apiCalls).to.have.length(0);
  });

  it('starts the one-hour cooldown on CU-429 and skips requests while it lasts', async () => {
    const f = fixture();
    f.adapter.requestClient = async () => {
      throw httpError(403, { exveErrorId: 'CU-429' });
    };
    const before = Date.now();
    await makeCarDataApiRequest(f.adapter, {}, 'first call').catch(() => {});
    expect(f.adapter.apiCalls).to.have.length(1);
    expect(f.adapter.carDataQuotaBlockedUntil).to.be.at.least(before + BMW_QUOTA_COOLDOWN_MS);
    expect(Date.parse(String(f.states.get('info.carDataQuotaBlockedUntil')?.val))).to.equal(f.adapter.carDataQuotaBlockedUntil);

    f.adapter.requestClient = async () => {
      throw new Error('must not be called');
    };
    let thrown: any;
    await makeCarDataApiRequest(f.adapter, {}, 'second call').catch((error: unknown) => (thrown = error));
    expect(thrown.code).to.equal('BMW_CU_429_COOLDOWN');
    expect(f.adapter.apiCalls).to.have.length(1);
  });
});
