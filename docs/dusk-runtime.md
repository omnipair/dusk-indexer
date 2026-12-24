# Dusk runtime entrypoints

Build the daemon from the repository root with `cargo build --locked -p dusk-indexer-daemon`, or use `Dockerfile.dusk-indexer`. The Railway configuration in `indexer/railway.toml` assumes the repository root is its build context. The daemon starts through `scripts/dusk-indexer-entrypoint.sh`; `Dockerfile.indexer` and the `omnipair-carbon-indexer` executable remain reference code and are not Dusk deployment entrypoints. Commit the tested workspace `Cargo.lock` with dependency changes; the deployment build requires it.

The Dusk HTTP API uses `Dockerfile.dusk-api` and `api/dist/index.js`. `DATABASE_URL`, `DUSK_CLUSTER` and `DUSK_RPC_URL` must describe the intended deployment. The API has no default database/password. Its envelopes report the current executable metadata from `protocol/compatible-deployment.json`; this is release provenance, not a per-request on-chain binary attestation. The local quote runtime verifies its artifact against the matching manifest and deployment pin.

The active event identity is `(cluster, program_id, canonical_idl_sha256, protocol_revision)`, currently `devnet-2026-11-06-operators`. The compatible Dusk upgrade at finalized slot `519909294` preserves the program ID and generated IDL. `protocol/protocol.lock.json` retains the original history boundary, so existing markets, positions and events stay in the active views. Compatible upgrades update `protocol/compatible-deployment.json` and the matching `protocol/quote-runtime/` artifact and manifest before the API and workers are released. An IDL change requires a new revision and decoder review.

The native gRPC service validates change notices and API envelopes against the program and event revision. Deploy it alongside the daemon, API and workers.

## Deployment intervals

The active event revision starts at slot **519164380**. At startup the daemon checks the configured program IDs and loader links. A loader transaction is logged but does not stop ingestion. The decoder continues using the vendored IDL; an incompatible event or layout needs a new reviewed IDL and revision.

Migration 034 records the immutable original deployment pin and first slot, plus a historical verified-through bound. The compatible upgrade does not advance that bound using the newer binary. Migration 044 stops the bound from capping rows: the daemon streams confirmed transactions over a Helius Atlas WebSocket, so events can land after the original binary was replaced. Event persistence and cursor advancement still enforce the event revision's first slot. Database triggers reject mismatched program/IDL identities or slots before the release for registered revisions. Registration and observations share transaction locks, so a concurrent observation cannot evade the initial check. Contaminated existing current-revision history blocks registration; it is not relabelled or deleted. Historical identities remain intact.

An empty new-release history creates a cursor at the first deployment slot with no fabricated last signature. Each transaction raises the cursor's slot before its rows are written and sets the cursor's time after them. A 5-second heartbeat also sets the time, but only while the WebSocket delivers verified Clock updates, and it shares a lock with transaction writes, so every transaction that arrived before the cursor's time is written. The API serves the cursor as history coverage (`confirmed-stream.v1`) from the release's registration to the cursor's time. That is liveness, not proof of gap-free coverage. The stream starts at the chain tip, so a restart or a dropped connection leaves a gap; the daemon closes it itself. It records the cursor's last written slot when the stream starts or goes quiet (3 s without a Clock update), and once the stream delivers again it reads every successful transaction for both pinned programs from that slot with `getSignaturesForAddress` at `confirmed` and replays each through the stream's path. Writes are idempotent by event key and the streamed projections order by slot, so the overlap deduplicates and a late older event lands in its place. Catch-up is bounded by the release's first slot: history from earlier program revisions is never replayed under this identity. The same cursor stamps the deployment envelope: database reads carry the stream's slot, and the API refuses every read (503) once the cursor is more than 15 s old.

Re-ingest one transaction, for example one the stream logged as dropped:

```sh
target/debug/dusk-indexer-daemon --replay <signature>
```

