import { expect } from 'chai';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { REDUCED_TELEMATIC_KEYS, TELEMATIC_JSON_PATH, initializeTelematicData } from './telematicCatalogue';
import { createFakeAdapter } from './libTestHelpers.test';

describe('lib/telematicCatalogue', () => {
  it('points to telematic.json in the package root', () => {
    expect(TELEMATIC_JSON_PATH).to.equal(path.join(__dirname, '..', '..', 'telematic.json'));
    expect(fs.existsSync(TELEMATIC_JSON_PATH)).to.equal(true);
  });

  it('only uses catalogue keys in the reduced container set', () => {
    const catalogue = JSON.parse(fs.readFileSync(TELEMATIC_JSON_PATH, 'utf8')) as Array<{ technical_identifier?: string }>;
    const known = new Set(catalogue.map(item => item.technical_identifier));
    expect(REDUCED_TELEMATIC_KEYS.filter(key => !known.has(key))).to.deep.equal([]);
  });

  it('loads descriptions and value lists', () => {
    const f = createFakeAdapter();
    f.adapter.description = {};
    f.adapter.states = {};
    initializeTelematicData(f.adapter);
    expect(f.logs.error).to.deep.equal([]);
    expect(Object.keys(f.adapter.description).length).to.be.greaterThan(200);
    expect(Object.keys(f.adapter.states).length).to.be.greaterThan(0);
  });
});
