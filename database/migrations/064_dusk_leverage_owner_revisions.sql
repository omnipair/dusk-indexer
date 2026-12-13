BEGIN;
-- Owner revisions advance in the same transaction as canonical state. Each
-- program has its own counter so a delegate deployment cannot alias Dusk.
CREATE TABLE dusk_ingestion.leverage_owner_revisions (
  cluster text NOT NULL, program_id text NOT NULL, idl_hash text NOT NULL,
  protocol_revision text NOT NULL, owner_address text NOT NULL,
  revision bigint NOT NULL, source_slot bigint NOT NULL,
  PRIMARY KEY (cluster, program_id, idl_hash, protocol_revision, owner_address),
  FOREIGN KEY (cluster, program_id, idl_hash, protocol_revision)
    REFERENCES dusk_ingestion.protocol_identities(cluster, program_id, idl_hash, protocol_revision)
);
CREATE FUNCTION dusk_ingestion.bump_leverage_owner(
  c text, p text, i text, r text, owner_key text, at_slot bigint
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF owner_key IS NULL THEN RETURN; END IF;
  INSERT INTO dusk_ingestion.leverage_owner_revisions AS v
    VALUES(c,p,i,r,owner_key,1,at_slot)
    ON CONFLICT (cluster,program_id,idl_hash,protocol_revision,owner_address)
    DO UPDATE SET revision=v.revision+1,source_slot=greatest(v.source_slot,EXCLUDED.source_slot);
  PERFORM pg_notify('dusk_leverage_owner', json_build_object(
    'cluster',c,'programId',p,'idlHash',i,'protocolRevision',r,'owner',owner_key,'slot',at_slot)::text);
END $$;

CREATE FUNCTION dusk_ingestion.leverage_event_owner_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prior_id bigint; next_id bigint; e record;
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.commitment IN ('confirmed','finalized') THEN prior_id=OLD.observation_id; END IF;
  IF TG_OP <> 'DELETE' AND NEW.commitment IN ('confirmed','finalized') THEN next_id=NEW.observation_id; END IF;
  IF prior_id IS NOT DISTINCT FROM next_id THEN RETURN NULL; END IF;
  FOR e IN SELECT cluster,program_id,idl_hash,protocol_revision,
      coalesce(decoded_payload#>>'{position_state,owner}',decoded_payload->>'owner') AS owner, slot
    FROM dusk_ingestion.event_observations WHERE observation_id IN (prior_id,next_id)
    AND (event_name IN ('LeveragePositionOpened','LeveragePositionUpdated','LeveragePositionClosed',
      'LeveragePositionLiquidated','LeverageDelegationUpdated') OR
      (event_name IN ('FlashLiquidationSettled','EmergencyLiquidationSettled','DebtFreePositionClosed')
       AND decoded_payload->>'leverage'='true'))
    ORDER BY owner
  LOOP
    PERFORM dusk_ingestion.bump_leverage_owner(e.cluster,e.program_id,e.idl_hash,e.protocol_revision,e.owner,e.slot);
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER leverage_event_owner_change AFTER INSERT OR UPDATE OR DELETE ON dusk_ingestion.canonical_events
  FOR EACH ROW EXECUTE FUNCTION dusk_ingestion.leverage_event_owner_change();
CREATE FUNCTION dusk_ingestion.leverage_order_owner_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM dusk_ingestion.bump_leverage_owner(NEW.cluster,NEW.program_id,NEW.idl_hash,NEW.protocol_revision,NEW.owner_address,NEW.slot);
  RETURN NULL;
END $$;
CREATE TRIGGER leverage_order_owner_change AFTER INSERT ON dusk_ingestion.order_instruction_observations
  FOR EACH ROW WHEN (NEW.instruction_name IN ('create_leverage_order','update_leverage_order','cancel_leverage_order',
    'after_close_order','create_leverage_entry_order','execute_leverage_entry_order','cancel_leverage_entry_order'))
  EXECUTE FUNCTION dusk_ingestion.leverage_order_owner_change();
COMMIT;
