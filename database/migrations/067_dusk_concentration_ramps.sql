BEGIN;
-- Concentration ramps from ConcentrationRampScheduled, which
-- execute_operator_change emits after a proposal with a Concentration update
-- executes. The market account keeps only the shape applied so far, so this
-- event is the only record of the shape a ramp started from. Completion is not
-- an event: it is concentration_ramp.active on the market account, a live
-- read. A ramp held back by a guard can finish after end_slot.
--
-- One row per canonical event. proposal is the operator proposal that
-- OperatorChangeAnnounced and OperatorChangeResolved name. Program revisions
-- before mainnet-2026-12-22 do not emit the event, so the view is empty under
-- their identities.
CREATE VIEW dusk_ingestion.streamed_concentration_ramps AS
SELECT cluster,program_id,idl_hash,protocol_revision,payload->>'market' AS market,payload->>'proposal' AS proposal,
  (payload->'start'->>'peak_amplification_nad')::numeric AS start_peak_amplification_nad,
  (payload->'start'->>'core_half_width_bps')::int AS start_core_half_width_bps,
  (payload->'start'->>'fade_width_bps')::int AS start_fade_width_bps,
  (payload->'target'->>'peak_amplification_nad')::numeric AS target_peak_amplification_nad,
  (payload->'target'->>'core_half_width_bps')::int AS target_core_half_width_bps,
  (payload->'target'->>'fade_width_bps')::int AS target_fade_width_bps,
  (payload->>'start_slot')::numeric AS start_slot,(payload->>'end_slot')::numeric AS end_slot,
  event_key,observation_id,slot,time AS scheduled_at,signature
FROM dusk_ingestion.streamed_events WHERE event_name='ConcentrationRampScheduled';
COMMIT;