Re-ingest everything from a slot onward (clamped to the release's first slot), then exit:

```sh
target/debug/dusk-indexer-daemon --catch-up-from <slot>
```

`npm run test:deployment-integration --prefix api` checks registration, immutable identity, boundary slots, contaminated history, cursor guards and concurrent writes in a disposable PostgreSQL database. All fixtures roll back. Native adapter tests also require fresh `--scan-accounts-once` and LP ownership captures under the current pin. CI provisions PostgreSQL, applies the checksummed manifest, captures read-only devnet discovery, runs the native tests and builds both service images. The container checks verify that every manifest migration and both pinned IDLs are actually present in the images.

The native CI job runs unit tests and rollback-only database fixtures. State
comes from streamed events, so no CI step reads devnet accounts.

## Migrations

`database/dusk-migrations.txt` is the only automatic migration manifest. It excludes the destructive reset SQL and the old retention policy. Both generic database scripts delegate to this manifest. The runner holds a PostgreSQL advisory lock, records checksums, stops on SQL errors and refuses altered applied migrations. It can adopt an existing foundation schema from the pre-ledger bootstrap.

Run migrations without starting the daemon:

```sh
DUSK_MIGRATE_ONLY=true bash scripts/dusk-indexer-entrypoint.sh
```

Migration 024 removes old event retention jobs. Until historical projections and archive coverage are complete, pruning the event stream would change the compatibility views' balances. A new retention policy must establish durable current state, completed historical allocation, and a replay/archive boundary first.

## Streamed state

Migration 046 derives current protocol state from canonical streamed events, as the v1 indexer keeps its positions. Nothing reads program accounts. Each view folds events in stream order (slot, then arrival):

- `streamed_markets` and `streamed_lp_mints`: one row per `MarketCreated`, with its srLP and two hLP mints.
- `streamed_leverage_positions`: the last lifecycle event decides open or closed; the last `LeveragePositionOpened`/`LeveragePositionUpdated` carries the post-state.
- `streamed_borrow_positions`: each lending event carries the position's post-state for what it changes: collateral from the latest `MarketCollateralDeposited`/`MarketCollateralWithdrawn`/`BorrowPositionLiquidated`, fixed debt shares from the latest `MarketDebtUpdated`/`BorrowPositionLiquidated`, the auction from `LiquidationAuctionStarted`/`LiquidationAuctionCancelled` and the events that report its side, and closure from the latest event (`closed`, or `DebtFreePositionClosed` for a borrow position).
- `streamed_lp_balances`: srLP and hLP balances per owner, from liquidity and hLP events (mints and burns) and `LpTransferred`, which the Token-2022 transfer hook on every LP mint emits for each transfer.
- `streamed_market_snapshots`: post-swap prices, growth indexes, reserves and srLP supply from canonical `SwapExecuted`, joined to `MarketCreated` for asset mints and decimals.
- `streamed_concentration_ramps` (migration 067): one row per `ConcentrationRampScheduled`, with the operator proposal, the start and target curve shapes, and the scheduled start and end slots. The market's `concentration_ramp.start` follows the applied shape, so the event is the only record of where a ramp started. Revisions before `mainnet-2026-12-22` do not emit the event, so the view is empty under their identities. `GET /api/dusk/v1/markets/:market/concentration-ramps` serves it newest first (see `API.md`).

State covers markets created since the release's first slot. Stream gaps inside the release are caught up; markets created under an earlier program revision have no events in this identity, so their state (LP holders, eligibility, proposals) is unknown rather than zero. The account scan, the LP token scan, `/api/dusk/v1/accounts/:kind` and `/api/dusk/v1/lp-ownership` are removed.

## Live reads

Values that change without a transaction (accrued interest, claimable yield, capacity, NAV, health) are read by the API when a capture runs, never by a timer: discovery comes from the streamed state above or the delegate's order instructions, and each value from an account read or an unsigned program preview at or after the stream's slot. Owner and liquidation captures are shared across replicas through `live_snapshots` (a 2 s capture interval), carry `observedAt`, `expiresAt = observedAt + 15000` and the highest slot they read, and are served under an envelope that covers that slot. A preview the program rejects is reported as unavailable, never as zero.

- Markets payload (`/markets/state`, `/markets/state/:market`, `payloads?kind=markets`): `hlp` (`dusk-market-hlp.v1`) gives each vault's hLP supply, `lastNavNad`, funding EMA and slot after the `preview_market` update, with its hLP mint supply from the same bank (`sourceSlot` equals the market state's), and `capacity`: the `preview_hlp_deposit_capacity` status and funding limits. Each vault also carries `rates` (`dusk-hlp-rates.v1`): the vault's net yield as v1 serves LP APR, over a trailing seven-day window cached for five minutes. The market's recorded srLP swap and interest rates (`readTrailingSrlpRate`: the market's streamed SwapExecuted events bound to its live identity, so a market created before the stream started is still measured; the last swap before the window stands for its start, and a market with no swap in the window has zero growth) are multiplied by the vault's gross leverage, NAV plus funding debt valued at the preview's spot price over NAV, and the funding rate is charged on leverage minus one. An empty vault uses `targetHlpLeverageBps`; a vault that has not paid funding uses the borrowed asset's current borrow rate instead of its funding EMA. `rates` is null when the rate read fails. `hlp` is null when the market preview is rejected. `borrow` (`dusk-market-borrow.v1`) is keyed by debt asset: `preview_borrow_capacity` for one whole collateral token (cash and daily-limit headroom, health-limited debt, collateral factors). Each capacity carries its own `sourceSlot`, at or after the market bank, and is cached with the market snapshot. `concentrationRamp` (`dusk-concentration-ramp.v1`) is the market account's ramp record from the same bank, with or without a preview: `active`, `start`, `target`, `startSlot`, `endSlot` and `lastAttemptSlot`. `start` and `startSlot` are the shape applied so far and its schedule position. A ramp held back by a guard stays active after `endSlot`, so completion is `active == false`, not the clock.
- Wallet payload: `lpBalances` gives the owner's nonzero srLP and hLP holdings from `streamed_lp_balances`, with the stream cursor slot and each market, mint and LP kind. `borrowValuations` values each open position in `streamed_borrow_positions` with `preview_borrow_position` (fixed debt, collateral value, health and liquidation terms per debt side, the position account's shares and auction state, the bank's Clock). `hlpPositions` gives, per vault the owner holds in `streamed_lp_balances` or escrows in open stop orders, the streamed wallet balance, the escrowed balance, the stop kinds and `preview_hlp_order_trigger`'s withdrawal price for their total. The wallet's hLP order list keeps executed and cancelled orders (status 1 and 2) until their yield is settled.
- Virtual book frame: `entryOrders` lists open leverage entry orders (latest create/cancel/execute instruction is the creation) with their terms read at or after the book's bank and the Clock of that read; closed and expired orders are dropped, and it is null when the read fails. At most 500 orders.
- `GET /api/dusk/v1/liquidations` (`dusk-liquidations.v1`): open borrow positions with debt, valued as in the wallet payload; `candidates` are those with a liquidatable side or a running auction, `unavailable` those whose preview was rejected.
- `GET /api/dusk/v1/owners/:owner/governance?market=` (`dusk-owner-governance.v1`): the srLP the owner has locked per proposal, folded from `ParameterProposalCreated` (a proposer's sponsorship), `ParameterProposalSupported` (the supporter's locked total) and `ParameterProposalSupportWithdrawn`; with `market`, whether its two srLP yield accounts exist and need growth.
- `GET /api/dusk/v1/owners/:owner/referral-partner` (`dusk-referral-partner.v1`): the partner's terms from `ReferralPartnerConfigured` and `ReferralRecipientUpdated`, and per market and asset its accrual amount from `ReferralInterestAccrued` and `ReferralInterestClaimed`. Whether each accrual account exists and each mint's transfer-fee schedule and epoch come from one account read, so `recipientCredit` is net of the fee in force now. Claims are paid from the market's reserve vault; streams carry no interest-vault address.
- `GET /api/dusk/v1/owners/:owner/yield` (`dusk-owner-yield.v1`): every LP the owner has held in `streamed_lp_balances`, including emptied holdings, and every hLP stop-order escrow not yet settled, valued from one `preview_market` bank with its yield accounts, LP holding, asset mints and Clock; `unavailable` names groups whose market preview was rejected. Interest is credited at accrual, so `interestAmount` is the holder's checkpointed interest plus its balance times the lane index change (ordinary srLP, junior, or the hLP vault's own index); interest a frozen vault holds for its creditors is not in that index. Harvest pays it from the asset's reserve cash as cash allows: `interestPayable` is that part, and the rest stays claimable. `recipientCredit` is the swap fees plus `interestPayable`, net of the asset's current Token-2022 transfer fee on that single transfer.

