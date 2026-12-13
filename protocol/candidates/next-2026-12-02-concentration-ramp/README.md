# Concentration-ramp candidate (market layout 22)

The two generated IDLs are the SDK's `idl_v2.json` and `idl_delegate.json` from
Dusk branch `feat/concentration-ramp-event` at commit
`79a1f43b794ab01cab1c1c839afd502286f8a76d` (draft, unmerged). The branch
starts at the active pin's source, `aa196e3423fd5f46b00630a4f161d91f95ef7b3d`.

Interface changes against the active `mainnet-2026-11-19` (layout 19) IDLs:

- Event `ConcentrationRampScheduled`, discriminator
  `[103,172,251,204,20,155,96,29]`: `market`, `proposal`, `start` and `target`
  (`ConcentratedCurveParameters`: `peak_amplification_nad: u64`,
  `core_half_width_bps: u16`, `fade_width_bps: u16`), `start_slot` and
  `end_slot`. `execute_operator_change` emits it through self-CPI after a
  proposal carrying a `Concentration` update executes. `proposal` is the
  operator proposal account that `OperatorChangeAnnounced` and
  `OperatorChangeResolved` name.
- Market layout 22: `AmmState.price_ema_fraction_e18` and the four
  `Risk.*_price_ema_fraction_e18` fields (`i32`), and
  `HlpVault.forfeited_hlp_supply` (`u64`). The `HlpClosed` event adds
  `forfeited_principal` (`u64`). The delegate IDL changes only in the Market
  types it references; its instructions and events are unchanged.
- No instruction, account or error is added or removed.

Since the DUSK-002 fix, `amm.concentration_ramp.start` and `start_slot` hold the
shape applied so far and its schedule position, so account state no longer
keeps the shape a ramp started from. The event keeps it. A ramp held back by a
guard catches up in bounded steps and can finish after `end_slot`; completion is
not an event, it is `concentration_ramp.active == false` on the market account.

The candidate is undeployed and does not replace the active lock, its IDLs,
compatible deployment, quote runtime or price references. Activation is a new
revision with fresh cursors: promote the lock, compatible deployment, IDLs,
quote-runtime artifact and manifest, and price-reference identity together, and
bump the API to an SDK release whose bundled IDLs match these hashes.

Staged here: decoder fixtures for the event, the `streamed_concentration_ramps`
view (migration 066) and `GET /api/dusk/v1/markets/:market/concentration-ramps`.
The view and route select the event by name under the active identity, so they
return no rows until a revision carrying this IDL is active. Layout-22 wiring of
API accounting (price EMA fractions, hLP forfeiture) is a separate coordinated
cutover; merging this preparation does not activate the candidate or change live
reads.
