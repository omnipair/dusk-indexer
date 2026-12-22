# API changes for the fresh mainnet deployment (layout 25)

What the web app must change when the API moves to revision `mainnet-2026-12-22`
(Dusk `Duskgc8p91jVZV5h9BrUitdZmLjqSVFakoWoW4sKTjcr`, delegate
`DeLeg2Ls6rAdG8z3tgt8u8XKJh3La96zVFX2GFYaRsim`). Response shapes are kept;
fields were added, not renamed, except where marked **breaking**.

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
6. **History starts fresh.** The new database holds only the new deployment.
   Portfolio history, prices, activity, quote history and yield history from
   the frozen deployment are not served; its positions are served by the
   frozen-deployment endpoints below.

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
- **Frozen deployment (read-only)**:
  - `GET /api/dusk/v1/frozen-deployment` → `dusk-frozen-deployment.v1`: identity
    (old IDs, `sdk: @omnipair/dusk-sdk@3.0.1`), snapshot header, and the frozen
    markets, each with `snapshot` and `live` state (`live.closed`).
  - `GET /api/dusk/v1/frozen-deployment/owners/:owner` → every frozen account of
    the wallet (positions, orders, delegations, yield and exit accounts), each
    with decoded `snapshot` and `live` state. `live.closed=true` once exited.
    Each account names the `layout` it decoded with (19, or 17 for an account
    still in the older layout); an account whose size fits neither is named
    but not decoded. Later captures add accounts created since
    (`snapshot.captures`, `snapshot.throughSlot`).
  - 503 until the one-time snapshot is captured (runbook step 5.6). Build exits
    with SDK 3.0.1 against the old program IDs; LP holders read their LP token
    balances for the frozen markets' mints.

## Not covered yet

- The open-position views ignore `RepaidLeveragePartlyWithdrawn` (a partial
  withdrawal of repaid leverage collateral); the account read stays exact.
- `OperatorRevenueAccount` has the same size under layouts 17 and 19, so a
  frozen one still in layout 17 would decode with layout 19's fields.

- `/history/events` does not list `ParkedPayoutWithdrawn`, `OutflowCapUpdated`
  or `RepaidLeveragePartlyWithdrawn`.
- The unpriced remainder a write-off leaves (refilled from swap fees) is not
  exposed; it needs the program's own curve math.