## Yield payment history

Migration 028 adds immutable history tables. The finalized claim projector, recorded-growth yield checkpoint worker, native price worker and portfolio capture worker are implemented locally. The legacy compatibility views must not be treated as native historical truth.

After the migration manifest has completed, build the API and run the claim worker:

```sh
npm run build --prefix api
npm run start:yield-claims-worker --prefix api -- --once
```

Omit `--once` to keep it running: it drains once, then again after every event the daemon writes, woken by the `dusk_event_ingested` notification (migration 045). A lost connection reconnects and drains, so a restart catches up. `railway.yield-claims.toml` defines the worker service. It requires `DATABASE_URL` and the same checked `protocol/` artifacts as ingestion. It reads already-attested finalized events and never signs or contacts a wallet. Apply migrations before starting it; it does not change the database schema itself.

Each bounded transaction selects unprojected `YieldClaimed` events through the full protocol identity and finalized canonical pointer. A PostgreSQL transaction lock serializes replicas. There is no monotonic slot cursor that could skip a later backfill at an older slot. Missing or contradictory event-time records and malformed values fail the batch without advancing it. Database guards bind every immutable projection to its exact observation, payload, blockhash and block time. Successful inserts notify native read consumers.

`GET /api/dusk/v1/owners/:owner/yield-claims` accepts optional `market`, `since`, `until`, `limit` and `offset`. It returns exact decimal-string payments, the earning owner, delegated caller, recipient, mint, and full finalized provenance. Gross swap-fee/interest yield and net recipient credit remain separate for transfer-fee tokens. The route uses the deployment envelope and fresh identity boundary.

