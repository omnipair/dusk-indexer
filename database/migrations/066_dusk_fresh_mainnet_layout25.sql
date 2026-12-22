BEGIN;
-- Layout 25 (fresh mainnet deployment, revision mainnet-2026-12-22).

-- 1. Prices are u128 at 1e18. The NAD quote projections are those prices
--    floored to 1e9; a quote-side price of a market launched far below one
--    quote per base exceeds u64 there, so the NAD columns widen to u128.
ALTER TABLE dusk_ingestion.market_quote_projections
  DROP CONSTRAINT IF EXISTS market_quote_projections_base_spot_price_nad_check,
  DROP CONSTRAINT IF EXISTS market_quote_projections_quote_spot_price_nad_check,
  ALTER COLUMN base_spot_price_nad TYPE NUMERIC(39,0),
  ALTER COLUMN quote_spot_price_nad TYPE NUMERIC(39,0),
  ADD CONSTRAINT market_quote_projections_base_spot_price_nad_check
    CHECK(base_spot_price_nad BETWEEN 0 AND 340282366920938463463374607431768211455),
  ADD CONSTRAINT market_quote_projections_quote_spot_price_nad_check
    CHECK(quote_spot_price_nad BETWEEN 0 AND 340282366920938463463374607431768211455);
ALTER TABLE dusk_ingestion.quote_series
  ALTER COLUMN base_spot_price_nad TYPE NUMERIC(39,0),
  ALTER COLUMN quote_spot_price_nad TYPE NUMERIC(39,0);

-- 2. Parked payouts. The outflow breaker parks what a leverage close or
--    decrease cannot pay now in the position (`parked_payout`); a full close
--    keeps the account until `withdraw_parked_payout` empties it. These
--    positions are no longer open, so the lifecycle view does not list them.
--    This view names every position whose last park/withdraw event leaves a
--    balance; the API reads the exact balance from the account itself.
--    `parked` on LeveragePositionClosed/Updated is the amount that event
--    parked; `remaining` on ParkedPayoutWithdrawn is what is still parked.
CREATE VIEW dusk_ingestion.streamed_parked_payouts AS
SELECT * FROM (
  SELECT DISTINCT ON (cluster,program_id,idl_hash,protocol_revision,payload->>'position')
    cluster,program_id,idl_hash,protocol_revision,payload->>'position' AS position,
    payload->>'owner' AS owner,payload->>'market' AS market,payload->>'debt_asset_mint' AS debt_asset_mint,
    event_name AS last_event,slot AS last_slot,time AS last_time,
    CASE WHEN event_name='ParkedPayoutWithdrawn' THEN (payload->>'remaining')::numeric END AS last_remaining,
    CASE WHEN event_name='ParkedPayoutWithdrawn' THEN (payload->>'closed')::boolean ELSE false END AS last_closed
  FROM dusk_ingestion.streamed_events
  WHERE (event_name IN ('LeveragePositionClosed','LeveragePositionUpdated') AND COALESCE((payload->>'parked')::numeric,0)>0)
     OR event_name='ParkedPayoutWithdrawn'
  ORDER BY cluster,program_id,idl_hash,protocol_revision,payload->>'position',slot DESC,observation_id DESC
) latest
WHERE NOT last_closed AND COALESCE(last_remaining,1)>0;
-- One owner's parked-payout discovery reads only that owner's events.
CREATE INDEX dusk_parked_payout_owner_events ON dusk_ingestion.event_observations
  (cluster,program_id,idl_hash,protocol_revision,(decoded_payload->>'owner'),slot)
  WHERE commitment IN ('confirmed','finalized')
    AND event_name IN ('LeveragePositionClosed','LeveragePositionUpdated','ParkedPayoutWithdrawn');
-- Cash flows and parked-payout discovery read the same position events, now
-- including the withdrawal of a parked payout.
CREATE INDEX dusk_position_payout_events ON dusk_ingestion.event_observations
  (cluster,program_id,idl_hash,protocol_revision,(decoded_payload->>'position'),slot)
  WHERE commitment IN ('confirmed','finalized') AND event_name IN (
    'LeveragePositionOpened','LeveragePositionUpdated','LeveragePositionClosed',
    'LeveragePositionLiquidated','DebtFreePositionClosed','FlashLiquidationSettled','EmergencyLiquidationSettled',
    'ParkedPayoutWithdrawn');

-- A price derived from a captured preview is checked against its evidence.
-- Prices are exact at 1e18 now: evidence carrying `spotPriceE18` is checked
-- at that scale; older evidence keeps the NAD check.
CREATE OR REPLACE FUNCTION dusk_ingestion.check_price_capture_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.capture_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dusk_ingestion.price_capture_observations o WHERE
    (o.cluster,o.program_id,o.idl_hash,o.protocol_revision,o.capture_id)=
      (NEW.cluster,NEW.program_id,NEW.idl_hash,NEW.protocol_revision,NEW.capture_id)
    AND o.block_time=NEW.source_time AND o.observed_at=NEW.observed_at
    AND (o.reference_config->>'effectiveFrom')::timestamptz<=NEW.source_time
    AND o.reference_config->'references' @> jsonb_build_array(NEW.source_evidence->'reference')
    AND NEW.source='dusk-preview.v1:'||o.market||':'||(NEW.source_evidence->>'referenceHash')||':'||o.slot::text
    AND ((NEW.quality='configured-reference'
          AND NEW.source_evidence->'reference'->>'mint'=NEW.mint
          AND (NEW.source_evidence->'reference'->>'priceUsd')::numeric=NEW.price_usd)
      OR (NEW.quality='derived-reference'
          AND NEW.source_evidence->'reference'->>'mint'<>NEW.mint
          AND CASE WHEN NEW.source_evidence ? 'spotPriceE18' THEN
            (NEW.source_evidence->>'spotPriceE18')::numeric BETWEEN 1 AND 340282366920938463463374607431768211455
            AND NEW.price_usd=trunc((NEW.source_evidence->'reference'->>'priceUsd')::numeric
              *(NEW.source_evidence->>'spotPriceE18')::numeric*0.000000000000000001::numeric,36)
          ELSE
            (NEW.source_evidence->>'spotPriceNad')::numeric BETWEEN 1 AND 18446744073709551615
            AND NEW.price_usd=trunc((NEW.source_evidence->'reference'->>'priceUsd')::numeric
              *(NEW.source_evidence->>'spotPriceNad')::numeric*0.000000001::numeric,36)
          END))
    AND NEW.source_evidence @> jsonb_build_object('captureId',o.capture_id::text,'market',o.market,
      'sourceSlot',o.slot::text,'blockhash',o.blockhash,'previewHash',o.preview_hash,
      'deploymentIdentitySha256',o.deployment_identity_sha256)) THEN
    RAISE EXCEPTION 'FINALIZED_INVARIANT: price projection differs from its captured source';
  END IF;
  RETURN NEW;
END $$;

COMMIT;
