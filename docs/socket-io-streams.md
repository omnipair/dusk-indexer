# Dusk Socket.IO streams

The Express API now serves native Dusk streams on `/socket.io` on its existing
HTTP port. The matching webapp uses one WebSocket transport connection per API
base URL for market prices/oracle EMA, candles, recent trades, virtual depth and
order overlays, wallet positions/PnL/orders, statistics, and read-change hints.
The existing capture, PostgreSQL coalescing, deployment identity, source slot,
revision, and expiry semantics are unchanged.

## Running and rollout

1. Configure `api/.env` using `api/.env.example`, including `DATABASE_URL` and the
   existing Dusk deployment/RPC settings required by the snapshot producers.
2. In `api`, run `npm ci`, `npm run build`, then `npm start` (or `npm run dev`).
3. Set `CORS_ORIGIN` to the webapp origin if restricting access. As with the REST
   API, an unset value allows all origins. Socket.IO also checks the browser's
   Origin during the WebSocket handshake, since CORS alone does not protect it.
4. Deploy this API before the webapp. The existing Dockerfile already uses the
   API package lock and includes the new dependency. Proxy `/socket.io/` to the
   same API process, allow WebSocket upgrades, and keep proxy idle timeouts above
   Socket.IO's default heartbeat window (60 seconds or more).
5. Point `NEXT_PUBLIC_DUSK_API_URL` at this API and rebuild/restart the webapp.
   There is no separate socket service or native gRPC environment variable.

The webapp does not fall back to SSE or native gRPC. The previous SSE endpoints
and gRPC service remain available for older clients during rollout. Chain
subscription/ingestion, REST bootstrap and history, wallet balance RPC/WebSocket
subscriptions, and transaction simulation/submission are unchanged.

Connections are WebSocket-only, so HTTP long-polling affinity is unnecessary.
Each API replica uses the existing local subscription hubs and PostgreSQL shared
snapshots; it reads its own updates rather than relying on process-local room
broadcasts reaching other replicas. No Redis Socket.IO adapter is required for
this design. A future room-broadcast design would need shared fanout.

## Wire contract

Client emits `dusk:subscribe` with a unique `id` (1–64 alphanumeric/hyphen
characters), a `channel`, and the corresponding `selection`:

| Channel | Selection | Frame event |
| --- | --- | --- |
| `changes` | omitted | `dusk-change` |
| `payload` | `{kind: "markets"}` | `dusk-payload` |
| `payload` | `{kind: "wallet", owner}` | `dusk-payload` |
| `payload` | `{kind: "wallet-assets", owner}` | `dusk-payload` |
| `leverage-owner` | `{owner}` | `dusk-leverage-owner` |
| `holdings-owner` | `{owner}` | `dusk-holdings-owner` |
| `payload` | `{kind: "statistics", range: "24h" \| "all"}` | `dusk-payload` |
| `payload` | `{kind: "trades", market}` | `dusk-payload` |
| `payload` | `{kind: "candles", market, side: "base" \| "quote", resolutionSeconds}` | `dusk-payload` |
| `virtual-book` | `{market, groupingBps, levels?}` | `dusk-virtual-book` |

Subscription acknowledgement is `{ok: true}` or `{ok: false, code}`. Numeric
resolutions, grouping sizes and book depths use the same allowlists as the
existing endpoints; a book selection without `levels` reads twelve a side.
Each `dusk:frame` packet is `{id, event, data}`, where `data` is the original JSON
envelope string with `streamId` and `sequence`. The client acknowledges receipt
immediately, then applies its existing deployment/freshness/continuity validation.
An acknowledgement proves delivery only, not validation or transaction execution.

`dusk:unsubscribe` takes the id string. `dusk:error` carries `{id, code}` and ends
that subscription. `code` is `stream-capacity` when the subscription's pool is
full (clients fall back to polling the matching snapshot endpoint and retry the
stream) and `stream-unavailable` for every other failure. A refused connection
fails its handshake with the message `Stream capacity reached`. Disconnect releases all producers owned by that connection.
Errors contain fixed codes, never raw database/RPC errors or credentials.

Reconnect is owned by the webapp's existing exponential backoff controllers
(1–30 seconds), not by a second automatic replay mechanism. Each new subscription
starts at sequence 1 with a fresh stream UUID and a current full snapshot (or
`resync` for changes). An unexpired shared snapshot may be reused. There is no
replay log or exactly-once guarantee; the frontend still rejects stale, skipped,
wrong-selection, and incompatible-deployment frames.

## Bounds and checks

- 128 sockets, 512 socket subscriptions total, 16 subscriptions per socket.
- Partner origins (`DUSK_PARTNER_ORIGINS`, e.g. `https://partner.example=16`)
  are admitted like `CORS_ORIGIN` entries but hold at most their own number of
  live sockets (default 16), and all partners together at most 32, so the
  webapp always keeps 96 or more. A refused partner handshake gets the same
  `Stream capacity reached` error. The budget keys on the browser-set Origin
  header; a partner's own backend can send any Origin and is trusted by
  agreement to run one relay subscriber, not one socket per user.
- A distinct selection runs one shared producer. Joining a topic that is already live adds no producer
  and is always allowed. A partner subscription may start a new topic only
  while fewer than 4 topics in that hub are watched by partners alone;
  otherwise it is refused with `subscription-capacity`. Partners thus start
  at most 4 topics per hub however many the webapp runs, and the webapp keeps
  the remaining capacity. A topic stops counting once a webapp subscriber also watches
  it; one the webapp leaves while partners still watch it counts again.
- The legacy SSE streams (`/payloads`, `/virtual-book/:market/stream`,
  `/changes`) share the same hubs without this budget, so they answer partner
  origins with HTTP 403; partners use Socket.IO.
- Topic pools per API process: wallet payloads `DUSK_WALLET_STREAM_CAPACITY`
  (default 32), shared payloads `DUSK_SHARED_STREAM_CAPACITY` (default 32),
  wallet-assets payloads 128, and virtual books 16. The leverage-owner and
  holdings-owner channels send wallet change notices outside the payload pools.
  Wallets can subscribe to the same markets payload for valuations. Joining a running topic always succeeds; identical selections
  share a producer, including with compatibility SSE clients.
- Every refusal (sockets, subscriptions, topic pools, SSE streams, change feeds)
  logs `Dusk stream capacity reached {pool, capacity, active, refused}` at most
  once a minute per pool. The `StreamCapacityReached` CloudWatch alarm fires on
  any such line in five minutes.
- 60 subscribe/unsubscribe commands per socket per 10 seconds.
- 16 KiB incoming packets; 2 MiB maximum outgoing frame.
- One frame awaiting acknowledgement per subscription, plus at most 32 queued
  frames / 4 MiB. Five seconds without acknowledgement closes the subscription.
- Initial snapshot deadline: 25 seconds; change observations retain their
  20-second deadline. Financial freshness is governed by original expiry fields,
  not socket heartbeats.

Run `npm run test:unit` in `api`. The Socket.IO integration tests use actual local
WebSocket connections and injected snapshot producers; they need no database.
They cover all channels, selection validation/capacity, shared producers,
unsubscribe/reconnect, slow readers, origin checks, and deployment changes.
Database-backed production capture still needs a configured indexer deployment.