Coverage reports indexed/projected/pending claim counts for the protocol identity. `projectionComplete` means all currently indexed finalized claims are projected; it does not prove historical ingestion coverage. `ingestionRangeComplete` and `accrualHistoryAvailable` remain false. An empty result must not be rendered as proof that the owner earned or claimed zero. Claimed cash flow is not event-time earned yield, and current LP balances or current token prices are never substituted for historical observations.

## Recorded yield growth

`SwapExecuted` publishes the post-swap price, EMA, reserves, srLP supply and growth indexes for both sides. `analytics/yield-rates` uses the latest canonical swap snapshot at or before each window boundary and prices each growth point from its committed snapshot. A snapshot remains valid until the next swap; there is no snapshot or program-price age cutoff. Its basis remains `committed-market-growth.v1` at `confirmed` commitment. The old yield-checkpoint worker, its account reads and `GET /api/dusk/v1/owners/:owner/yield-checkpoints` remain removed. Interest growth between swaps is reported at the next swap, so a window with no distinct swap snapshots has no measured rate.

## Dated price observations

Program prices come from canonical `SwapExecuted` snapshots at read time: the program's decimal-normalized, curve-aware spot quote per side, under the dated reference policy. Nothing simulates `preview_market` on a timer any more.

`protocol/devnet-price-references.json` carries the existing webapp's three explicit devnet display references, with a full protocol identity, effective date and source notes. They are configured demo valuations, not external market prices. Override the path with `DUSK_PRICE_REFERENCES_FILE` when using another reviewed policy. A program/IDL/revision change requires deliberately updating this policy's identity. A configured value prices that specific mint; when only its counterasset has a reference, the program's spot quote derives an estimated reference. A reference may set `usdStablecoin: true`, which requires a `priceUsd` of `1` and marks a dollar peg rather than a demo value; activity valuation then values swaps from that leg and prices the other asset from the peg times the curve, ahead of that asset's own configured value. Only devnet USDC is marked. Arithmetic uses integers and decimal strings, with derived prices rounded down to 36 decimal places. It never substitutes a reserve ratio for a concentrated curve's price.

