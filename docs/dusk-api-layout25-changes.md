# API changes for the fresh mainnet deployment (layout 25)

What the web app must change when the API moves to revision `mainnet-2026-12-22`
(Dusk `Duskgc8p91jVZV5h9BrUitdZmLjqSVFakoWoW4sKTjcr`, delegate
`DeLeg2Ls6rAdG8z3tgt8u8XKJh3La96zVFX2GFYaRsim`). Response shapes are kept;
fields were added, not renamed, except where marked **breaking**.

## Where

The new deployment is served by a **separate API** (the fresh fleet), at the
hostname set in `freshFleet.apiHostname` (proposed `api.v2.dusk.omnipair.fi`,
gRPC `grpc.v2.dusk.omnipair.fi`), allowing the browser origin
`https://v2.omnipair.fi`. The existing API at `api.dusk.omnipair.fi` keeps
serving the frozen deployment unchanged for the old app on beta, until it is
shut down. Paths are the same on both.

## Breaking

1. **New identity.** The deployment envelope (`/status`, every `deployment`
   object) names the new program IDs, IDL hashes and revision. A client pinned
   to the old identity must move to the new one; the API serves only it.
2. **Raw accounts are layout 25.** Every base64 account the API returns (wallet
   orders' `account`, market and position bytes in snapshots) decodes only with
   `@omnipair/dusk-sdk@4.0.0`. Market 5,248 bytes, LeveragePosition 426,
   BorrowPosition 458. Order accounts carry `triggerPriceE18` / `limitPriceE18`.
3. **Prices are 1e18 on chain.** Every existing `*Nad` price field keeps its
   meaning and is now `floor(price_e18 / 1e9)`: a price below 1e-9 quote per
   base reads `0`. Use the new exact `*E18` sibling for math and comparisons:
   - market `state`: `base|quotePriceEmaE18`, `base|quoteSpotPriceE18`, `base|quoteDirectionalPriceEmaE18`;
   - `concentratedCurve`: `centerPriceE18`, `centerTargetPriceE18`, `lastTradePriceE18`, `band.*PriceE18`,
     `nextStep.centerPriceE18`, `funding.walkEndCenterPriceE18`;
   - wallet orders: `exitMark.priceE18`, `entryMark.priceE18`; entry-order marks `priceE18`;
     entry order book `limitPriceE18`. **Compare marks with the order's `*_e18`
     price, never with a NAD value**: the delegate checks at 1e18;
   - borrow risk: `baseDebt|quoteDebt.liquidationReferencePriceE18`;
   - leverage valuations: `oraclePriceE18`;
   - price evidence: `spotPriceE18`; activity price basis `spotPricesE18`.
   Quote-history candles stay at NAD (9 decimals).
4. `config.borrowMarketHealthFloorBps` is `null`: the program removed it.
5. Borrow positions have no liquidation auction start/floor price any more and
   `LiquidationAuctionStarted` no longer exists: those streamed fields are null.
6. **History starts fresh.** The new API's database holds only the new
   deployment. Portfolio history, prices, activity, quote history and yield
   history of the frozen deployment stay on the old API only.

## New

- `GET /api/dusk/v1/owners/:owner/parked-payouts` → `dusk-parked-payouts.v1`:
  positions whose close or decrease the outflow breaker could not pay in full.
  `parkedPayoutRaw` (debt-token atoms, before transfer fee) is read from the
  account; `open=false` means the close finished and only the parked balance
  keeps the account alive. The owner withdraws with `withdraw_parked_payout`
  (pays what fits today's room). A fully closed position with a parked payout
  is **not** in the open-position lists.
- Market payload:
  - `outflowBreaker` (`dusk-outflow-breaker.v1`): `withdrawalsPaused`, `capBps`,
    `lastSlot`, and per side `cash`/`custody` meters (`levelNad`, `floorNad`,
    `floorInitSlot`), `observed`, `leverageVault`, `operatorCap`. These are the
    stored inputs; the exact room left is the program's `preview_outflow`.
  - `depth`: `observedCurveDepthNad`, `curveDepthEmaNad`,
    `admissionCurveDepthNad`, `curveDepthPerShareNad`, `bucketPriceAnchor`.
  - `state.baseParkedPayoutLiability`, `state.quoteParkedPayoutLiability`.
- `/status` → `futarchyAuthority`: `authority`, `guardians` (1–5 keys that can
  switch pause/reduce-only on), `outflowCapBps`, `globalReduceOnly`; re-read
  every 30 s.
- Leverage cash flows (PnL) count `ParkedPayoutWithdrawn.received` as paid to
  the owner. A parked balance not yet withdrawn is not in `withdrawnRaw`; add
  the position's `parked_payout` to its equity when showing PnL.
- Leverage valuations add `parkedPayoutRaw`: what a close leaves parked
  (including any parked earlier). The owner's close value is
  `netOutputRaw + parkedPayoutRaw`. A close the breaker parks no longer fails.
- Portfolio snapshots value a position's parked payout as an asset in the debt
  token, and keep a fully closed position while it still holds one.

## Not covered yet

- The open-position views ignore `RepaidLeveragePartlyWithdrawn` (a partial
  withdrawal of repaid leverage collateral); the account read stays exact, and
  the position's cash flows read as unavailable.
- `/history/events` does not list `ParkedPayoutWithdrawn`, `OutflowCapUpdated`
  or `RepaidLeveragePartlyWithdrawn`.
- The unpriced remainder a write-off leaves (refilled from swap fees) is not
  exposed; it needs the program's own curve math.
