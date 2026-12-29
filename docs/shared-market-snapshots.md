# Shared market display snapshots

## Background market inventory

Each Dusk API process waits for the first market read before starting its
inventory producer. The database listener must be connected for background
refresh and reuse. No additional worker, migration or webapp change is required.

| Time since the last market read | Background refresh |
| --- | --- |
| Less than 30 seconds | Every 2 seconds |
| 30 seconds to under 2 minutes | Every 10 seconds |
| 2 minutes or more, or no reads since startup | Stopped |

The producer measures intervals between capture starts and waits at least
250 ms after a slow capture. Reads of the inventory or a single market count
even on cache hits. This includes market stream captures, full configuration
reads and the preview check in `/status`. Regular polling of `/status` keeps
the producer active. Process probes on `/healthz`, envelope-only configuration
requests and database notifications do not count as demand.

A returning reader starts or joins a live read immediately on a cache miss.
If the projection is still fresh during the slower interval, it can be served
while a refresh starts. The active cadence resumes in either case.

The market list, configuration, status preview check and market stream share
the assembled projection in memory. An individual market read can use its
entry or fall back to the targeted RPC read. A cold list read and the producer
join the same capture. A warm reader can use the previous projection while the
next one runs. Each projection is keyed by deployment identity and checked
again before publication. The five-second reuse window starts when capture
begins. Slow captures can finish for waiting callers without extending that
window. Market stream revisions, observation times and source slots stay
attached to the capture, including the original 15-second payload expiry.

The existing database notifications evict the projection and detach pending
work. Loss of the listener suspends background work and reuse until resync.
A failed refresh evicts its previous result. The status route still checks
ingestion, deployment, authority and preview failures. Watch the API metrics
log for `markets.capture` work and `markets.surface` cache outcomes.

### Adaptive refresh benchmark

Compare the fixed two-second scheduler at `c51aaa9` with the adaptive version.
Copy `api/scripts/benchmark-adaptive-refresh.cjs` into the older checkout and
run the following from `api/` on each revision.

```sh
npm run build
node scripts/benchmark-adaptive-refresh.cjs
```

The script runs the Express routes and Solana client on loopback. It counts
JSON-RPC requests received by a local server using a single layout-25 market
fixture and a 100 ms delay per response. The fixture returns a market preview
and program rejections for the four capacity simulations. Database reads,
provider prices and independent outlook and funding jobs are stubbed. The
result covers the inventory and status paths. Production provider credits and
browser network time are outside this measurement.

The script primes one market read, waits three minutes with no requests and
times the next read. It then alternates 40 market and 40 status requests over
20 seconds, first without changes and then with four database invalidations.
Use `--smoke` for just the initial read.

| Idle time after the first response | Fixed RPC calls | Adaptive RPC calls |
| --- | ---: | ---: |
| 0–30 s | 120 | 120 |
| 30–120 s | 360 | 64 |
| 120–180 s | 240 | 0 |
| Total | 720 | 184 |

The adaptive scheduler avoided 536 calls (74.4%) in three minutes. Each
capture used one program scan, one account read, five simulations and one
block read. The first process read also checked genesis, making nine calls
on each build (850.9 ms fixed, 842.0 ms adaptive). The first request after
the idle period took 8.3 ms with a warm projection on the fixed scheduler
and 709.8 ms for one new eight-call capture on the adaptive scheduler.

| 20 s workload | Scheduler | RPC calls | Markets median / p95 | Status median / p95 |
| --- | --- | ---: | ---: | ---: |
| Steady | Fixed | 81 | 2.4 / 4.2 ms | 3.3 / 4.8 ms |
| Steady | Adaptive | 81 | 2.6 / 5.6 ms | 4.2 / 9.4 ms |
| Four invalidations | Fixed | 113 | 3.1 / 683.9 ms | 3.7 / 434.2 ms |
| Four invalidations | Adaptive | 105 | 2.5 / 503.9 ms | 4.3 / 253.1 ms |

The steady runs each included ten captures and one authority check. Both
invalidation runs performed 14 program scans. The adaptive run issued 62
simulations versus 70 for fixed. Concurrent captures can share capacity
simulations at the same slot, so this difference depends on timing. Budget
for the same active cadence on both builds.