`npm run start:prices-worker --prefix api` records provider quotes (Jupiter, with Birdeye as fallback) for every referenced mint in `MarketCreated`. It runs when events land, woken by `dusk_event_ingested`, and refreshes a mint at most every 30 s. Unlike the v1 volume enricher, a quote fetched after an event cannot price that same event; it becomes available to later events. `railway.prices.toml` defines the worker. `DUSK_PRICE_INTERVAL_MS` no longer exists.

`GET /api/dusk/v1/prices/:mint` accepts `market`, `at`, `maxAgeSeconds` (1–86400, default 3600), `limit` and `offset`. It returns program-derived prices from every swap snapshot quoting the mint within the window, newest first, with the observation's event key, payload hash, reference and spot quote as evidence (`market-observed.v1`). Missing prices return an empty list and `available: false`; an unknown price stays unknown. Saved preview captures from earlier releases remain readable only through archived quote history.

## Recorded market activity

Migration 035 binds immutable economic activity records to their exact finalized
canonical event and containing block timestamp. Apply the migration manifest,
build the API, and run:

```sh
npm run start:market-activity-worker --prefix api -- --once
```

Omit `--once` to keep it running: it drains once, then again after every event
the daemon writes, woken by the `dusk_event_ingested` notification (migration
045). `railway.market-activity.toml` defines the worker.
It reads saved events and writes projections; it does not contact RPC, hold a
signing key or submit transactions. Each transaction projects at most 500 events
under a protocol-scoped PostgreSQL lock. Late older-slot events remain eligible,
and repeated passes do not double count them.

`GET /api/dusk/v1/analytics/activity` accepts `since`, `until` and `market`.
It returns protocol-wide and
per-market observed volume, swap fees, retained fees, compounded fees and
explicitly reported interest payments under a freshly attested deployment
envelope. All amounts are decimal strings. Spot swaps and embedded leverage
swap receipts contribute volume once, valued from a USD stablecoin leg when the
swap has one and otherwise from its input. Margin-only leverage updates do not
contribute a swap. Fees use their declared input/output asset; retained and
compounded fees are components of swap fees, not additional fees. Claimed yield,
referral allocations and fee auctions do not count as newly earned fees.

Valuation prices each event from the latest swap snapshot for its market at
a strictly earlier slot and a non-future time
(`latest-observed-prior-slot.v1`). Quiet markets have no native snapshot age
cutoff. An event before its market's first swap has no snapshot; its
`MarketCreated` mints still take their own references and provider quotes, and
nothing is derived from the curve. Valuation prefers the latest provider quote
captured no later than the event, without a provider age cutoff. A quote
captured after an event cannot price that event retroactively.
Same-slot snapshots are excluded because an event does not say where in its
slot the trade fell. Arithmetic rounds down to 36 decimal places.

Each metric distinguishes `observedUsd` from `valuedUsd`. Any unpriced nonzero
amount makes `observedUsd` null; `valuedUsd` is the explicitly partial known
subtotal. Zero amounts need no price. These values use configured/derived devnet
reference prices, not verified external USD market prices.

Coverage includes indexed/projected/pending counts, selected source slots and
a hash binding the selected events, valuations and query. `projectionComplete`
only means currently indexed finalized economic events have been projected.
`historyRangeComplete`, `totalInterestAccrualAvailable` and
`feeAllocationAvailable` remain false: there is no complete historical range
proof, not every interest accrual is an emitted payment, and these receipts do
not reconstruct the full LP/protocol fee allocation. Consumers must not show
observed subtotals as complete all-time/24-hour totals or infer APR from them.

## Finalized market event history

`GET /api/dusk/v1/history/events` accepts `market`, `since`, `until`, `limit`
(1–500, default 100) and `cursor`. The optional market must be a canonical
Solana public key. `until` defaults to the request time and cannot be in the
future. Follow the returned `nextCursor` with the same market and normalized
time window; it is bound to the full protocol and deployment identity.

The route reads finalized canonical observations in descending slot/event-key
order. It preserves separate CPI events within one transaction, exact decimal
amounts, instruction paths, event ordinals and containing-block provenance.
It covers swaps, liquidity additions/removals, market collateral/debt changes,
borrow liquidations and leverage open/update/close/liquidation events. Other
program events are outside this feed's declared coverage.

