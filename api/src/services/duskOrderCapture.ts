import { createHash } from 'node:crypto';
import { previewDuskExitOrderMark } from './duskExitOrderMark';
import { marketLayoutVersion } from './duskProtocolSchema';
// Backend display capture; ported from the reviewed webapp adapter.
import {
  createLeverageDelegateProgram,
  deriveLeverageOrderAddress,
  deriveLeveragePositionAddress,
  deriveMarketAddress,
} from './virtualBook/native';
import { PublicKey, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';

import { previewDuskEntryOrder } from './duskEntryOrderPreview';
import { minimumDuskReadSlot } from './virtualBook/native';
import { previewDuskHlpOrderTrigger } from './duskOrderTrigger';
import { readAtWalletSlot } from './duskWalletRpc';
import { assertRetiredHlpCohort, hlpCohortAddress } from './duskHlpCohort';
import { currentAccountMarkets, currentAccountMarket } from './duskAccountScope';

import type { DuskDeploymentEnvelope } from './duskDeploymentService';
import type { DuskReadBoundary } from './virtualBook/native';
import type {
  Dusk,
  HlpCohort,
  LeverageDelegateProgram,
  LeveragePosition,
  Market,
} from '@omnipair/dusk-sdk';

type Name = 'leverageOrder' | 'leverageEntryOrder' | 'hlpOrder';
type Account<N extends Name> = Awaited<
  ReturnType<LeverageDelegateProgram['account'][N]['all']>
>[number]['account'];
export type DuskOrderRow<N extends Name> = {
  address: string;
  raw: { account: Buffer; market: Buffer; position: Buffer | null };
  account: Account<N>;
  market: Market;
  position: LeveragePosition | null;
  unixTimestamp: bigint;
  slot: number;
  trigger?: Awaited<ReturnType<typeof previewDuskHlpOrderTrigger>>['value'];
  exitMark?: Awaited<ReturnType<typeof previewDuskExitOrderMark>>;
  entryMark?: Awaited<ReturnType<typeof previewDuskEntryOrder>>;
  retiredHlp?: { targetAsset: 0 | 1 };
};
export interface DuskOrderSnapshot {
  owner: string;
  deployment: DuskDeploymentEnvelope;
  observedAt: number;
  slot: number;
  exit: DuskOrderRow<'leverageOrder'>[];
  entry: DuskOrderRow<'leverageEntryOrder'>[];
  hlp: DuskOrderRow<'hlpOrder'>[];
}

/** Validate the pinned delegate PDA even if RPC ignored its owner/discriminator filters. */
export function assertDuskOrderIdentity<N extends Name>(
  name: N,
  address: PublicKey,
  account: Account<N>,
  owner: string,
  program: PublicKey,
) {
  if (account.owner.toBase58() !== owner)
    throw new Error('Order belongs to another wallet');
  const id = Buffer.alloc(8);
  id.writeBigUInt64LE(BigInt(account.orderId.toString()));
  const seeds =
    name === 'leverageEntryOrder'
      ? [
          Buffer.from('leverage_entry_order'),
          account.market.toBuffer(),
          account.owner.toBuffer(),
          id,
        ]
      : name === 'hlpOrder'
        ? [
            Buffer.from('hlp_order'),
            account.market.toBuffer(),
            account.owner.toBuffer(),
            (account as Account<'hlpOrder'>).targetHlpMint.toBuffer(),
            id,
          ]
        : null;
  const [expected, bump] = seeds
    ? PublicKey.findProgramAddressSync(seeds, program)
    : deriveLeverageOrderAddress(
        (account as Account<'leverageOrder'>).position,
        account.owner,
        account.orderId.toString(),
        program,
      );
  if (!address.equals(expected) || account.bump !== bump)
    throw new Error('Invalid order address or bump');
  if (name === 'leverageEntryOrder') {
    const entry = account as Account<'leverageEntryOrder'>;
    if (
      ![0, 1].includes(entry.debtAsset) ||
      !entry.position.equals(
        deriveLeveragePositionAddress(entry.market, entry.owner, entry.positionId, address)[0],
      )
    )
      throw new Error('Invalid entry position identity');
  } else if (![1, 2].includes((account as Account<'hlpOrder'>).kind))
    throw new Error('Unknown order kind');
  if (
    name === 'hlpOrder' &&
    ![0, 1, 2].includes((account as Account<'hlpOrder'>).status)
  )
    throw new Error('Unknown hLP order status');
}

/** Discover first, then re-read each order with its native market, position and Clock in one bank. */
export async function readDuskOrders(options: {
  dusk: Dusk;
  boundary: Pick<DuskReadBoundary, 'assertCompatibleForRead'>;
  deployment: DuskDeploymentEnvelope;
  owner: string;
  previewPayer?: string;
  kinds?: readonly Name[];
  selectedEntry?: PublicKey;
  signal?: AbortSignal;
}, dependencies = { exitMark: previewDuskExitOrderMark }): Promise<DuskOrderSnapshot> {
  const observedAt = Date.now();
  const { dusk, boundary, deployment, owner, signal } = options;
  const delegate = createLeverageDelegateProgram({
    provider: dusk.program.provider as Parameters<
      typeof createLeverageDelegateProgram
    >[0]['provider'],
  });
  if (
    dusk.program.programId.toBase58() !== deployment.programId ||
    delegate.programId.toBase58() !== deployment.leverageDelegateProgramId
  )
    throw new Error('Order SDK deployment mismatch');
  const connection = dusk.program.provider.connection;
  const before = await boundary.assertCompatibleForRead(deployment, signal);
  let floor = Math.max(deployment.sourceSlot, before.observedSlot, minimumDuskReadSlot(deployment));
  const kinds: Name[] = (['leverageOrder','leverageEntryOrder','hlpOrder'] as const)
    .filter(name => !options.kinds || options.kinds.includes(name));
  const discover = async (name: Name,minimumSlot: number,readSignal = signal) => {
    if (options.selectedEntry) {
      const pubkey = options.selectedEntry;
      if (name !== 'leverageEntryOrder') throw new Error('Invalid selected order kind');
      const result = await readAtWalletSlot({ readKind: 'orders', rpcMethod: 'getAccountInfo', minimumSlot }, () => connection.getAccountInfoAndContext(pubkey, {
        commitment: 'confirmed', minContextSlot: minimumSlot,
      }), readSignal);
      if (!Number.isSafeInteger(result.context.slot) || result.context.slot < minimumSlot)
        throw new Error('Order discovery is behind confirmed state');
      return {context: result.context, value: result.value ? [{pubkey, account: result.value}] : []};
    }
    const discovery = await readAtWalletSlot({ readKind: 'orders', rpcMethod: 'getProgramAccounts', minimumSlot: minimumSlot }, () => connection.getProgramAccounts(delegate.programId, {
      commitment: 'confirmed',withContext: true,minContextSlot: minimumSlot,
      filters: [{ memcmp: delegate.coder.accounts.memcmp(name) },{ memcmp: { offset: 8,bytes: owner } }],
    }),readSignal);
    if (!Number.isSafeInteger(discovery.context.slot) || discovery.context.slot < minimumSlot || discovery.value.length > 500)
      throw new Error('Order discovery is behind confirmed state');
    return discovery;
  };
  // The holdings stream asks only for hLP orders. A confirmed, owner-filtered
  // empty result needs no market scan. For a nonempty result the market scope
  // must cover discovery, and readKind rechecks any discovery below that bank.
  const holdings = kinds.length === 1 && kinds[0] === 'hlpOrder'
    ? await discover('hlpOrder', floor)
    : undefined;
  const scope = holdings && !holdings.value.length
    ? { markets: new Set<string>(), sourceSlot: holdings.context.slot }
    : await currentAccountMarkets(dusk, holdings?.context.slot ?? floor, signal);
  floor = scope.sourceSlot;
  // The three independent discoveries can share a round trip. Detail reads
  // still advance one monotonic floor; a prefetched discovery below that floor
  // is fetched again, never accepted merely because it satisfied an older one.
  const prefetched = new Map<Name,Awaited<ReturnType<typeof discover>>>();
  const controller = new AbortController(),cancel = () => controller.abort(signal?.reason);
  if (signal?.aborted) cancel(); else signal?.addEventListener('abort',cancel,{ once: true });
  try {
    await Promise.all(kinds.map(async name => { prefetched.set(name,holdings ?? await discover(name,floor,controller.signal)); }));
  } catch (error) { controller.abort(); throw error; }
  finally { signal?.removeEventListener('abort',cancel); }
  const readKind = async <N extends Name>(name: N): Promise<DuskOrderRow<N>[]> => {
    if (!kinds.includes(name)) return [];
    const offered = prefetched.get(name)!;
    const discovery = offered.context.slot >= floor ? offered : await discover(name,floor);
    floor = discovery.context.slot;
    const rows: DuskOrderRow<N>[] = [];
    const seen = new Set<string>();
    const discovered = discovery.value.flatMap(({ pubkey, account }) => {
      if (
        seen.has(pubkey.toBase58()) ||
        account.executable ||
        !account.owner.equals(delegate.programId) || account.data.length < 72
      )
        throw new Error('Invalid discovered order account');
      seen.add(pubkey.toBase58());
      if (!new PublicKey(account.data.subarray(8,40)).equals(new PublicKey(owner)))
        throw new Error('Order belongs to another wallet');
      if (!currentAccountMarket(account.data, scope.markets)) return [];
      const raw = delegate.coder.accounts.decode<Account<N>>(
        name,
        account.data,
      );
      assertDuskOrderIdentity(name, pubkey, raw, owner, delegate.programId);
      return [{ pubkey, raw }];
    });
    // Twenty orders keep each request below Solana's 100-account limit.
    for (let start = 0; start < discovered.length; start += 20) {
      const batch = discovered.slice(start, start + 20);
      const keys = new Map<string, PublicKey>([
        [SYSVAR_CLOCK_PUBKEY.toBase58(), SYSVAR_CLOCK_PUBKEY],
      ]);
      for (const { pubkey, raw } of batch) {
        for (const key of [
          pubkey,
          raw.market,
          ...(name === 'leverageOrder'
            ? [(raw as Account<'leverageOrder'>).position]
            : []),
          ...(name === 'hlpOrder' ? [hlpCohortAddress(raw.market,
            (raw as Account<'hlpOrder'>).targetHlpMint,dusk.program.programId)[0]] : []),
        ])
          keys.set(key.toBase58(), key);
      }
      const addresses = [...keys.values()];
      // RPC replicas can briefly return a Clock account from another bank
      // while advertising a newer context slot. Re-read the whole batch so
      // orders, market and Clock still come from one accepted bank.
      let response: Awaited<ReturnType<typeof connection.getMultipleAccountsInfoAndContext>> | undefined;
      let readFloor = floor;
      for (let attempt = 0; attempt < 3; attempt++) {
        const candidate = await readAtWalletSlot(
          { readKind: 'orders', rpcMethod: 'getMultipleAccounts', minimumSlot: readFloor },
          () => connection.getMultipleAccountsInfoAndContext(addresses, {
            commitment: 'confirmed', minContextSlot: readFloor,
          }), signal,
        );
        const candidateSlot = candidate.context.slot;
        if (!Number.isSafeInteger(candidateSlot) || candidateSlot < readFloor || candidate.value.length !== addresses.length)
          throw new Error('Order detail is behind confirmed state');
        const candidateClock = candidate.value[0];
        if (candidateClock && !candidateClock.executable &&
          candidateClock.owner.toBase58() === 'Sysvar1111111111111111111111111111111111111' &&
          candidateClock.data.length === 40 && candidateClock.data.readBigUInt64LE(0) === BigInt(candidateSlot) &&
          candidateClock.data.readBigInt64LE(32) > 0n) {
          response = candidate;
          break;
        }
        readFloor = candidateSlot;
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
      }
      if (!response) throw new Error('Invalid order Clock');
      const slot = response.context.slot;
      floor = slot;
      const infos = new Map(
        addresses.map((key, index) => [key.toBase58(), response.value[index]]),
      );
      const clock = infos.get(SYSVAR_CLOCK_PUBKEY.toBase58())!;
      const unixTimestamp = clock.data.readBigInt64LE(32);
      for (const { pubkey, raw } of batch) {
        const info = infos.get(pubkey.toBase58());
        if (!info) continue; // Cancelled/executed between discovery and detail.
        if (info.executable || !info.owner.equals(delegate.programId))
          throw new Error('Invalid order owner');
        const account = delegate.coder.accounts.decode<Account<N>>(
          name,
          info.data,
        );
        assertDuskOrderIdentity(
          name,
          pubkey,
          account,
          owner,
          delegate.programId,
        );
        if (!account.market.equals(raw.market))
          throw new Error('Order market changed');
        const marketInfo = infos.get(account.market.toBase58());
        if (
          !marketInfo ||
          marketInfo.executable ||
          !marketInfo.owner.equals(dusk.program.programId)
        )
          throw new Error('Order market is unavailable');
        const market = dusk.program.coder.accounts.decode<Market>(
          'market',
          marketInfo.data,
        );
        const [marketKey, marketBump] = deriveMarketAddress(
          market.baseSide.assetMint,
          market.quoteSide.assetMint,
          market.paramsHash,
        );
        if (
          market.version !== marketLayoutVersion() ||
          !marketKey.equals(account.market) ||
          market.bump !== marketBump
        )
          throw new Error('Invalid order market identity');
        let position: LeveragePosition | null = null;
        let positionBytes: Buffer | null = null;
        let retiredHlp: { targetAsset: 0 | 1 } | undefined;
        if (name === 'hlpOrder') {
          const target = (account as Account<'hlpOrder'>).targetHlpMint;
          if (!market.baseSide.hlpMint.equals(target) && !market.quoteSide.hlpMint.equals(target)) {
            const proof = infos.get(hlpCohortAddress(account.market,target,dusk.program.programId)[0].toBase58());
            if (!proof || proof.executable || !proof.owner.equals(dusk.program.programId))
              throw new Error('Unknown hLP order cohort');
            const cohort = dusk.program.coder.accounts.decode<HlpCohort>('hlpCohort',proof.data);
            assertRetiredHlpCohort(cohort,account.market,target,dusk.program.programId);
            retiredHlp = { targetAsset: cohort.targetAsset as 0 | 1 };
          }
        }
        if (name === 'leverageOrder') {
          const exit = account as Account<'leverageOrder'>;
          if (!exit.position.equals((raw as Account<'leverageOrder'>).position))
            throw new Error('Order position changed');
          const positionInfo = infos.get(exit.position.toBase58());
          if (positionInfo) {
            if (
              positionInfo.executable ||
              !positionInfo.owner.equals(dusk.program.programId)
            )
              throw new Error('Invalid order position owner');
            positionBytes = positionInfo.data;
            position = dusk.program.coder.accounts.decode<LeveragePosition>(
              'leveragePosition',
              positionInfo.data,
            );
            const [positionKey, bump] = deriveLeveragePositionAddress(
              position.market,
              position.owner,
              position.positionId,
              position.namespaceAuthority,
            );
            if (
              !positionKey.equals(exit.position) ||
              position.bump !== bump ||
              position.owner.toBase58() !== owner ||
              !position.market.equals(account.market) ||
              ![0, 1].includes(position.debtAsset)
            )
              throw new Error('Invalid order position identity');
          }
        }
        rows.push({
          address: pubkey.toBase58(),
          raw: {
            account: info.data,
            market: marketInfo.data,
            position: positionBytes,
          },
          account,
          market,
          position,
          unixTimestamp,
          slot,
          ...(retiredHlp ? { retiredHlp } : {}),
        });
      }
    }
    return rows;
  };
  const exit = await readKind('leverageOrder'),
    entry = await readKind('leverageEntryOrder'),
    hlp = await readKind('hlpOrder');
  // Preserve historical closeout semantics while the active layout uses EMA thresholds.
  if (options.previewPayer && marketLayoutVersion() >= 16) {
    // A TP and SL in the same captured market bank use the same risk EMA.
    // Share successful reads only within this capture, and only while their
    // observed slot still covers the advancing floor. Keep their original age.
    const marks = new Map<string,NonNullable<DuskOrderRow<'leverageOrder'>['exitMark']>>();
    for (const row of exit) {
      if (!row.position) { row.exitMark = null; continue; }
      const key = `${row.account.market}:${row.position.debtAsset}:${row.slot}:${createHash('sha256').update(row.raw.market).digest('hex')}`;
      const cached = marks.get(key),minimumSlot = Math.max(floor,row.slot);
      row.exitMark = cached && cached.slot >= minimumSlot ? { ...cached } : await dependencies.exitMark(
        dusk,row.account.market,row.market,row.position.debtAsset,options.previewPayer,minimumSlot,signal,
      ).catch(() => null);
      if (row.exitMark) { floor = Math.max(floor,row.exitMark.slot); marks.set(key,row.exitMark); }
    }
  }
  if (options.previewPayer)
    for (const row of entry) {
      // A failed price read must not remove the owner's escrowed order.
      row.entryMark = await previewDuskEntryOrder(
        dusk,
        row,
        options.previewPayer,
        floor,
        signal,
      ).catch(() => null);
      if (row.entryMark) floor = Math.max(floor, row.entryMark.slot);
    }
  if (options.previewPayer)
    for (const row of hlp) {
      if (row.account.status !== 0) continue;
      if (row.retiredHlp) { row.trigger = null; continue; }
      const targetAsset = row.market.baseSide.hlpMint.equals(
        row.account.targetHlpMint,
      )
        ? 0
        : row.market.quoteSide.hlpMint.equals(row.account.targetHlpMint)
          ? 1
          : -1;
      if (targetAsset < 0) throw new Error('Unknown hLP order vault');
      const trigger = await previewDuskHlpOrderTrigger(
        dusk,
        row.account.market,
        targetAsset,
        row.account.hlpAmount,
        options.previewPayer,
        floor,
        undefined,
        signal,
      ).catch(() => null);
      // An unexecutable trigger must not hide escrowed orders or wallet positions.
      if (trigger) {
        floor = Math.max(floor, trigger.slot);
        row.trigger = trigger.value;
      }
    }
  const after = await boundary.assertCompatibleForRead(deployment, signal, floor);
  if (after.observedSlot < floor || signal?.aborted)
    throw new Error('Order read was invalidated');
  return {
    owner,
    deployment,
    observedAt,
    slot: floor,
    exit,
    entry,
    hlp,
  };
}