As a separate check, `node scripts/benchmark-market-snapshots.cjs --live`
used public v2 market data on both builds. Both started ten captures in
20 seconds. Median local response times were 3.7 ms fixed and 3.8 ms adaptive
for markets, and 3.0 ms fixed and 3.4 ms adaptive for status.

### Original background refresh benchmark, 2026-12-29

Run `npm run build` in `api/`, then use the same script against both builds.
For the baseline, copy the script from `c51aaa9` into `api/scripts/` on
commit `2e5e361`. The after results below are for `c51aaa9`.

```sh
node scripts/benchmark-market-snapshots.cjs --live
node scripts/benchmark-market-snapshots.cjs --live --changes
```

The benchmark uses the actual Express routes on loopback. Each capture reads
one public v2 `/markets/state` response in place of local RPC discovery and
projection. Database, genesis and authority checks use local fixtures. This
includes a network trip to v2 on a miss and excludes browser-to-API latency
and production database time. Each run starts with one cold market request,
then alternates 40 market and 40 status requests over 20 seconds. The second
scenario injects four valid cache invalidations at five-second intervals.

| Scenario | Route | Median before | Median after | p95 before | p95 after |
| --- | --- | ---: | ---: | ---: | ---: |
| Warm | `/markets/state` | 522.7 ms | 3.4 ms | 1,124.8 ms | 4.6 ms |
| Warm | `/status` | 515.3 ms | 3.0 ms | 1,041.1 ms | 4.4 ms |
| With changes | `/markets/state` | 537.2 ms | 3.8 ms | 1,107.9 ms | 891.0 ms |
| With changes | `/status` | 510.3 ms | 3.9 ms | 1,058.2 ms | 639.6 ms |

Capture starts during the measured runs fell from 19 to 10 and from 21 to 12
respectively. Readers observed 11 and 9 distinct market slots after the change.
Cold requests still took 1.5–1.6 seconds on the new build. The first callers
after invalidation may also wait for a full capture. Measure end-to-end timing,
refresh failures and RPC load again after rollout.

## Virtual order book