Each page uses a repeatable-read transaction and an observation-ID watermark.
Later inserted observations do not shift an existing pagination chain. The
watermark is not a sealed database snapshot across concurrent commits or
finalization. Exhausting a page chain does not prove a complete historical
range: `historyRangeComplete` remains false. The cursor is a read-selection
token, not an authorization credential. Fresh queries can include late backfill.

The source event must have one matching immutable event-time record. A missing
or contradictory selected record fails the read; contradictory finalized
observations halt the active identity's history. Both sides of the database
read are bracketed by direct RPC deployment attestation, and the returned
envelope must cover the highest selected event slot. No legacy activity view
or current-price valuation supplies this route.

After building the API, run the rollback-only history integration tests with
the disposable database opt-in described below:

```sh
node --test api/dist/tests/duskEventHistory.integration.js
```

The three cases cover same-slot CPI pagination, exact large amounts, confirmed
and other-revision exclusion, late backfill, cursor scope, and missing or
contradictory timestamps. A local read-only devnet check at slot `497953403`
verified the deployed identity and rejected a malformed cursor with HTTP 400.
The selected market had no captured events, so populated event values and
pagination are established by fixtures, not this live check. No transaction
was signed or submitted. This additive endpoint needs no new migration beyond
the existing checked manifest; deployment and full historical coverage remain
separate release work.

## Verification

Rust unit tests:

```sh
cargo test -p dusk-indexer-foundation -p dusk-indexer-daemon
```

`npm run test:market-activity-integration --prefix api` requires the disposable
database opt-in below. Its rollback-only fixtures exercise finalized identity
filtering, late backfill, all economic event types, missing/contradictory event
timestamps, database immutability, partial valuations, prior-slot pricing,
deployment separation, saved policy changes and same-slot events spanning
multiple 500-row pages. The API unit suite covers exact quantities, fee asset
selection, transfer taxes, hLP interest side and rejected price boundaries.

After applying the manifest to a disposable PostgreSQL database, run `database/tests/native-account-projections.sql` with `psql -v ON_ERROR_STOP=1`. It checks idempotence, account closure, out-of-order replay, and finalized conflict rejection. The API's existing checks run through `npm run test:unit --prefix api`.

With `DATABASE_URL` pointing to a disposable database and `DUSK_ALLOW_DISPOSABLE_DB_TESTS=true`, run `npm run test:yield-history-integration --prefix api`. Fixtures and projections are rolled back. The tests cover replay, old-slot backfill, identity/commitment filtering, owner/recipient separation, transfer fees, event timestamps, missing history, failed-batch rollback, database source guards, non-finite price rejection, canonical LP ownership, and conflicting finalized account evidence. Unit tests also verify bounded retries preserve the exact finalized bank and reject unavailable timestamps.

`npm run test:prices-integration --prefix api` uses the same disposable-database opt-in. It verifies stable historical values after a reference change, late backfill, equal-timestamp/different-slot preservation, missing/stale/future observations, finalized conflicts, exact decimal arithmetic, immutable rows, source guards and replay compatibility for both market-state bases. The capture worker and native price route also require read-only devnet verification before deployment.

## Portfolio snapshots

Migration 033 adds immutable raw portfolio captures, account evidence, bounded replay, source-bound owner checkpoints and notifications. After applying the migration manifest and building the API, keep the streaming daemon running, then start the snapshot worker:

```sh
npm run start:native-portfolio-worker --prefix api -- --once
```

Omit `--once` to capture every minute, or set `DUSK_PORTFOLIO_INTERVAL_MS` (minimum 1000). `--replay-only` drains saved captures without RPC. `railway.portfolio-snapshots.toml` defines the service. It requires the same checked protocol artifacts, RPC and database configuration as other native workers. Services and webapp adapters still need deployment/wiring; this command does not publish or upgrade anything.

Discovery comes from the streamed-state views: markets, open borrow and leverage positions, and every owner with a positive srLP or hLP balance, valued through the owner's canonical Token-2022 account, which is the one yield accrues to. The catalog carries the stream's slot and time (`streamed-events.v1`). Capture requires the stream time within `DUSK_PORTFOLIO_MAX_CATALOG_AGE_SECONDS` (default 60; allowed 1–600) of the capture; the heartbeat keeps it current on a quiet market, so a stale time means the stream is down. Valuation banks start at the stream's slot, so every discovered position exists at its bank. A catalog that ages out during capture is rejected.

