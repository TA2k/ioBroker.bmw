import { expect } from 'chai';
import { asRequestError, errorMessage } from './errors';

describe('errorMessage', () => {
  it('returns the message of Error instances', () => {
    expect(errorMessage(new Error('boom'))).to.equal('boom');
  });

  it('reads a message property of non-Error objects', () => {
    expect(errorMessage({ message: 'plain object' })).to.equal('plain object');
    expect(errorMessage({ message: 42 })).to.equal('42');
  });

  it('stringifies other thrown values', () => {
    expect(errorMessage('text')).to.equal('text');
    expect(errorMessage(undefined)).to.equal('undefined');
    expect(errorMessage(null)).to.equal('null');
  });
});

describe('asRequestError', () => {
  it('returns the same object with typed access to response data', () => {
    const original = Object.assign(new Error('Request failed'), {
      response: { status: 429, data: { exveErrorId: 'CU-429' } },
    });
    const view = asRequestError(original);
    expect(view).to.equal(original);
    expect(view.response?.status).to.equal(429);
    expect(view.response?.data?.exveErrorId).to.equal('CU-429');
  });
});
