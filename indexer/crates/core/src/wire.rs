//! Helius and the RPC client return the same binary transaction envelope.
//! Their 2.2 SDK understands the metadata, but its binary decoder predates v1.
//! Keep the native versioned message all the way through Carbon.

use {
    crate::{
        datasource::TransactionUpdate,
        error::{CarbonResult, Error},
        transformers::transaction_metadata_from_original_meta,
    },
    base64::{engine::general_purpose::STANDARD, Engine as _},
    solana_message::VersionedMessage,
    solana_signature::Signature,
    solana_transaction::versioned::VersionedTransaction,
    solana_transaction_legacy::versioned::TransactionVersion,
    solana_transaction_status::{
        EncodedTransaction, EncodedTransactionWithStatusMeta, TransactionBinaryEncoding,
    },
};

pub const MAX_TRANSACTION_VERSION: u8 = 1;

impl TransactionUpdate {
    pub fn from_encoded(
        signature: Signature,
        slot: u64,
        block_time: Option<i64>,
        encoded: EncodedTransactionWithStatusMeta,
    ) -> CarbonResult<Self> {
        let bytes = match encoded.transaction {
            EncodedTransaction::Binary(data, TransactionBinaryEncoding::Base64) => STANDARD
                .decode(data)
                .map_err(|e| Error::Custom(format!("invalid base64 transaction: {e}")))?,
            EncodedTransaction::Binary(data, TransactionBinaryEncoding::Base58)
            | EncodedTransaction::LegacyBinary(data) => bs58::decode(data)
                .into_vec()
                .map_err(|e| Error::Custom(format!("invalid base58 transaction: {e}")))?,
            _ => return Err(Error::Custom("expected a binary transaction".into())),
        };
        let transaction: VersionedTransaction = wincode::deserialize_exact(&bytes)
            .map_err(|e| Error::Custom(format!("invalid transaction: {e}")))?;
        transaction
            .sanitize()
            .map_err(|e| Error::Custom(format!("invalid transaction structure: {e:?}")))?;
        let version = match transaction.message {
            VersionedMessage::Legacy(_) => TransactionVersion::LEGACY,
            VersionedMessage::V0(_) => TransactionVersion::Number(0),
            VersionedMessage::V1(_) => TransactionVersion::Number(1),
        };
        if encoded.version.is_some_and(|reported| reported != version) {
            return Err(Error::Custom("transaction version mismatch".into()));
        }
        if transaction.signatures.first().map(AsRef::<[u8]>::as_ref) != Some(signature.as_ref()) {
            return Err(Error::Custom("transaction signature mismatch".into()));
        }
        let meta = encoded
            .meta
            .ok_or_else(|| Error::Custom("missing transaction metadata".into()))?;
        if meta.err.as_ref() != meta.status.as_ref().err() {
            return Err(Error::Custom("transaction status mismatch".into()));
        }
        let meta = transaction_metadata_from_original_meta(meta)?;
        // Only v0 can load accounts from lookup tables. Preserve the runtime
        // ordering and reject missing or extraneous addresses before indexing.
        let tables = transaction
            .message
            .address_table_lookups()
            .unwrap_or_default();
        if meta.loaded_addresses.writable.len()
            != tables
                .iter()
                .map(|t| t.writable_indexes.len())
                .sum::<usize>()
            || meta.loaded_addresses.readonly.len()
                != tables
                    .iter()
                    .map(|t| t.readonly_indexes.len())
                    .sum::<usize>()
        {
            return Err(Error::Custom(
                "loaded transaction address count mismatch".into(),
            ));
        }
        Ok(Self {
            signature,
            transaction,
            meta,
            is_vote: false,
            slot,
            block_time,
            block_hash: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use {
        super::*,
        crate::{
            transaction::TransactionMetadata, transformers::extract_instructions_with_metadata,
        },
        serde_json::json,
        solana_message::{compiled_instruction::CompiledInstruction, v0, MessageHeader},
        solana_pubkey::Pubkey,
        std::sync::Arc,
    };

    #[test]
    fn v0_preserves_static_writable_readonly_key_order() {
        let tx = VersionedTransaction::new_unsigned(VersionedMessage::V0(v0::Message {
            header: MessageHeader {
                num_required_signatures: 1,
                num_readonly_unsigned_accounts: 1,
                ..Default::default()
            },
            account_keys: vec![[1; 32].into(), [2; 32].into()],
            instructions: vec![CompiledInstruction {
                program_id_index: 1,
                accounts: vec![0, 2, 3],
                data: vec![],
            }],
            address_table_lookups: vec![v0::MessageAddressTableLookup {
                account_key: [3; 32].into(),
                writable_indexes: vec![0],
                readonly_indexes: vec![1],
            }],
            ..Default::default()
        }));
        let [payer, program, writable, readonly] =
            [1, 2, 4, 5].map(|n| Pubkey::new_from_array([n; 32]));
        let mut rpc = json!({
            "transaction": [STANDARD.encode(wincode::serialize(&tx).unwrap()), "base64"],
            "version": 0,
            "meta": {
                "status": {"Ok": null}, "err": null, "fee": 0,
                "preBalances": [], "postBalances": [],
                "loadedAddresses": {"writable": [writable.to_string()], "readonly": [readonly.to_string()]}
            }
        });
        let decode = |value| {
            TransactionUpdate::from_encoded(
                Signature::default(),
                10,
                None,
                serde_json::from_value(value).unwrap(),
            )
        };
        let update = decode(rpc.clone()).unwrap();
        let meta = Arc::new(TransactionMetadata::try_from(update.clone()).unwrap());
        let instructions = extract_instructions_with_metadata(&meta, &update).unwrap();
        let accounts = &instructions[0].1.accounts;
        assert!(accounts[0].is_signer && accounts[0].is_writable);
        assert!(accounts[1].is_writable && !accounts[2].is_writable);
        assert_eq!(meta.account_keys(), [payer, program, writable, readonly]);
        assert_eq!(meta.fee_payer, payer);
        assert!(meta.meta.inner_instructions.is_none() && meta.meta.log_messages.is_none());
        rpc["meta"]["loadedAddresses"]["writable"] = json!([]);
        assert!(decode(rpc).is_err());
    }
}