The simulation reader includes up to 20 related read-only accounts and returns their post-simulation bytes with the updated market and preview. It checks the serialized transaction packet limit. Finalized reads use the stream's slot and the program deployment slots as their minimum. Lagging-replica minimum-slot errors receive four bounded attempts without lowering that minimum. A program-local preview failure falls back to a fresh finalized account read while leaving valuation unavailable. Invalid response data, regressed slots or changed deployment identity fail the capture.

Raw captures commit before projection. Replay uses only the saved catalog, raw account/preview bytes and dated price policy. It does not consult current balances or prices. Every captured catalog account must appear exactly once, including null results for closed accounts. Prior owners are retained after transfers and closures so an observed empty snapshot can follow a nonempty one. Contradictory finalized account evidence remains stored and disables replay and reads. Different slots sharing one block timestamp remain separate capture IDs; late older captures are replayable and do not replace newer history.

The calculation preserves the program's single internal srLP denominator, collateral/debt asset bindings, indexed fixed and isolated debt, and hLP principal inventory minus indexed funding debt. hLP and junior inventory use each asset's `curve_reserve`, which excludes interest credited to holders and the protocol's unpaid share. Interest a frozen hLP vault holds for its creditors counts as the vault's inventory, not as holder yield. Its `hlp-principal-nav.v1` value is a current principal estimate, not an executable exit quote; underwater shares retain signed NAV evidence with zero limited-liability principal. Leverage margin and open notional are cost-basis fields and are not added again as assets. Unknown values make the total unavailable while retaining an explicitly separate known subtotal. Wallet balances and unclaimed yield are excluded from `netPositionValueUsd`.

`GET /api/dusk/v1/owners/:owner/portfolio-snapshots` accepts optional `since`, `until`, `limit` and `offset`. Each snapshot carries exact valuations, components with source slots/blockhashes/times, the full deployment identity, scan references, and coverage. The timestamp is the latest captured block time, and the complete slot range remains visible. Discovery and valuation are sampled at different banks; `discoveryAtomicWithValuation`, `completeAtValuationSlot`, `atomicAcrossMarkets` and `historyComplete` remain false. New accounts created after discovery may be absent until the next capture. An owner without recorded snapshots receives `available: false`, not an invented zero portfolio. These values never authorize transactions.

`npm run test:portfolio-integration --prefix api` uses the disposable database opt-in. Tests cover stable replay, older backfill, equal timestamps, LP authority changes, closed-account zeros, missing prices, malformed-batch rollback, immutable rows, source guards and finalized conflicts. `test:native-integration` additionally checks discovery against populated native scans and the confirmed-versus-finalized boundary. A read-only devnet capture produced three owner snapshots from 51 accounts across three markets at slots 497815394–497815425, with no replay backlog. The owner HTTP route passed envelope/provenance, invalid-address, future/reversed-time and missing-owner checks. No transactions were submitted. This establishes capture onward; historical coverage and webapp integration remain separate work.

The standalone portfolio `--once` command also captured 51 accounts for three owners at slots 497818252–497818276 after native/LP discovery was refreshed. `--replay-only` completed with no backlog. Discovery freshness is a required runtime dependency, not a reason to reuse outdated ownership silently.

## Archived chart observations across the September 18 upgrade

The chart history route accepts `archivedRevision=devnet-2026-09-13-9973dea`
only while the active pin is `devnet-2026-09-18-1fa72d3`. This is a separate,
explicit historical display scope. The outer `dusk-deployment.v2` envelope
still verifies the live deployment before/after the query. The nested archive
contains its original deployment envelope and original protocol tuple. Archived
IDL files and the checked release lock are packaged under `protocol/archive`.
Saved Borsh bytes, hashes, market bindings and quote witnesses are verified using
that release's decoder; the SQL selection excludes slots at/after its replacement.
No observations are copied, rewritten or labelled as the active release. The
ordinary history route, live prices, ingestion cursors and all write boundaries
continue to reject a different protocol identity. Unknown archive/release pairs
are rejected. Frontends may combine validated segments for chart display only.

