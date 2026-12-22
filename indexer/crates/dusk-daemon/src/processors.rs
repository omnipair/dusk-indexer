//! Streamed transactions to persisted events and orders.
//!
//! Each transaction is decoded whole with the pinned IDL — event-CPI inner
//! instructions and `Program data:` logs — so the processor re-encodes
//! Carbon's transaction into the RPC shape that decoder reads.

use {
    crate::{
        extract::{self, ObservationSource},
        identity::PinnedDeployments,
        orders, persist,
    },
    anyhow::{anyhow, Context as _, Result},
    async_trait::async_trait,
    carbon_core::{
        collection::InstructionDecoderCollection,
        error::CarbonResult,
        instruction::DecodedInstruction,
        metrics::MetricsCollection,
        processor::Processor,
        transaction::{TransactionMetadata, TransactionProcessorInputType},
    },
    chrono::{DateTime, TimeZone, Utc},
    dusk_indexer_foundation::{decoder::PinnedIdlDecoder, Commitment},
    solana_transaction::versioned::VersionedTransaction,
    solana_transaction_status::{
        EncodedConfirmedTransactionWithStatusMeta, UiTransactionEncoding,
        VersionedTransactionWithStatusMeta,
    },
    sqlx::PgPool,
    std::{sync::Arc, time::Duration},
    tokio::sync::Mutex,
};

/// Streamed updates carry no containing block. Event keys never include the
/// blockhash, so one fixed marker keeps redelivered events deduplicated.
pub const STREAM_BLOCKHASH: &str = "unavailable:helius-atlas-ws";

/// Carbon's transaction pipe needs an instruction collection. Decoding here
/// works on whole transactions, so the collection parses nothing.
#[derive(Clone, Debug, PartialEq, Eq, Hash, serde::Serialize)]
pub enum DuskInstructions {}

impl InstructionDecoderCollection for DuskInstructions {
    type InstructionType = ();

    fn parse_instruction(
        _instruction: &solana_instruction::Instruction,
    ) -> Option<DecodedInstruction<Self>> {
        None
    }

    fn get_type(&self) -> Self::InstructionType {
        match *self {}
    }
}

pub struct DuskTransactionProcessor {
    pool: PgPool,
    decoder: Arc<PinnedIdlDecoder>,
    cluster: String,
    first_slot: u64,
    /// Held across each transaction's writes and by the heartbeat, so the
    /// cursor's time never passes an arrival time whose rows are unwritten.
    cursor: Arc<Mutex<()>>,
    guard: DeploymentGuard,
}

/// Recognizes program changes in the stream so operators can see when the
/// vendored IDL may need review without stopping unrelated event ingestion.
#[derive(Clone)]
pub struct DeploymentGuard {
    pub pinned: Arc<PinnedDeployments>,
}

impl DuskTransactionProcessor {
    pub fn new(
        pool: PgPool,
        decoder: Arc<PinnedIdlDecoder>,
        cluster: String,
        first_slot: u64,
        cursor: Arc<Mutex<()>>,
        guard: DeploymentGuard,
    ) -> Self {
        Self {
            pool,
            decoder,
            cluster,
            first_slot,
            cursor,
            guard,
        }
    }

    fn deployment_change(
        &self,
        transaction: &TransactionMetadata,
    ) -> Option<solana_pubkey::Pubkey> {
        let loaded = &transaction.meta.loaded_addresses;
        let mut keys = transaction.message.static_account_keys().to_vec();
        keys.extend(loaded.writable.iter().chain(&loaded.readonly));
        let top = transaction
            .message
            .instructions()
            .iter()
            .map(|instruction| {
                (
                    instruction.program_id_index,
                    instruction.accounts.as_slice(),
                    instruction.data.as_slice(),
                )
            });
        let inner = transaction
            .meta
            .inner_instructions
            .iter()
            .flatten()
            .flat_map(|set| &set.instructions)
            .map(|inner| {
                (
                    inner.instruction.program_id_index,
                    inner.instruction.accounts.as_slice(),
                    inner.instruction.data.as_slice(),
                )
            });
        self.guard.pinned.changed(&keys, top.chain(inner))
    }

