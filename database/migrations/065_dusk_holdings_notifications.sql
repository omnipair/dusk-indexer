BEGIN;
-- The socket subscribes before reading the inventory. A lost LISTEN connection
-- invalidates all subscriptions; reconnect always starts with another full read.
CREATE FUNCTION dusk_ingestion.notify_holdings_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prior_id bigint; next_id bigint; e record;
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.commitment IN ('confirmed','finalized') THEN prior_id=OLD.observation_id; END IF;
  IF TG_OP <> 'DELETE' AND NEW.commitment IN ('confirmed','finalized') THEN next_id=NEW.observation_id; END IF;
  IF prior_id IS NOT DISTINCT FROM next_id THEN RETURN NULL; END IF;
  FOR e IN
    SELECT DISTINCT o.cluster,o.program_id,o.idl_hash,o.protocol_revision,o.slot,w.owner
    FROM dusk_ingestion.event_observations o
    CROSS JOIN LATERAL (VALUES
      (coalesce(o.decoded_payload#>>'{position_state,owner}',o.decoded_payload->>'owner',o.decoded_payload->>'borrower')),
      (o.decoded_payload->>'source_owner'),(o.decoded_payload->>'destination_owner')
    ) w(owner)
    WHERE o.observation_id IN (prior_id,next_id) AND w.owner IS NOT NULL AND
      (o.event_name IN ('LiquidityAdded','LiquidityRemoved','LpTransferred','HlpOpened','HlpClosed',
        'HlpRetiredReceiptBurned','TrancheConverted','RetiredJuniorBurned','YieldClaimed',
        'MarketCollateralDeposited','MarketCollateralWithdrawn','MarketDebtUpdated','BorrowPositionLiquidated',
        'LiquidationAuctionStarted','LiquidationAuctionCancelled')
      OR (o.event_name IN ('DebtFreePositionClosed','FlashLiquidationSettled','EmergencyLiquidationSettled')
        AND o.decoded_payload->>'leverage'='false'))
  LOOP
    PERFORM pg_notify('dusk_holdings_owner',json_build_object('cluster',e.cluster,'programId',e.program_id,
      'idlHash',e.idl_hash,'protocolRevision',e.protocol_revision,'slot',e.slot,'owner',e.owner)::text);
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER holdings_event_change AFTER INSERT OR UPDATE OR DELETE ON dusk_ingestion.canonical_events
  FOR EACH ROW EXECUTE FUNCTION dusk_ingestion.notify_holdings_event();

CREATE FUNCTION dusk_ingestion.notify_holdings_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('dusk_holdings_owner',json_build_object('cluster',NEW.cluster,'programId',NEW.program_id,
    'idlHash',NEW.idl_hash,'protocolRevision',NEW.protocol_revision,'slot',NEW.slot,'owner',NEW.owner_address)::text);
  RETURN NULL;
END $$;
CREATE TRIGGER holdings_order_change AFTER INSERT ON dusk_ingestion.order_instruction_observations
  FOR EACH ROW WHEN (NEW.instruction_name IN ('create_hlp_order','execute_hlp_order','cancel_hlp_order','settle_hlp_order_yield'))
  EXECUTE FUNCTION dusk_ingestion.notify_holdings_order();
COMMIT;