## Controller stress inputs and portfolio continuity

Market state includes `borrowController` when a usable preview bank supplies a valuation mark. Its `dusk-borrow-controller.v1` inputs share the market source slot and quote-denominated NAD: funded junior capital, covered debt including public/leverage/hLP books, per-asset cash/debt values and the coverage signal. Junior backing is each asset's `curve_reserve` from its interest ledger: live reserve plus recognized hLP funding interest and the recorded deficit, less credited interest and the protocol's unpaid share. Market state's `baseLpInterestFeeLiability`/`quoteLpInterestFeeLiability` are the ledger's credited interest less the current operator recipient's share. A client can illustrate new borrowing with these inputs while keeping collateral and daily admission checks on the normal transaction path.

A concentrated market's state includes `concentratedCurve` (`dusk-concentrated-curve.v1`, the market source slot): where the curve sits against the price. The band edges are the `concentrated_curve_cache` sqrt prices squared back to NAD prices, with its tail and concentrated liquidity; `centerPriceNad` is the band center and `centerTargetPriceNad` the `price_ema_nad` the controller moves it toward. `nextStep` is the pending `deferred_controller_target` when it names a center move, else null. `recenterReserve` is each side's `protected_recenter_reserve`, the only funding a center move may spend. `lastRecenterSlot` and `lastRecenterAt` are the center's last funded move. The account does not record it (`last_adjustment_slot` is written by every controller decision, refused ones included), so it is read from the streamed swaps: a funded move deploys the whole reserve, so it is the oldest swap from which `retained_fee` still fits in what the reserve holds at the source slot, on both sides. The stream can drop a swap, so the sum may fall up to one percent short on a side, which dates the move to within a few swaps. A larger shortfall leaves them 0 and null. CPMM markets and markets whose curve is not built yet publish null.

`funding` is what the reserve must hold for the next step, and what it spends walking the center to its target. Whether a step is funded is the program's rule, so the API measures it with the program instead of re-deriving it: it captures one confirmed bank (the accounts a swap names, Clock, Rent) and, in the isolated native worker, runs a minimal `swap` on the exact production SBF, whose first step applies one due, funded controller target and saves it with the market. The program's previews cannot stand in, because their market account is read-only. The trader and its token accounts exist only in that worker. A run writes a candidate `protected_recenter_reserve` into the captured market and reads whether `center_price_e18` moved; `nextStepRaw` is the smallest reserve that moves it, exact to one raw unit (quote first, base when no quote amount can). The walk repeats from each moved state one slot later, funding every step at its minimum: `walkRaw` sums what each step spends, `walkSteps` counts them, and `complete` is false when the 64-step or 20 s budget ended it before the target. `funding.sourceSlot` is its own bank's slot. A search runs at most once a minute per market, in the background; a read never waits for it, and funding is attached only while the placement shows the center the search measured. It is null until a search answers, and for a market on its target; a search that fails is logged.

Every market with a borrow controller also carries `borrowRateOutlook` (`dusk-borrow-rate-outlook.v1`, basis `program-preview-without-activity.v1`): the borrow APR each side reaches 1, 3 and 7 days ahead if nothing touches the market. The program accrues a side in one interval from its last checkpoint, with the direction set by the coverage and utilization at that checkpoint, so the API runs the production SBF's `preview_market` in LiteSVM on one confirmed bank with the clock warped ahead (432,000 slots and 86,400 s a day) and reads the APR it returns. Nothing is extrapolated in TypeScript. `sourceSlot` is that bank's slot. Searches run in the background at most once a minute per market, and a read never waits for one. The outlook is published only while the market's rate inputs (its debt book, both sides, the hLP vaults and the tranches) still match that bank exactly; after any change it reads null until the next search, which then comes after 15 s. A failed horizon fails the whole outlook.

Portfolio downsampling preserves both sides of every valued/unavailable transition, as well as bucket samples. `gapBoundariesRetained` marks this contract. Clients show valid periods with explicit gaps and suppress unsupported range-return comparisons. No historical capture or valuation is rewritten.