    /// Re-ingest one transaction through the same path as the stream, for a
    /// transaction the stream dropped or missed while disconnected. The
    /// cursor's slot rises to cover it; its time is left to the stream.
    pub async fn replay(&self, transaction: &TransactionMetadata) -> Result<usize> {
        self.ingest(transaction).await
    }

    async fn ingest(&self, transaction: &TransactionMetadata) -> Result<usize> {
        let signature = transaction.signature.to_string();
        let observed = extract::decode_transaction(
            &self.decoder,
            &signature,
            &encode_transaction(transaction)?,
            &ObservationSource {
                blockhash: STREAM_BLOCKHASH,
                parent_slot: None,
                block_time: transaction.block_time,
                commitment: Commitment::Confirmed,
                source: persist::STREAM_NAME,
            },
        )?;
        let time = event_time(observed.block_time, Utc::now());
        // Every write is idempotent, so a transient database error retries
        // the whole transaction. Log persistence separately from startup/RPC
        // attestation so operators can detect event-to-history latency.
        let persistence_started = std::time::Instant::now();
        let mut attempt = 0;
        loop {
            match self.persist(&signature, &observed, time).await {
                Ok(()) => break,
                Err(error) if attempt < 2 => {
                    attempt += 1;
                    log::warn!("retrying {signature} after database error: {error:#}");
                    tokio::time::sleep(Duration::from_millis(250 * attempt)).await;
                }
                Err(error) => return Err(error),
            }
        }
        log::debug!(
            "slot {}: {} event(s) [{}], {} order instruction(s), persistence_ms={}",
            observed.slot,
            observed.events.len(),
            observed.event_names().join(", "),
            observed.orders.len(),
            persistence_started.elapsed().as_millis()
        );
        Ok(observed.events.len())
    }

    async fn persist(
        &self,
        signature: &str,
        observed: &extract::ObservedTransaction,
        time: DateTime<Utc>,
    ) -> Result<()> {
        // The slot first: the cursor's slot is never below a written event.
        persist::advance_cursor(
            &self.pool,
            &self.cluster,
            signature,
            observed.slot,
            self.first_slot,
        )
        .await?;
        persist::persist_events(&self.pool, &observed.events, time, self.first_slot).await?;
        for order in &observed.orders {
            orders::persist(
                &self.pool,
                &self.cluster,
                signature,
                observed.slot,
                STREAM_BLOCKHASH,
                time.timestamp(),
                order,
            )
            .await?;
        }
        Ok(())
    }
}

#[async_trait]
impl Processor for DuskTransactionProcessor {
    type InputType = TransactionProcessorInputType<DuskInstructions>;

    async fn process(
        &mut self,
        (transaction, _, _): Self::InputType,
        metrics: Arc<MetricsCollection>,
    ) -> CarbonResult<()> {
        if let Some(address) = self.deployment_change(&transaction) {
            log::warn!(
                "transaction {} at slot {} changes program {address}; continuing with the vendored IDL",
                transaction.signature,
                transaction.slot
            );
        }
        let _cursor = self.cursor.lock().await;
        match self.ingest(&transaction).await {
            Ok(events) => {
                // Every arrival up to now is written. The heartbeat retries a
                // failed touch within its interval.
                if let Err(error) =
                    persist::touch_cursor(&self.pool, &self.cluster, Utc::now()).await
                {
                    log::warn!(
                        "cursor touch after {} failed: {error:#}",
                        transaction.signature
                    );
                }
                metrics
                    .increment_counter("dusk_transactions_ingested", 1)
                    .await?;
                metrics
                    .increment_counter("dusk_events_ingested", events as u64)
                    .await?;
            }
            // One transaction the decoder or database refuses must not stop
            // the stream. It is logged with its signature for replay.
            Err(error) => {
                log::error!(
                    "dropped transaction {} at slot {}: {error:#}",
                    transaction.signature,
                    transaction.slot
                );
                metrics
                    .increment_counter("dusk_transactions_dropped", 1)
                    .await?;
            }
        }
        Ok(())
    }
}

