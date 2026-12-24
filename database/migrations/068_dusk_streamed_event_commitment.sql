BEGIN;
-- Activity looks up the preceding swap for each event in the window. PostgreSQL
-- needs the commitment predicate on the observations themselves to use the
-- partial index dusk_streamed_state_events in (slot, observation_id) order.
-- The canonical commitment and equality check already imply this predicate.
CREATE OR REPLACE VIEW dusk_ingestion.streamed_events AS
SELECT o.cluster,o.program_id,o.idl_hash,o.protocol_revision,o.event_key,o.observation_id,o.slot,
  o.transaction_signature AS signature,o.event_name,dusk_ingestion.senior_lp_payload(o.decoded_payload) AS payload,o.payload_hash,s.time
FROM dusk_ingestion.canonical_events c
JOIN dusk_ingestion.event_observations o USING(cluster,program_id,idl_hash,protocol_revision,event_key,observation_id)
JOIN dusk_ingestion.event_stream s USING(cluster,program_id,idl_hash,protocol_revision,event_key)
WHERE c.commitment IN ('confirmed','finalized') AND o.commitment=c.commitment
  AND o.commitment IN ('confirmed','finalized');
COMMIT;
