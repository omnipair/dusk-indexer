import test from 'node:test';
import assert from 'node:assert/strict';
import { convertIdlToCamelCase } from '@coral-xyz/anchor/dist/cjs/idl';
import { BorshCoder,BN } from '@coral-xyz/anchor';
import type { Market } from '@omnipair/dusk-sdk';
import { portfolioFixture } from './duskPortfolioFixtures';
import { duskRawIdl } from '../services/duskMarketSimulation';
import { projectConcentratedCurve, resetRecenterFunding, withRecenterFunding, withRecenterTime } from '../services/duskConcentratedCurve';
import { cache } from '../utils/cache';

const n = (value: string|number) => new BN(String(value));

/** The fixture market placed as mainnet OMFG/USDV was on 2026-12-04: a band
 * stranded at its launch center with a pending, unfunded recenter step. */
function stranded() {
  const raw = portfolioFixture().source.groups[0].marketAccount;
  const market = new BorshCoder(convertIdlToCamelCase(duskRawIdl())).accounts.decode<Market>('market',Buffer.from(raw.data,'base64'));
  const amm = market.amm;
  amm.initialized = true;
  // Prices are at 1e18 since layout 25.
  amm.centerPriceE18 = n('136654049000000000');
  amm.priceEmaE18 = n('91171309000000000');
  amm.lastTradePriceE18 = n('89271834000000000');
  amm.lastAdjustmentSlot = n(475348439);
  amm.retainDynamicSurcharge = true;
  Object.assign(amm.concentratedCurveCache,{ tailLiquidity: n('129834886066185'),concentratedLiquidity: n('7738044857780397'),
    // The coordinate is isqrt(price_e18 * 1e18): the NAD coordinate times 1e9.
    outerLowerSqrtPriceE18: n('356538981000000000'),coreLowerSqrtPriceE18: n('365131515000000000'),
    coreUpperSqrtPriceE18: n('374259802000000000'),outerUpperSqrtPriceE18: n('383279404000000000') });
  Object.assign(amm.deferredControllerTarget,{ kind: 2,centerPriceE18: n('131884453000000000'),saturated: true });
  market.baseSide.reserves.protectedRecenterReserve = n(186);
  market.quoteSide.reserves.protectedRecenterReserve = n(248593);
  return market;
}

test('places the band, center, target and pending step from the account',() => {
  const curve = projectConcentratedCurve(stranded(),477449114)!;
  assert.deepEqual(curve,{
    schemaVersion: 'dusk-concentrated-curve.v1',
    sourceSlot: 477449114,
    centerPriceNad: '136654049',
    centerTargetPriceNad: '91171309',
    lastTradePriceNad: '89271834',
    centerPriceE18: '136654049000000000',
    centerTargetPriceE18: '91171309000000000',
    lastTradePriceE18: '89271834000000000',
    lastRecenterSlot: 475348439,
    lastRecenterAt: null,
    // sqrt² / 1e18, as the curve uses them, and that floored to NAD
    band: { coreLowerPriceNad: '133321023',coreUpperPriceNad: '140070399',
      outerLowerPriceNad: '127120044',outerUpperPriceNad: '146903101',
      coreLowerPriceE18: '133321023246195225',coreUpperPriceE18: '140070399393079204',
      outerLowerPriceE18: '127120044972518361',outerUpperPriceE18: '146903101530595216',
      tailLiquidity: '129834886066185',concentratedLiquidity: '7738044857780397' },
    recenterReserve: { baseRaw: '186',quoteRaw: '248593' },
    retainingSurcharge: true,
    nextStep: { centerPriceNad: '131884453',centerPriceE18: '131884453000000000',saturated: true },
    funding: null,
  });
});

/** The raw IDL's snake_case field names, as the market snapshot decodes them. */
function snakeCase(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(snakeCase);
  if (!value || typeof value !== 'object' || BN.isBN(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key,inner]) =>
    [key.replace(/[A-Z]/g,(letter) => `_${letter.toLowerCase()}`),snakeCase(inner)]));
}

test('reads the raw snake_case decode the market snapshot uses',() => {
  const camel = stranded();
  assert.deepEqual(projectConcentratedCurve(snakeCase(camel),1),projectConcentratedCurve(camel,1));
});

test('names no step when no center move is pending',() => {
  const market = stranded();
  market.amm.deferredControllerTarget.kind = 0;
  assert.equal(projectConcentratedCurve(market,1)!.nextStep,null);
});

test('places nothing before the curve is built',() => {
  const empty = stranded();
  empty.amm.initialized = false;
  assert.equal(projectConcentratedCurve(empty,1),null);
  const unbuilt = stranded();
  Object.assign(unbuilt.amm.concentratedCurveCache,{ outerLowerSqrtPriceE18: n(0),coreLowerSqrtPriceE18: n(0),
    coreUpperSqrtPriceE18: n(0),outerUpperSqrtPriceE18: n(0) });
  assert.equal(projectConcentratedCurve(unbuilt,1),null);
});