/// Block time when the source provides it, arrival time otherwise.
fn event_time(block_time: Option<i64>, arrived: DateTime<Utc>) -> DateTime<Utc> {
    block_time
        .and_then(|seconds| Utc.timestamp_opt(seconds, 0).single())
        .unwrap_or(arrived)
}

/// An RPC transaction (base64) in Carbon's form, converted as the Helius
/// datasource converts a streamed one.
pub fn metadata_from_rpc(
    fetched: &EncodedConfirmedTransactionWithStatusMeta,
) -> Result<TransactionMetadata> {
    let transaction = fetched
        .transaction
        .transaction
        .decode()
        .context("transaction is not binary-encoded")?;
    let meta = carbon_core::transformers::transaction_metadata_from_original_meta(
        fetched
            .transaction
            .meta
            .clone()
            .context("transaction has no meta")?,
    )
    .map_err(|error| anyhow!("converting transaction meta: {error:?}"))?;
    Ok(TransactionMetadata {
        slot: fetched.slot,
        signature: *transaction
            .signatures
            .first()
            .context("transaction has no signature")?,
        fee_payer: *transaction
            .message
            .static_account_keys()
            .first()
            .context("transaction has no fee payer")?,
        meta,
        message: transaction.message.clone(),
        block_time: fetched.block_time,
        block_hash: None,
    })
}