The virtual order book is computed once per deployment, market and grouping,
then delivered to every subscriber by the API. It uses the same reviewed Dusk
SDK 2.10.0 as dusk-webapp, including the program's size-dependent swap surcharge
and Token-2022 output transfer fees. The SDK IDL digest must match the vendored
protocol lock before computation. Native computation now lives in
`@omnipair/dusk-sdk` ([source PR #37](https://github.com/omnipair/dusk/pull/37)).
Backend production and webapp diagnostics use the same vendored artifact.
Adapters retain deployment checks; the SDK owns simulation, batching, account
validation, concentration and fee projection. Client instances are named `dusk`.

## Scheduling and fan-out

`GET /api/dusk/v1/virtual-book/:market/stream?groupingBps=10&levels=12` serves
named `dusk-virtual-book` SSE frames. Supported groupings are 5, 10, 25, 50 and
100 bps. `levels` is the price levels a side, 12 (the default), 24 or 36; every
level is one native swap preview, so a deeper book costs two or three times the
previews, and each depth is its own topic.
Each connection receives a new stream UUID and consecutive sequence numbers.
The first published frame is a complete snapshot; reconnects need no delta log.
Frames contain the strict `dusk-deployment.v2` envelope plus a
`dusk-virtual-book.v1` payload with revision, capture time, expiry, actual source
slot range, token bindings, and fee-inclusive book levels.

One in-process topic serves every client with the same selection. PostgreSQL
transaction-scoped advisory locks and `dusk_ingestion.live_snapshots` coordinate
API replicas. Competing replicas return the current snapshot while a producer
is busy. They never run another simulation for that selection. PostgreSQL time
decides when the next capture is due. Failure also records a shared cooldown.
A crashed connection automatically releases its transaction lock.

`DUSK_VIRTUAL_BOOK_INTERVAL_MS` defaults to 2000 and accepts 1000–5000. This is the
minimum delay after a completed capture, not a claim to sample every Solana
block. Topics check shared storage at most once per second after each completed
read, with no overlapping reads. This interval also updates values affected by
elapsed time when market accounts are quiet. Sampling stops when the last local
subscriber disconnects; another replica with subscribers may continue.

Each complete book uses a market preview plus at most six four-quote native
simulation batches. Bank state/epoch/start-price consistency, mint ownership,
output transfer fees, deployment checks and the maximum eight-slot batch span
are preserved. A snapshot expires 20 seconds after the bank request started;
cache hits, delivery envelopes and SSE heartbeats never extend its lifetime.
Clients still independently verify deployment identity through RPC. These
snapshots are display-only and cannot enable or construct a transaction.

Capacity is bounded to 16 active selections and 128 streams per API process.
Slow streams close instead of buffering. Captures time out; retries reconnect
with a full snapshot. API shutdown closes its snapshot streams. Rows are
replaceable ephemeral state, never canonical history or ingestion coverage;
operators may prune rows older than one day using the indexed `updated_at`.

## Rollout

1. Apply `database/migrations/043_dusk_live_snapshots.sql` to the API database.
   It is also included in the daemon's migration manifest and Docker context.
2. Deploy the backend image containing the vendored SDK and new SSE route.
   Check reverse-proxy streaming/CORS and the database connection budget.
3. Deploy the matching webapp change. There is deliberately no fallback that
   resumes browser VOB simulations when the backend route is unavailable.

The existing gRPC/SSE change-notification stream remains unchanged for other
read families. The VOB subscribes directly to the native API SSE endpoint even
when gRPC is configured. No new background worker deployment is required.

## Extending the pattern

`sharedDuskSnapshot` is reusable storage/coordination; each domain must supply a
validated capture and bounded cadence. Do not put arbitrary client trade sizes
into unbounded shared-cache keys.

| Domain | Current source | Next use of this pattern |
| --- | --- | --- |
| VOB, concentration and size-dependent fees | Shared native preview batches | Implemented here |
| Spot/EMA prices, APR, utilization, debt health | Background inventory per API process | Monitor reuse and RPC cost per replica |
| Pool TVL and aggregate displays | Market projection plus indexed/public price inputs | Share by deployment/market; preserve independent source timestamps |
| Candle and transaction history | Durable indexer projections | Stream committed revisions; keep pagination and coverage checks |
| Balances/position valuation | Owner-scoped RPC/previews | Share only within the same owner/position identity and freshness policy |
| Exact quotes and writes | Native request-specific previews and full write attestation | Keep fresh for the requested amounts/accounts, whether initiated on FE or BE |

## Validation on 2026-09-20

- TypeScript build and 168 backend unit tests pass.
- Disposable PostgreSQL integration: 30 competing connections perform exactly
  one computation; subsequent reads reuse the immutable snapshot; expiry allows
  one new computation. Failure cooldown passes separately.
- Ten real SSE clients on each of two devnet markets received one revision from
  exactly one capture. Regular market `45qXC…PBhL`, slot 501209883; Token-2022
  transfer-fee market `HuQok…mjSjL`, slot 501211503. Both bid and ask outputs
  matched separate native SDK previews within two raw units.
- Saved native-batch tests reject stale slots, mismatched amounts, programs,
  accounts and truncated logs. Stream tests cover 100 subscribers, coalescing,
  disconnect, upgrade, backpressure, and no overlapping captures.
- Probes submit no signed transactions. Live concentrated/nonzero-surcharge
  markets, hosted proxy/load testing and rollout remain unexecuted gates.


## SDK extraction validation

SDK 2.10.0 is built from `db3d0ce` and has SHA-256
`0fdf15e490eab77e3532915430a522f0ce9cd6e91ed35737268d3bba81985253`. No program, IDL, migration, stream-schema or deployment
identity changes accompany this package bump. SDK tests cover 28 preview/VOB
cases; the protocol repository's full required checks and 74-test LiteSVM suite
pass. Backend TypeScript and 168 unit tests pass with the vendored package.
The frontend's read-only diagnostics matched independent native previews in
both directions on four devnet markets, including output transfer fees.

Final-archive validation also passed a clean `npm ci`, both PostgreSQL snapshot
coordination integration tests (including 30 competing connections), and a
10-client SSE probe on the transfer-fee market: one capture, one revision,
source slot 501236955, both sides within two raw units of independent previews.
One earlier cold-stream probe closed before a frame; a direct capture and the
subsequent stream probe passed without code changes. Its cause was not isolated.
