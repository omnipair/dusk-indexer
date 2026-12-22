import test from 'node:test';
import assert from 'node:assert/strict';
import { nadPrice, quoteHistorySelection, sideStartPriceNad } from '../services/duskQuoteHistory';
import { priceFixture } from './duskPriceFixtures';

const query = { market: priceFixture().source().market,side: 'base' as const,since: '2026-09-01T00:00:00Z',
  until: '2026-09-02T00:00:00Z',resolutionSeconds: 60,deploymentIdentitySha256: 'a'.repeat(64) };
test('native quote selection rejects changed sides, unbounded bars and invalid identity/time ranges',() => {
  assert.equal(quoteHistorySelection(query).since,'2026-09-01T00:00:00.000Z');
  for (const change of [
    { market: 'bad' },{ side: 'token0' },{ deploymentIdentitySha256: '' },{ resolutionSeconds: 1 },
    { resolutionSeconds: 60.5 },{ since: '2025-01-01T00:00:00Z' },{ since: query.until },
    { until: new Date(Date.now()+60_000).toISOString() },{ until: 'no' },
  ]) assert.throws(() => quoteHistorySelection({ ...query,...change } as typeof query),/selection/);
});
test('program quotes retain all nine NAD decimals and u64 precision without applying mint decimals again',() => {
  assert.equal(nadPrice('2500000000'),'2.5');
  assert.equal(nadPrice('1000000000'),'1');
  assert.equal(nadPrice('1'),'0.000000001');
  assert.equal(nadPrice('9007199254740993'),'9007199.254740993');
  assert.equal(nadPrice('18446744073709551615'),'18446744073.709551615');
  // A floored 1e18 quote-side price can exceed u64.
  assert.equal(nadPrice('100000000000000000000'),'100000000000');
  assert.equal(nadPrice('340282366920938463463374607431768211455'),'340282366920938463463374607431.768211455');
  for (const value of ['0','-1','1.0','01','NaN','340282366920938463463374607431768211456']) assert.throws(() => nadPrice(value));
});
test('a swap start price is the base price, and the program\'s inverse at 1e18 on the quote side, then floored',() => {
  // Devnet market ogZU: quote spot 981319869 = floor(1e18 / base spot 1019035720), here at 1e18.
  assert.equal(sideStartPriceNad('999999999000000000','base'),'999999999');
  assert.equal(sideStartPriceNad('999999999000000000','quote'),'1000000001');
  assert.equal(sideStartPriceNad('1019035720000000000','quote'),'981319869');
  assert.equal(sideStartPriceNad('740348120000000000','quote'),'1350715930');
  assert.equal(sideStartPriceNad('18446744073709551615000000000','base'),'18446744073709551615');
  assert.equal(sideStartPriceNad('1000000000000000000000000000','quote'),'1');
  // Inverting before flooring keeps a cheap base's quote price exact: 1.5e-9 per base.
  assert.equal(sideStartPriceNad('1500000000','quote'),'666666666666666666');
  assert.equal(sideStartPriceNad('1500000000','base'),'1');
  // Unavailable: absent, zero, or a price below one NAD on that side.
  for (const side of ['base','quote'] as const) {
    assert.equal(sideStartPriceNad(null,side),null);
    assert.equal(sideStartPriceNad('0',side),null);
  }
  assert.equal(sideStartPriceNad('1000000000000000000000000001','quote'),null);
  assert.equal(sideStartPriceNad('999999999','base'),null);
  for (const value of ['','-1','1.0','01','NaN','340282366920938463463374607431768211456'])
    assert.throws(() => sideStartPriceNad(value,'base'),/start price/);
});