/// Carbon's decoded transaction back to the JSON RPC form the pinned decoder
/// reads. Only the first signature is kept; the decoder checks exactly that
/// one.
pub fn encode_transaction(
    transaction: &TransactionMetadata,
) -> Result<EncodedConfirmedTransactionWithStatusMeta> {
    let encoded = VersionedTransactionWithStatusMeta {
        transaction: VersionedTransaction {
            signatures: vec![transaction.signature],
            message: transaction.message.clone(),
        },
        meta: transaction.meta.clone(),
    }
    .encode(UiTransactionEncoding::Json, Some(0), false)
    .map_err(|error| anyhow!("encoding streamed transaction: {error:?}"))?;
    Ok(EncodedConfirmedTransactionWithStatusMeta {
        slot: transaction.slot,
        transaction: encoded,
        block_time: transaction.block_time,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_time_prefers_block_time_and_falls_back_to_arrival() {
        let arrived = Utc.timestamp_opt(1_790_000_000, 0).single().unwrap();
        assert_eq!(
            event_time(Some(1_789_999_990), arrived).timestamp(),
            1_789_999_990
        );
        assert_eq!(event_time(None, arrived), arrived);
    }

    /// A synthetic current-program transport fixture derived from a real
    /// devnet capture. The archived capture remains unchanged on disk. In
    /// memory, its one event-CPI payload is replaced by the synthetic e18
    /// re-encoding and its program identity is rebound, to test streaming
    /// through the active decoder.
    #[test]
    fn a_streamed_current_program_swap_decodes_its_event() {
        use dusk_indexer_foundation::decoder::{nad_from_e18, ANCHOR_EVENT_CPI_TAG};
        let expected: serde_json::Value = serde_json::from_str(include_str!(
            "../fixtures/swap-executed-layout15-devnet.expected.json"
        ))
        .unwrap();
        let synthetic: serde_json::Value = serde_json::from_str(include_str!(
            "../fixtures/swap-executed-e18-synthetic.expected.json"
        ))
        .unwrap();
        assert!(synthetic["synthetic"].is_string());
        assert_eq!(synthetic["source"], "swap-executed-layout15-devnet.json");
        let original_id = expected["programId"].as_str().unwrap();
        assert_eq!(expected["protocolRevision"], "devnet-2026-11-14-main-grid");
        let mut source: serde_json::Value = serde_json::from_str(include_str!(
            "../fixtures/swap-executed-layout15-devnet.json"
        ))
        .unwrap();
        let mut replaced = 0;
        for set in source["meta"]["innerInstructions"].as_array_mut().unwrap() {
            for instruction in set["instructions"].as_array_mut().unwrap() {
                let data = bs58::decode(instruction["data"].as_str().unwrap())
                    .into_vec()
                    .unwrap();
                if data.starts_with(&ANCHOR_EVENT_CPI_TAG) {
                    instruction["data"] = synthetic["eventCpiData"].clone();
                    replaced += 1;
                }
            }
        }
        assert_eq!(replaced, 1);
        let fixture: EncodedConfirmedTransactionWithStatusMeta =
            serde_json::from_value(source).unwrap();
        let mut streamed = TransactionMetadata {
            block_time: None,
            ..metadata_from_rpc(&fixture).unwrap()
        };
        let keys = match &mut streamed.message {
            solana_message::VersionedMessage::Legacy(message) => &mut message.account_keys,
            solana_message::VersionedMessage::V0(message) => &mut message.account_keys,
        };
        for key in keys {
            if key.to_string() == original_id {
                *key = dusk_indexer_foundation::DUSK_PROGRAM_ID.parse().unwrap();
            }
        }
        if let Some(logs) = &mut streamed.meta.log_messages {
            for log in logs {
                *log = log.replace(original_id, dusk_indexer_foundation::DUSK_PROGRAM_ID);
            }
        }
        let signature = streamed.signature.to_string();
        let decoder = PinnedIdlDecoder::new("mainnet-beta").unwrap();
        let observed = extract::decode_transaction(
            &decoder,
            &signature,
            &encode_transaction(&streamed).unwrap(),
            &ObservationSource {
                blockhash: STREAM_BLOCKHASH,
                parent_slot: None,
                block_time: streamed.block_time,
                commitment: Commitment::Confirmed,
                source: persist::STREAM_NAME,
            },
        )
        .unwrap();
        assert_eq!(
            observed.event_names(),
            synthetic["eventNames"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap())
                .collect::<Vec<_>>()
        );
        assert!(observed.orders.is_empty());
        let records = observed
            .events
            .iter()
            .map(|event| event.canonical_record())
            .collect::<Vec<_>>();
        assert!(records
            .iter()
            .all(|record| record.commitment == Commitment::Confirmed));
        let record = records
            .iter()
            .find(|record| record.event_name.as_deref() == Some("SwapExecuted"))
            .unwrap();
        assert_eq!(record.commitment, Commitment::Confirmed);
        assert_eq!(record.blockhash, STREAM_BLOCKHASH);
        assert_eq!(record.slot, expected["slot"].as_u64().unwrap());
        let payload = record.decoded_payload.as_ref().unwrap();
        // The payload carries the program's exact e18 prices; floored to NAD
        // they are the prices the archived capture recorded.
        let floored = |e18: &serde_json::Value| -> String {
            nad_from_e18(e18.as_str().unwrap().parse().unwrap()).to_string()
        };
        for (side, field, e18_key, nad_key) in [
            ("base", "spot_price", "baseSpotPriceE18", "baseSpotPriceNad"),
            (
                "quote",
                "spot_price",
                "quoteSpotPriceE18",
                "quoteSpotPriceNad",
            ),
            ("base", "price_ema", "basePriceEmaE18", "basePriceEmaNad"),
            ("quote", "price_ema", "quotePriceEmaE18", "quotePriceEmaNad"),
        ] {
            let e18 = &payload[side][format!("{field}_e18")];
            assert_eq!(e18, &synthetic[e18_key], "{side}.{field}");
            assert!(payload[side].get(format!("{field}_nad")).is_none());
            assert_eq!(floored(e18), expected[nad_key].as_str().unwrap());
        }
        assert_eq!(payload["start_price_e18"], synthetic["startPriceE18"]);
        assert_eq!(
            floored(&payload["start_price_e18"]),
            synthetic["capturedStartPriceNad"].as_str().unwrap()
        );
        assert!(record.event_key.contains(&signature));
    }
}
