import test from 'node:test';
import assert from 'node:assert/strict';
import pool from '../config/database';
import { analyticsRead } from '../services/duskAnalytics';
import { listYieldRates } from '../services/duskYieldRates';

test('the ninth distinct analytics read is rejected before checkout, and errors return capacity',async t=>{
  let release!:()=>void;
  const wait=new Promise<void>(resolve=>{release=resolve;});
  let checkouts=0,releases=0;
  t.mock.method(pool,'connect',async()=>{
    checkouts++;
    return {query:async()=>({rows:[]}),release:()=>{releases++;}};
  });
  const work=Array.from({length:8},()=>analyticsRead(()=>wait));
  await assert.rejects(analyticsRead(async()=>0),{status:429,retryAfter:1});
  assert.equal(checkouts,8);
  release();
  await Promise.all(work);
  await assert.rejects(analyticsRead(async()=>{throw new Error('failed read');}),/failed read/);
  assert.equal(await analyticsRead(async()=>42),42);
  assert.equal(checkouts,releases);
});

test('matching windows share a pool checkout but failures, other markets and deployments never leak across requests',async t=>{
  const connect=t.mock.method(pool,'connect',async()=>{throw new Error('test checkout failed');});
  const options={deploymentIdentitySha256:'1'.repeat(64),since:'2026-09-01',until:'2026-09-02'};
  const calls=[listYieldRates(options),listYieldRates(options),listYieldRates({...options,market:'another'}),
    listYieldRates({...options,deploymentIdentitySha256:'2'.repeat(64)}),listYieldRates({...options,until:'2026-09-03'})];
  await Promise.all(calls.map(call=>assert.rejects(call,/test checkout failed/)));
  assert.equal(connect.mock.callCount(),4);
  await assert.rejects(listYieldRates(options),/test checkout failed/);
  assert.equal(connect.mock.callCount(),5);
});

test('a task may lower its pool size, never raise it past 50 or to garbage', async () => {
  const { poolSize } = await import('../config/database');
  assert.equal(poolSize('DUSK_DB_POOL_MAX', 20, {} as NodeJS.ProcessEnv), 20);
  assert.equal(poolSize('DUSK_DB_POOL_MAX', 20, { DUSK_DB_POOL_MAX: '6' } as NodeJS.ProcessEnv), 6);
  assert.equal(poolSize('DUSK_DB_POOL_MAX', 20, { DUSK_DB_POOL_MAX: '' } as NodeJS.ProcessEnv), 20);
  for (const value of ['51', '-1', '4.5', 'ten', '100'])
    assert.throws(() => poolSize('DUSK_DB_POOL_MAX', 20, { DUSK_DB_POOL_MAX: value } as NodeJS.ProcessEnv), /from 0 to 50/);
});

test('only an unexpected quote-history failure clears its cache', async () => {
  const { quoteHistoryFailureClearsCache } = await import('../services/duskQuoteHistory');
  assert.equal(quoteHistoryFailureClearsCache(Object.assign(new Error('busy'), { status: 429 })), false);
  assert.equal(quoteHistoryFailureClearsCache(Object.assign(new Error('bad side'), { status: 400 })), false);
  assert.equal(quoteHistoryFailureClearsCache(Object.assign(new Error('bad'), { statusCode: 404 })), false);
  assert.equal(quoteHistoryFailureClearsCache(new Error('connection reset')), true);
  assert.equal(quoteHistoryFailureClearsCache(Object.assign(new Error('db'), { status: 503 })), true);
  assert.equal(quoteHistoryFailureClearsCache(undefined), true);
  assert.equal(quoteHistoryFailureClearsCache(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })), false);
  assert.equal(quoteHistoryFailureClearsCache(new Error('timeout exceeded when trying to connect')), false);
});