test('dates the last recenter from its slot, once, and never fails the read on it',async () => {
  const curve = projectConcentratedCurve(stranded(),1)!;
  cache.delete(`dusk:block_time:${curve.lastRecenterSlot}`);
  let calls = 0;
  const rpc = () => ({ getBlockTime: async (slot: number) => {
    calls++;
    assert.equal(slot,475348439);
    return 1795953222;
  } });
  const first = await withRecenterTime({ concentratedCurve: curve },rpc);
  assert.equal((first.concentratedCurve as typeof curve).lastRecenterAt,'2026-11-29T11:53:42.000Z');
  await withRecenterTime({ concentratedCurve: curve },rpc);
  assert.equal(calls,1);
  const failing = { ...curve,lastRecenterSlot: 475348440 };
  const unknown = await withRecenterTime({ concentratedCurve: failing },() => ({ getBlockTime: async () => {
    throw new Error('slot not available');
  } }));
  assert.equal((unknown.concentratedCurve as typeof curve).lastRecenterAt,null);
  const cpmm = { concentratedCurve: null };
  assert.equal(await withRecenterTime(cpmm,rpc),cpmm);
});

test('attaches the program search for the same center, refreshing at most once a minute in the background',async () => {
  resetRecenterFunding();
  const curve = projectConcentratedCurve(stranded(),477449114)!;
  const payload = { marketAddress: 'GWrmPqBcmBgX3fcE3GPA6xgCUP3Cbd4DRvXHyfwu1795',baseMint: 'base-mint',quoteMint: 'quote-mint',
    oraclePolicy: null,concentratedCurve: curve };
  const deployment = async () => ({ programId: 'program' }) as never;
  const funding = { asset: 'quote' as const,nextStepRaw: '3973840',walkSteps: 26,walkRaw: '35209021',
    walkEndCenterPriceNad: '91181179',walkEndCenterPriceE18: '91181179000000000',complete: true };
  const calls: unknown[][] = [];
  let resolve!: () => void;
  const settled = new Promise<void>((done) => { resolve = done; });
  const capture = async (...args: unknown[]) => {
    calls.push(args);
    queueMicrotask(resolve);
    return { market: payload.marketAddress,slot: 477449120,centerPriceNad: '136654049',centerPriceE18: '136654049000000000',funding };
  };
  let clock = 1_000_000;
  const now = () => clock;
  // The first read never waits for the search.
  assert.equal(withRecenterFunding(payload,deployment,capture,now),payload);
  await settled;
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(calls[0].slice(0,2),[{ market: payload.marketAddress,baseMint: 'base-mint',quoteMint: 'quote-mint',oracleAccounts: [] },477449114]);
  const attached = withRecenterFunding(payload,deployment,capture,now);
  assert.deepEqual((attached.concentratedCurve as typeof curve).funding,{ ...funding,sourceSlot: 477449120 });
  assert.equal(calls.length,1);
  // Another center: that search answers a different step.
  const moved = { ...payload,concentratedCurve: { ...curve,centerPriceNad: '131884453',centerPriceE18: '131884453000000000' } };
  assert.equal((withRecenterFunding(moved,deployment,capture,now).concentratedCurve as typeof curve).funding,null);
  clock += 60_000;
  withRecenterFunding(payload,deployment,capture,now);
  await new Promise((done) => setImmediate(done));
  assert.equal(calls.length,2);
});

test('a failed search leaves funding unknown and waits a minute to retry; a market on target is never searched',async () => {
  resetRecenterFunding();
  const curve = projectConcentratedCurve(stranded(),1)!;
  const payload = { marketAddress: 'market',baseMint: 'b',quoteMint: 'q',oraclePolicy: null,concentratedCurve: curve };
  let calls = 0,clock = 0;
  const failing = async () => { calls++; throw new Error('bank unavailable'); };
  withRecenterFunding(payload,async () => ({}) as never,failing,() => clock);
  await new Promise((done) => setImmediate(done));
  assert.equal((withRecenterFunding(payload,async () => ({}) as never,failing,() => clock).concentratedCurve as typeof curve).funding,null);
  assert.equal(calls,1);
  const settled = { ...payload,marketAddress: 'settled',concentratedCurve: { ...curve,nextStep: null,
    centerTargetPriceNad: curve.centerPriceNad,centerTargetPriceE18: curve.centerPriceE18 } };
  withRecenterFunding(settled,async () => ({}) as never,failing,() => clock);
  await new Promise((done) => setImmediate(done));
  assert.equal(calls,1);
});
