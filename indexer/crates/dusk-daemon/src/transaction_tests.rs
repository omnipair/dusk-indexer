//! Real mainnet getTransaction (base64) and its equivalent Helius notification.
//! Running both through Carbon catches binary layout, signature, account order
//! and nested instruction regressions before the database boundary.

use {
    crate::{extract, persist, pipeline, processors},
    carbon_core::{
        datasource::TransactionUpdate, transaction::TransactionMetadata,
        transformers::extract_instructions_with_metadata,
    },
    dusk_indexer_foundation::{decoder::PinnedIdlDecoder, Commitment},
    helius::types::TransactionNotification,
    serde_json::{json, Value},
    solana_message::VersionedMessage,
    solana_signature::Signature,
    solana_transaction_status::EncodedConfirmedTransactionWithStatusMeta,
    std::sync::Arc,
};

const SWAP: &str = include_str!("../fixtures/swap-mainnet-v1.json");
const SIGNATURE: &str =
    "4hrY3AYau4npu4vCTT3SeMr1J5r6YPmYx22S2NE9ETTZF9N4uedadp3yjDdZe2TALqSWSGYfRiHF7pRw3YX8KWd7";

#[test]
fn mainnet_v1_swap_has_identical_stream_and_replay_events() {
    let source = pipeline::helius_datasource("test", "mainnet-beta").unwrap();
    let options = source.filters.transactions.unwrap().options;
    assert_eq!(options.max_supported_transaction_version, Some(1));

    let rpc: EncodedConfirmedTransactionWithStatusMeta = serde_json::from_str(SWAP).unwrap();
    let notification: TransactionNotification = serde_json::from_value(json!({
        "slot": rpc.slot, "signature": SIGNATURE, "transaction": rpc.transaction,
    }))
    .unwrap();
    let live = TransactionUpdate::from_encoded(
        notification.signature.parse().unwrap(),
        notification.slot,
        None,
        notification.transaction,
    )
    .unwrap();
    assert!(matches!(live.transaction.message, VersionedMessage::V1(_)));
    live.transaction.verify_and_hash_message().unwrap();
    let streamed = Arc::new(TransactionMetadata::try_from(live.clone()).unwrap());
    let instructions = extract_instructions_with_metadata(&streamed, &live).unwrap();
    assert_eq!(instructions.len(), 19);
    let replay = processors::update_from_rpc(SIGNATURE.parse().unwrap(), rpc).unwrap();
    let replayed = TransactionMetadata::try_from(replay).unwrap();
    assert_eq!(streamed.message, replayed.message);
    assert_eq!(streamed.block_time, None);
    assert_eq!(replayed.block_time, Some(1797879732));

    let decoder = PinnedIdlDecoder::new("mainnet-beta").unwrap();
    let decode = |tx: &TransactionMetadata| {
        extract::decode_transaction(
            &decoder,
            tx,
            &extract::ObservationSource {
                blockhash: processors::STREAM_BLOCKHASH,
                parent_slot: None,
                block_time: tx.block_time,
                commitment: Commitment::Confirmed,
                source: persist::STREAM_NAME,
            },
        )
        .unwrap()
    };
    let observed = decode(&streamed);
    let recovered = decode(&replayed);
    assert_eq!(
        observed.event_names(),
        [
            "BorrowInterestAccrued",
            "BorrowInterestAccrued",
            "BorrowInterestPaid",
            "BorrowInterestPaid",
            "HlpRebalanced",
            "SwapExecuted",
        ]
    );
    assert_eq!(observed.event_names(), recovered.event_names());
    assert!(observed.orders.is_empty() && recovered.orders.is_empty());
    for ((event, replay), child) in observed
        .events
        .iter()
        .zip(&recovered.events)
        .zip([0, 1, 3, 5, 8, 9])
    {
        let key = &event.observation.key;
        assert_eq!(event.observation.slot, 484310002);
        assert_eq!(key.transaction_signature, SIGNATURE);
        assert_eq!(key.instruction_path, [0, 1, child]);
        assert_eq!(key.event_ordinal, 0);
        assert_eq!(key, &replay.observation.key);
        assert_eq!(event.raw_event, replay.raw_event);
        assert_eq!(event.decoded_fields, replay.decoded_fields);
    }
    assert_eq!(
        observed.events[5].decoded_fields.as_ref().unwrap()["amount_in"],
        "3887014"
    );
}

#[test]
fn mismatched_or_incomplete_v1_transactions_are_rejected() {
    let fixture: Value = serde_json::from_str(SWAP).unwrap();
    let parse = |value| serde_json::from_value(value).unwrap();
    assert!(processors::update_from_rpc(Signature::default(), parse(fixture.clone())).is_err());
    for (path, invalid) in [
        ("/version", json!(0)),
        ("/transaction/0", json!("gQ==")),
        ("/meta/innerInstructions/0/instructions/0/data", json!("!")),
        (
            "/meta/loadedAddresses/readonly",
            json!(["11111111111111111111111111111111"]),
        ),
    ] {
        let mut changed = fixture.clone();
        *changed.pointer_mut(path).unwrap() = invalid;
        assert!(
            processors::update_from_rpc(SIGNATURE.parse().unwrap(), parse(changed)).is_err(),
            "{path}"
        );
    }
}
