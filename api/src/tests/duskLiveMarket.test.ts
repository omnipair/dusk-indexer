import './duskAccruedInterestTestProtocol';
import test from 'node:test';
import assert from 'node:assert/strict';
import { BorshCoder, BN } from '@coral-xyz/anchor';
import { AccountLayout, AccountState, MintLayout, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { PublicKey } from '@solana/web3.js';
import { currentMarketCapacities, currentMarketSnapshot, marketPayloadSourceSlot, projectMarketSnapshot } from '../services/duskMarketService';
import type { MarketCapacities } from '../services/duskMarketCapacity';
import { duskRawIdl, LiveMarketSimulationSnapshot } from '../services/duskMarketSimulation';
import { cache } from '../utils/cache';
import { portfolioFixture } from './duskPortfolioFixtures';
import { encodeFixtureAccount, encodeFixtureType, fixtureKey } from './duskYieldCheckpointFixtures';
import { leverageCollateralAddress, tokenMetadataAddress } from '../services/duskMarketExtras';
import { withTrancheRates } from '../services/duskTrancheRates';

function liveFixture() {
  const fixture = portfolioFixture(),group = fixture.source.groups[0],decoder = new BorshCoder(duskRawIdl());
  const market = decoder.accounts.decode('Market',Buffer.from(group.marketAccount.data,'base64')) as any;
  const preview = decoder.types.decode('MarketPreview',Buffer.from(group.preview!,'base64')) as any;
  // The curve price differs from reserve ratio. Accrued isolated debt and
  // hLP funding debt must both survive the API/UI adapter.
  preview.base.spot_price_nad = new BN(3_000_000_000);
  preview.base.total_debt = new BN(7_000_000_000);
  preview.base.isolated_debt = new BN(2_000_000_000);
  preview.base.hlp_funding_debt = new BN(4_000_000_000);
  market.debt.fixed_base_shares = new BN(1_000_000_000);
  market.debt.base_borrow_index_nad = new BN(1_100_000_000);
  const accounts = ['base','quote'].map((side) => {
    const state = market[`${side}_side`],raw = Buffer.alloc(MintLayout.span);
    MintLayout.encode({ mintAuthorityOption: 0,mintAuthority: fixtureKey(0),supply: 100n,
      decimals: state.asset_decimals,isInitialized: true,freezeAuthorityOption: 0,freezeAuthority: fixtureKey(0) },raw);
    return { address: state.asset_mint.toBase58(),account: { owner: TOKEN_2022_PROGRAM_ID.toBase58(),executable: false,data: raw.toString('base64') } };
  });
  const vaults = ['base','quote'].flatMap((side,index) => {
    const state = market[`${side}_side`];
    return ['reserve','collateral','leverage'].map((kind,offset) => {
      const address = kind === 'leverage' ? new PublicKey(leverageCollateralAddress(group.market,state.asset_mint.toBase58())) : fixtureKey(200+index*3+offset);
      if (kind !== 'leverage') state[`${kind}_vault`] = address;
      const raw = Buffer.alloc(AccountLayout.span);
      AccountLayout.encode({ mint: state.asset_mint,owner: new PublicKey(group.market),amount: BigInt((offset+1)*100),
        delegateOption: 0,delegate: fixtureKey(0),state: AccountState.Initialized,isNativeOption: 0,isNative: 0n,
        delegatedAmount: 0n,closeAuthorityOption: 0,closeAuthority: fixtureKey(0) },raw);
      return { address: address.toBase58(),account: { owner: TOKEN_2022_PROGRAM_ID.toBase58(),executable: false,data: raw.toString('base64') } };
    });
  });
  const hlpMints = ['base','quote'].map((side,index) => {
    const state = market[`${side}_side`],raw = Buffer.alloc(MintLayout.span);
    market[`${side}_hlp_vault`].hlp_supply = new BN(40+index);
    market[`${side}_hlp_vault`].last_nav_nad = new BN(90_000_000_000+index);
    market[`${side}_hlp_vault`].funding_apr_ema_nad = new BN(50_000_000+index);
    market[`${side}_hlp_vault`].funding_apr_ema_last_slot = new BN(group.slot-10);
    MintLayout.encode({ mintAuthorityOption: 1,mintAuthority: new PublicKey(group.market),supply: BigInt(40+index),
      decimals: state.asset_decimals,isInitialized: true,freezeAuthorityOption: 0,freezeAuthority: fixtureKey(0) },raw);
    return { address: state.hlp_mint.toBase58(),account: { owner: TOKEN_2022_PROGRAM_ID.toBase58(),executable: false,data: raw.toString('base64') } };
  });
  const snapshot: LiveMarketSimulationSnapshot = { ...group,commitment: 'confirmed',accounts: [...accounts,...vaults,...hlpMints],
    marketAccount: { ...group.marketAccount,data: encodeFixtureAccount('Market',market).toString('base64') },
    preview: encodeFixtureType('MarketPreview',preview).toString('base64') };
  return { snapshot,market,references: fixture.source.references };
}
test('live payload uses one bank and preserves program debt, curve price and explicit USD references',() => {
  const sample = liveFixture(),payload = projectMarketSnapshot(sample.snapshot,sample.references) as any;
  assert.equal(payload.state.sourceSlot,sample.snapshot.slot); assert.equal(payload.state.healthSourceSlot,sample.snapshot.slot);
  assert.equal(payload.state.fixedBaseDebt,'1100000000'); assert.equal(payload.state.baseTotalDebt,'7000000000');
  assert.equal(payload.state.baseIsolatedDebt,'2000000000'); assert.equal(payload.state.baseHlpFundingDebt,'4000000000');
  assert.equal(payload.state.baseSpotPriceNad,'3000000000'); assert.equal(payload.state.previewStatus,'available');
  assert.equal(payload.displayPrices.prices.find((row: any) => row.mint === payload.baseMint).priceUsd,'3');
  assert.equal(payload.displayPrices.prices.find((row: any) => row.mint === payload.baseMint).quality,'derived-reference');
  assert.deepEqual(payload.deposits,{ schemaVersion: 'dusk-market-deposits.v1',sourceSlot: sample.snapshot.slot,basis: 'reserve-and-collateral-custody.v1',
    baseReserveAmount: '100',quoteReserveAmount: '100',baseCollateralAmount: '200',quoteCollateralAmount: '200',baseLeverageAmount: '300',quoteLeverageAmount: '300' });
  assert.equal(payload.tokenMetadata.base,null);
});

test('LP interest liability is the ledger credit less the current operator share, and no interest vault is served',() => {
  const sample = liveFixture();
  Object.assign(sample.market.base_side.fees.ledger,{ credited: new BN(900),operator_claimable: new BN(200) });
  sample.snapshot.marketAccount.data = encodeFixtureAccount('Market',sample.market).toString('base64');
  const payload = projectMarketSnapshot(sample.snapshot,sample.references) as any;
  assert.equal(payload.state.baseLpInterestFeeLiability,'700');
  assert.equal(payload.state.quoteLpInterestFeeLiability,'0');
  assert.equal('baseInterestVault' in payload,false);
  assert.equal('quoteInterestVault' in payload,false);
});

test('senior earnings survive funded and wiped permanent seeds, with or without a jrLP mint', async () => {
  for (const initialized of [false, true]) {
    for (const backing of ['9999999', '0']) {
      const sample = liveFixture();
      sample.market.junior_mint = initialized ? fixtureKey(199) : PublicKey.default;
      sample.market.base_side.shares.srlp_supply = new BN('10000000000');
      sample.market.quote_side.shares.srlp_supply = new BN('10000000000');
      Object.assign(sample.market.tranches, {
        junior_reserve_shares: new BN(backing),
        junior_receipt_supply: new BN(9999999),
        permanent_receipts: new BN(9999999),
        queued_receipts: new BN(0),
        generation: new BN(0),
      });
      sample.market.tranche_policy.junior_income_share_bps = 5000;
      const snapshot = { ...sample.snapshot,
        marketAccount: { ...sample.snapshot.marketAccount,
          data: encodeFixtureAccount('Market', sample.market).toString('base64') } };
      const projected = projectMarketSnapshot(snapshot, sample.references);
      const payload = await withTrancheRates(projected, snapshot.deploymentIdentitySha256, async (_identity, meta) => ({
        market: meta.market, growth: 'recorded', swapRatePct: '1.50133052', interestRatePct: '0',
      }));
      assert.equal((payload.srlpRates as any).totalRatePct, '1.50133052');
      const tranches = payload.tranches as any;
      if (!initialized) {
        // The v1 minted-cohort projection is null even when junior seed
        // accounting exists. It must not control the senior earnings read.
        assert.equal(payload.juniorMint, null);
        assert.equal(tranches, null);
      } else {
        assert.equal(tranches.juniorReserveShares, backing);
        assert.equal(tranches.juniorReceiptSupply, '9999999');
        assert.equal(tranches.permanentReceipts, '9999999');
        assert.equal(tranches.rates.senior.totalRatePct, '1.50133052');
        assert.equal(tranches.rates.junior === null, backing === '0');
      }
    }
  }
});

test('deposits reject foreign vaults and only an observed absent leverage PDA is zero',() => {
  const sample = liveFixture(),vault = sample.snapshot.accounts[2];
  vault.account!.owner = fixtureKey(197).toBase58();
  assert.throws(() => projectMarketSnapshot(sample.snapshot,sample.references),/valid collateral vault/);
  vault.account!.owner = TOKEN_2022_PROGRAM_ID.toBase58();
  const leverage = sample.snapshot.accounts.find((item) => item.address === leverageCollateralAddress(sample.snapshot.market,sample.market.base_side.asset_mint.toBase58()))!;
  leverage.account = null;
  assert.equal((projectMarketSnapshot(sample.snapshot,sample.references) as any).deposits.baseLeverageAmount,'0');
  leverage.account = { owner: PublicKey.default.toBase58(),executable: false,data: '' };
  assert.equal((projectMarketSnapshot(sample.snapshot,sample.references) as any).deposits.baseLeverageAmount,'0');
  sample.snapshot.accounts = sample.snapshot.accounts.filter((item) => item !== leverage);
  assert.throws(() => projectMarketSnapshot(sample.snapshot,sample.references),/valid collateral vault/);
});
test('a failed preview preserves market inventory and marks every preview-only value unavailable',() => {
  const sample = liveFixture(),payload = projectMarketSnapshot({ ...sample.snapshot,preview: null,basis: 'rpc-account',previewUnavailable: true },sample.references) as any;
  assert.equal(payload.marketAddress,sample.snapshot.market); assert.equal(payload.state.baseLiveReserve,'100000000000');
  for (const field of ['baseTotalDebt','baseBorrowAprNad','baseSpotPriceNad','baseDebtHealthBps','healthSourceSlot']) assert.equal(payload.state[field],null);
  assert.equal(payload.state.previewStatus,'unavailable'); assert.equal(payload.state.stateBasis,'rpc-account');
  assert.deepEqual(payload.displayPrices.prices,[]);
});
test('borrow underwriting inputs come from the same preview, and leverage exposure from the market account',() => {
  const sample = liveFixture(),decoder = new BorshCoder(duskRawIdl());
  const preview = decoder.types.decode('MarketPreview',Buffer.from(sample.snapshot.preview!,'base64')) as any;
  Object.assign(preview.base,{ directional_price_ema_nad: new BN(2_900_000_000),conservative_depth_nad: new BN('80000000000000'),
    daily_borrow_limit: new BN(8_000_000_000),daily_borrow_remaining: new BN(6_500_000_000) });
  Object.assign(preview.quote,{ directional_price_ema_nad: new BN(340_000_000),conservative_depth_nad: new BN('240000000000000'),
    daily_borrow_limit: new BN(24_000_000_000),daily_borrow_remaining: new BN(24_000_000_000) });
  sample.snapshot.preview = encodeFixtureType('MarketPreview',preview).toString('base64');
  Object.assign(sample.market.debt,{ leverage_base_collateral: new BN(1_234),leverage_quote_collateral: new BN(5_678) });
  sample.snapshot.marketAccount.data = encodeFixtureAccount('Market',sample.market).toString('base64');
  const previewOnly = ['baseDirectionalPriceEmaNad','quoteDirectionalPriceEmaNad','baseConservativeDepthNad','quoteConservativeDepthNad',
    'baseDailyBorrowLimit','quoteDailyBorrowLimit','baseDailyBorrowRemaining','quoteDailyBorrowRemaining'];
  const state = (projectMarketSnapshot(sample.snapshot,sample.references) as any).state;
  assert.deepEqual(Object.fromEntries(previewOnly.map((field) => [field,state[field]])),{
    baseDirectionalPriceEmaNad: '2900000000',quoteDirectionalPriceEmaNad: '340000000',
    baseConservativeDepthNad: '80000000000000',quoteConservativeDepthNad: '240000000000000',
    baseDailyBorrowLimit: '8000000000',quoteDailyBorrowLimit: '24000000000',
    baseDailyBorrowRemaining: '6500000000',quoteDailyBorrowRemaining: '24000000000' });
  assert.equal(state.leverageBaseCollateral,'1234'); assert.equal(state.leverageQuoteCollateral,'5678');
  // A rejected preview withholds every preview value; the account's own
  // leverage exposure is still the decoded bank's.
  const unavailable = (projectMarketSnapshot({ ...sample.snapshot,preview: null,basis: 'rpc-account',previewUnavailable: true },sample.references) as any).state;
  for (const field of previewOnly) assert.equal(unavailable[field],null);
  assert.equal(unavailable.leverageBaseCollateral,'1234'); assert.equal(unavailable.leverageQuoteCollateral,'5678');
});
test('a failed preview says why on the market state, and a working one says nothing',() => {
  const sample = liveFixture(),failure = { reason: 'oracle-stale' as const,errorName: 'OracleStale',errorCode: 6144 };
  const stale = projectMarketSnapshot({ ...sample.snapshot,preview: null,basis: 'rpc-account',previewUnavailable: true,previewFailure: failure },sample.references) as any;
  assert.deepEqual(stale.state.previewFailure,failure);
  // A capture made before the field existed cannot say why.
  const older = projectMarketSnapshot({ ...sample.snapshot,preview: null,basis: 'rpc-account',previewUnavailable: true },sample.references) as any;
  assert.equal(older.state.previewStatus,'unavailable'); assert.equal(older.state.previewFailure,null);
  const working = projectMarketSnapshot(sample.snapshot,sample.references) as any;
  assert.equal(working.state.previewStatus,'available'); assert.equal(working.state.previewFailure,null);
});
test('operator roles and fee terms come from the same decoded market bank without a preview',() => {

  const sample = liveFixture();
  Object.assign(sample.market.operator, { authority: fixtureKey(90), manager: fixtureKey(91),
    epoch: new BN('9007199254740993'), next_nonce: new BN(12), pending: PublicKey.default,
    pending_author: PublicKey.default, revenue_epoch: new BN(7), revenue_recipient: fixtureKey(92), interest_share_bps: 5000 });
  const payload = projectMarketSnapshot({ ...sample.snapshot, preview: null, basis: 'rpc-account', previewUnavailable: true,
    marketAccount: { ...sample.snapshot.marketAccount, data: encodeFixtureAccount('Market',sample.market).toString('base64') } },sample.references) as any;
  assert.deepEqual(payload.operator, { authority: fixtureKey(90).toBase58(), manager: fixtureKey(91).toBase58(),
    epoch: '9007199254740993', nextNonce: '12', pending: null, pendingAuthor: null, revenueEpoch: '7',
    revenueRecipient: fixtureKey(92).toBase58(), interestShareBps: 5000 });
  assert.equal(payload.insurance, undefined);
  assert.equal(payload.tranchePolicy.requestFeeBps,50);
  assert.equal(payload.tranchePolicy.liquidationFeeBps,300);
  assert.equal(payload.state.sourceSlot,sample.snapshot.slot);
});
test('a missing or foreign mint cannot be used as the market token program',() => {
  const sample = liveFixture(); sample.snapshot.accounts[0].account!.owner = fixtureKey(198).toBase58();
  assert.throws(() => projectMarketSnapshot(sample.snapshot,sample.references),/token program/);
  sample.snapshot.accounts=[];
  assert.throws(() => projectMarketSnapshot(sample.snapshot,sample.references),/omits a mint/);
});
test('snapshot caching respects a newer discovery or confirmation floor and full identity',async () => {
  cache.clear(); const sample = liveFixture(),market = new PublicKey(sample.snapshot.market),calls: number[] = [],requested: string[][] = [];
  const capture = async (_market: string,minSlot: number,extras: string[] = []) => { calls.push(minSlot); requested.push(extras); return { ...sample.snapshot,slot: minSlot }; };
  const identity = sample.snapshot.deploymentIdentitySha256;
  await currentMarketSnapshot(market,sample.market,100,identity,capture);
  await currentMarketSnapshot(market,sample.market,99,identity,capture);
  const newer = await currentMarketSnapshot(market,sample.market,101,identity,capture);
  assert.equal(newer.slot,101); assert.deepEqual(calls,[100,101]);
  const lpMints=[sample.market.srlp_mint,sample.market.base_side.hlp_mint,sample.market.quote_side.hlp_mint]
    .map((value: PublicKey)=>value.toBase58());
  for (const mint of lpMints) {
    assert.ok(requested[0].includes(mint));
    assert.ok(requested[0].includes(tokenMetadataAddress(mint)));
  }
  await assert.rejects(currentMarketSnapshot(market,sample.market,101,'c'.repeat(64),capture),/identity or slot/);
  cache.clear();
});

const capacities = (slot: number): MarketCapacities => ({
  hlp: { base: { status: 'ready',fundingLimitGross: '1000',fundingLimitNet: '990',sourceSlot: slot+1 },quote: null },
  borrow: { base: null,quote: { collateralAsset: 'base',referenceCollateralAmount: '1000000000',collateralValueNad: '2500000000',
    maxDebtByHealth: '10',maxDebtByCash: '20',maxDebtByDailyLimit: '30',maxDebt: '10',maxCfBps: 6000,liquidationCfBps: 7000,sourceSlot: slot+2 } },
});
test('the fee family\'s schedule beyond the base fee is published with the AMM config',() => {
  const sample = liveFixture();
  Object.assign(sample.market.config.amm,{ swap_fee_collect_mode: 2,compounding_fee_bps: 150,launch_fee_start_bps: 900,
    launch_fee_duration_seconds: new BN('9007199254740993'),launch_fee_decay_mode: 1,launch_rate_limit_reference_nad: new BN(5) });
  const payload = projectMarketSnapshot({ ...sample.snapshot,
    marketAccount: { ...sample.snapshot.marketAccount,data: encodeFixtureAccount('Market',sample.market).toString('base64') } },sample.references) as any;
  assert.equal(payload.config.amm.swapFeeCollectMode,2); assert.equal(payload.config.amm.compoundingFeeBps,150);
  assert.equal(payload.config.amm.launchFeeStartBps,900); assert.equal(payload.config.amm.launchFeeDurationSeconds,'9007199254740993');
  assert.equal(payload.config.amm.launchFeeDecayMode,1); assert.equal(payload.config.amm.launchRateLimitReferenceNad,'5');
  assert.equal(payload.config.amm.launchMarketNumberOfPeriods,0);
});
test('the live concentration ramp record comes from the same market bank, with or without a preview',() => {
  const sample = liveFixture(),slot = sample.snapshot.slot;
  const idle = projectMarketSnapshot(sample.snapshot,sample.references) as any;
  assert.equal(idle.concentrationRamp.active,false); assert.equal(idle.concentrationRamp.sourceSlot,slot);
  sample.market.amm.concentration_ramp = { active: true,
    start: { peak_amplification_nad: new BN('6000000000'),core_half_width_bps: 120,fade_width_bps: 240 },
    target: { peak_amplification_nad: new BN('18446744073709551615'),core_half_width_bps: 50,fade_width_bps: 65535 },
    start_slot: new BN(471_400_000),end_slot: new BN(471_516_000),last_attempt_slot: new BN(471_400_100) };
  const snapshot = { ...sample.snapshot,marketAccount: { ...sample.snapshot.marketAccount,
    data: encodeFixtureAccount('Market',sample.market).toString('base64') } };
  const expected = { schemaVersion: 'dusk-concentration-ramp.v1',sourceSlot: slot,active: true,
    start: { peakAmplificationNad: '6000000000',coreHalfWidthBps: 120,fadeWidthBps: 240 },
    target: { peakAmplificationNad: '18446744073709551615',coreHalfWidthBps: 50,fadeWidthBps: 65535 },
    startSlot: '471400000',endSlot: '471516000',lastAttemptSlot: '471400100' };
  assert.deepEqual((projectMarketSnapshot(snapshot,sample.references) as any).concentrationRamp,expected);
  const unavailable = projectMarketSnapshot({ ...snapshot,preview: null,basis: 'rpc-account',previewUnavailable: true },sample.references) as any;
  assert.deepEqual(unavailable.concentrationRamp,expected);
});
test('hLP vaults and their mint supplies come from the preview bank, with capacity from later previews',() => {
  const sample = liveFixture(),slot = sample.snapshot.slot;
  const payload = projectMarketSnapshot(sample.snapshot,sample.references,capacities(slot)) as any;
  assert.deepEqual(payload.hlp,{ schemaVersion: 'dusk-market-hlp.v1',sourceSlot: slot,
    base: { mint: sample.market.base_side.hlp_mint.toBase58(),decimals: 9,mintSupply: '40',hlpSupply: '40',lastNavNad: '90000000000',
      fundingAprEmaNad: '50000000',fundingAprEmaLastSlot: String(slot-10),capacity: capacities(slot).hlp.base },
    quote: { mint: sample.market.quote_side.hlp_mint.toBase58(),decimals: 6,mintSupply: '41',hlpSupply: '41',lastNavNad: '90000000001',
      fundingAprEmaNad: '50000001',fundingAprEmaLastSlot: String(slot-10),capacity: null } });
  assert.deepEqual(payload.borrow,{ schemaVersion: 'dusk-market-borrow.v1',base: null,quote: capacities(slot).borrow.quote });
  assert.equal(marketPayloadSourceSlot(payload),slot+2,'the envelope must cover the latest capacity preview');
  const bare = projectMarketSnapshot(sample.snapshot,sample.references) as any;
  assert.equal(bare.borrow,null); assert.equal(bare.hlp.base.capacity,null); assert.equal(marketPayloadSourceSlot(bare),slot);
});
test('a rejected preview publishes no vault values and a foreign hLP mint is refused',() => {
  const sample = liveFixture();
  const unavailable = projectMarketSnapshot({ ...sample.snapshot,preview: null,basis: 'rpc-account',previewUnavailable: true },sample.references) as any;
  assert.equal(unavailable.hlp,null);
  const mint = sample.snapshot.accounts.find((entry) => entry.address === sample.market.base_side.hlp_mint.toBase58())!;
  const raw = Buffer.from(mint.account!.data,'base64'),decoded = MintLayout.decode(raw);
  MintLayout.encode({ ...decoded,mintAuthority: fixtureKey(199) },raw);
  mint.account = { ...mint.account!,data: raw.toString('base64') };
  assert.throws(() => projectMarketSnapshot(sample.snapshot,sample.references),/hLP mint authority/);
  sample.snapshot.accounts = sample.snapshot.accounts.filter((entry) => entry !== mint);
  assert.throws(() => projectMarketSnapshot(sample.snapshot,sample.references),/valid hLP mint/);
});
test('capacity is quoted once per market bank and not at all without a preview payer',async () => {
  cache.clear(); const sample = liveFixture(),calls: number[] = [];
  const capture = async (input: { baseHlpMint: string },slot: number) => {
    assert.equal(input.baseHlpMint,sample.market.base_side.hlp_mint.toBase58()); calls.push(slot); return capacities(slot);
  };
  const rpc = () => ({ simulateTransaction: async () => { throw new Error('unused'); } });
  assert.equal(await currentMarketCapacities(sample.snapshot,null,capture,rpc),null);
  const first = await currentMarketCapacities(sample.snapshot,fixtureKey(80).toBase58(),capture,rpc);
  assert.deepEqual(await currentMarketCapacities(sample.snapshot,fixtureKey(80).toBase58(),capture,rpc),first);
  await currentMarketCapacities({ ...sample.snapshot,slot: sample.snapshot.slot+5 },fixtureKey(80).toBase58(),capture,rpc);
  assert.deepEqual(calls,[sample.snapshot.slot,sample.snapshot.slot+5]);
  cache.clear();
});

test('market payload exposes configured Oracle terms even when its valuation preview is unavailable', async () => {
  const { mock } = await import('node:test');
  const { readFileSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const { IdlCoder } = await import('@coral-xyz/anchor/dist/cjs/coder/borsh/idl');
  const schema = await import('../services/duskProtocolSchema');
  const sample = liveFixture();
  assert.equal((projectMarketSnapshot(sample.snapshot,sample.references).oraclePolicy as { lambdaBps: number }).lambdaBps,0);
  const root = resolve(__dirname,'../../../protocol/candidates/next-2026-10-31-8fadcc31');
  const idl = JSON.parse(readFileSync(resolve(root,'idl/dusk.json'),'utf8'));
  const golden = JSON.parse(readFileSync(resolve(root,'fixtures/oracle-wire.json'),'utf8'));
  const candidate = new BorshCoder(idl).accounts.decode('Market',Buffer.from(golden.marketHex,'hex')) as any;
  sample.market.oracle = candidate.oracle;
  sample.market.version = 7;
  sample.market.parameter_revisions = Array.from({ length: 8 },() => new BN(0));
  const layout = IdlCoder.typeDefLayout({ typeDef: idl.types.find((row: { name: string }) => row.name === 'Market'),types: idl.types });
  const bytes = Buffer.alloc(32768),length = layout.encode(sample.market,bytes);
  const encoded = Buffer.concat([Buffer.from(idl.accounts.find((row: { name: string }) => row.name === 'Market').discriminator),bytes.subarray(0,length)]);
  const pinned = mock.method(schema,'pinnedDuskIdl',() => idl);
  try {
    const payload = projectMarketSnapshot({ ...sample.snapshot,preview: null,basis: 'rpc-account',previewUnavailable: true,
      marketAccount: { ...sample.snapshot.marketAccount,data: encoded.toString('base64') } },sample.references) as any;
    assert.equal(payload.oraclePolicy.lambdaBps,3500);
    assert.equal(payload.oraclePolicy.baseFeedId,'01'.repeat(32));
    assert.equal(payload.oraclePolicy.maxAgeSlots,'18446744073709551615');
    assert.equal(payload.parameterRevisions.length,8);
    assert.equal(payload.state.previewStatus,'unavailable');
    assert.equal(payload.state.baseSpotPriceNad,null);
  } finally { pinned.mock.restore(); }
});
