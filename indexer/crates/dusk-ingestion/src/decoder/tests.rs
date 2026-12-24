use {
    super::*,
    base64::{Engine, engine::general_purpose::STANDARD},
    serde_json::{Value, json},
    solana_pubkey::Pubkey,
    std::collections::BTreeSet,
};

const DUSK_EVENTS: [&str; 61] = [
    "BorrowInterestAccrued",
    "BorrowInterestPaid",
    "BorrowPositionLiquidated",
    "ConcentrationRampScheduled",
    "DebtFreePositionClosed",
    "EmergencyLiquidationSettled",
    "FlashLiquidationBegun",
    "FlashLiquidationSettled",
    "HarvestAuthorityUpdated",
    "HlpClosed",
    "HlpCohortRotated",
    "HlpFlashSettled",
    "HlpFlashStarted",
    "HlpOpened",
    "HlpRebalanced",
    "HlpRetiredReceiptBurned",
    "HlpTerminalLiquidated",
    "JuniorCohortInitialized",
    "JuniorSeedCompounded",
    "JuniorSeedFunded",
    "LeverageDelegationUpdated",
    "LeveragePositionClosed",
    "LeveragePositionLiquidated",
    "LeveragePositionOpened",
    "LeveragePositionUpdated",
    "LiquidationAuctionCancelled",
    "LiquidityAdded",
    "LiquidityRemoved",
    "LpTransferred",
    "ManagerChanged",
    "MarketCollateralDeposited",
    "MarketCollateralWithdrawn",
    "MarketCreated",
    "MarketDebtUpdated",
    "MarketHealthUpdated",
    "MarketReduceOnlyUpdated",
    "OperatorChangeAnnounced",
    "OperatorChangeResolved",
    "OperatorChanged",
    "OperatorRevenueClaimed",
    "OrphanedHlpClosed",
    "OutflowCapUpdated",
    "ParkedPayoutWithdrawn",
    "ProtocolAuctionConfigUpdated",
    "ProtocolAuctionRecipientsUpdated",
    "ProtocolAuctionConfigured",
    "ProtocolAuctionSettled",
    "ProtocolAuctionSplitUpdated",
    "ProtocolInterestMarkupCheckpointed",
    "ReferralBound",
    "ReferralInterestAccrued",
    "ReferralInterestClaimed",
    "ReferralInterestShareCapUpdated",
    "ReferralPartnerConfigured",
    "ReferralRecipientUpdated",
    "RepaidLeveragePartlyWithdrawn",
    "RetiredJuniorBurned",
    "SwapExecuted",
    "TrancheConverted",
    "YieldClaimed",
    "YieldRecipientUpdated",
];

/// Event-set change from the previous mainnet pin (mainnet-2026-11-19) to the
/// vendored one, for tests that check archived interfaces against the list.
const EVENTS_ADDED_SINCE_PREVIOUS_PIN: [&str; 4] = [
    "ConcentrationRampScheduled",
    "OutflowCapUpdated",
    "ParkedPayoutWithdrawn",
    "RepaidLeveragePartlyWithdrawn",
];
const EVENTS_REMOVED_SINCE_PREVIOUS_PIN: [&str; 1] = ["LiquidationAuctionStarted"];

/// The previous mainnet pin's generated IDL, kept verbatim in its archive.
const PREVIOUS_PIN_IDL: &[u8] =
    include_bytes!("../../../../../protocol/archive/mainnet-2026-11-19/idl/dusk.json");
const PREVIOUS_PIN_LOCK: &str =
    include_str!("../../../../../protocol/archive/mainnet-2026-11-19/protocol.lock.json");

/// The source commit's `MARKET_LAYOUT_VERSION`; the fixture writes it so the
/// zero-filled market reads like a real account of the pinned release.
const PINNED_MARKET_LAYOUT_VERSION: u8 = 25;

const DELEGATE_EVENTS: [&str; 2] = ["OrderProtocolFeePaid", "ProtectionExecuted"];

const DELEGATE_INSTRUCTIONS: [&str; 19] = [
    "after_close_order",
    "before_stop_loss",
    "before_take_profit",
    "cancel_hlp_order",
    "cancel_leverage_entry_order",
    "cancel_leverage_order",
    "cancel_protection_order",
    "close_protection_order",
    "create_hlp_order",
    "create_leverage_entry_order",
    "create_leverage_order",
    "create_protection_order",
    "execute_hlp_order",
    "execute_leverage_entry_order",
    "execute_protection_order",
    "fund_protection_order",
    "preview_protection_order",
    "settle_hlp_order_yield",
    "update_leverage_order",
];

const DUSK_ACCOUNTS: [&str; 15] = [
    "BorrowPosition",
    "FutarchyAuthority",
    "HlpCohort",
    "HlpFlashSession",
    "JuniorCohort",
    "JuniorExitAccount",
    "LeverageDelegation",
    "LeveragePosition",
    "LiquidationSession",
    "Market",
    "OperatorProposal",
    "OperatorRevenueAccount",
    "ReferralAccrual",
    "ReferralPartner",
    "YieldAccount",
];

const DELEGATE_ACCOUNTS: [&str; 12] = [
    "BorrowPosition",
    "FutarchyAuthority",
    "HlpOrder",
    "LeverageDelegation",
    "LeverageEntryOrder",
    "LeverageOrder",
    "LeveragePosition",
    "Market",
    "ProtectionOrder",
    "ReferralAccrual",
    "ReferralPartner",
    "YieldAccount",
];

fn decoder() -> PinnedIdlDecoder {
    PinnedIdlDecoder::new("devnet").unwrap()
}

/// Archived and candidate IDLs bind the address they were generated for,
/// never the live pin's, so they cannot be mistaken for the active decoder.
fn archived_registry(idl: &[u8]) -> ProgramRegistry {
    let address = serde_json::from_slice::<Value>(idl).unwrap()["address"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_ne!(address, DUSK_PROGRAM_ID);
    ProgramRegistry::from_bytes(idl, &address).unwrap()
}

// Historical rejection tests retain the actual archived ABI rather than
// treating the current layout as if it were still layout 17.
fn legacy_registry() -> ProgramRegistry {
    archived_registry(include_bytes!(
        "../../../../../protocol/archive/mainnet-2026-11-14/idl/dusk.json"
    ))
}

/// The previous mainnet pin, verified against its own archived lock.
fn previous_pin_registry() -> ProgramRegistry {
    let lock: Value = serde_json::from_str(PREVIOUS_PIN_LOCK).unwrap();
    assert_ne!(lock["revision"], crate::PROTOCOL_REVISION);
    let dusk = lock["programs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|program| program["name"] == "dusk")
        .unwrap();
    assert_eq!(dusk["idl"]["sha256"], crate::sha256_hex(PREVIOUS_PIN_IDL));
    let registry = archived_registry(PREVIOUS_PIN_IDL);
    assert_eq!(
        serde_json::from_slice::<Value>(PREVIOUS_PIN_IDL).unwrap()["address"],
        dusk["programId"]
    );
    registry
}

/// Byte offset of a nested struct field inside a zero-filled `type_name`
/// value. Every preceding field is measured by its zero encoding, which is
/// exactly how the fixtures below are built.
fn field_offset(registry: &TypeRegistry, type_name: &str, path: &[&str]) -> usize {
    let mut offset = 0;
    let mut current = type_name.to_owned();
    for (depth, component) in path.iter().enumerate() {
        let definition = registry.definition(&current).unwrap();
        let fields = definition["type"]["fields"].as_array().unwrap();
        let index = fields
            .iter()
            .position(|field| field["name"] == *component)
            .unwrap_or_else(|| panic!("{current} has no field {component}"));
        for field in &fields[..index] {
            let mut bytes = Vec::new();
            zero_type(registry, &field["type"], &mut bytes, 0);
            offset += bytes.len();
        }
        if depth + 1 < path.len() {
            let defined = &fields[index]["type"]["defined"];
            current = defined
                .as_str()
                .or_else(|| defined["name"].as_str())
                .unwrap()
                .to_owned();
        }
    }
    offset
}

/// Overwrite one field of a zero-filled account (after its discriminator).
fn write_account_field(
    data: &mut [u8],
    registry: &TypeRegistry,
    type_name: &str,
    path: &[&str],
    bytes: &[u8],
) {
    let offset = 8 + field_offset(registry, type_name, path);
    data[offset..offset + bytes.len()].copy_from_slice(bytes);
}

fn context() -> TransactionObservationContext {
    TransactionObservationContext {
        transaction_signature: "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQhP4uG7XK5uY".to_owned(),
        slot: 42,
        blockhash: "9xQeWvG816bUx9EPfEZ8hYTTwYHHQ7QgjbLm9bRfL3J".to_owned(),
        parent_slot: Some(41),
        commitment: Commitment::Confirmed,
        observed_at_unix_ms: 1_754_953_200_000,
        source: "fixture".to_owned(),
    }
}

fn account_context() -> AccountObservationContext {
    AccountObservationContext {
        account_pubkey: Pubkey::new_from_array([9; 32]).to_string(),
        transaction_signature: Some("4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQhP4uG7XK5uY".to_owned()),
        write_version: Some(3),
        slot: 43,
        blockhash: "9xQeWvG816bUx9EPfEZ8hYTTwYHHQ7QgjbLm9bRfL3J".to_owned(),
        parent_slot: Some(42),
        commitment: Commitment::Confirmed,
        observed_at_unix_ms: 1_754_953_200_001,
        source: "account-fixture".to_owned(),
    }
}

fn zero_named_type(registry: &TypeRegistry, name: &str) -> Vec<u8> {
    let mut output = Vec::new();
    let definition = registry.definition(name).unwrap();
    zero_type_definition(registry, definition.get("type").unwrap(), &mut output, 0);
    output
}

fn zero_fields(registry: &TypeRegistry, fields: &[Value]) -> Vec<u8> {
    let mut output = Vec::new();
    for field in fields {
        let field_type = field.get("type").unwrap_or(field);
        zero_type(registry, field_type, &mut output, 0);
    }
    output
}

fn zero_type_definition(
    registry: &TypeRegistry,
    definition: &Value,
    output: &mut Vec<u8>,
    depth: usize,
) {
    assert!(depth < 64, "recursive zero-value fixture");
    match definition.get("kind").and_then(Value::as_str).unwrap() {
        "struct" => {
            for field in definition.get("fields").and_then(Value::as_array).unwrap() {
                zero_type(
                    registry,
                    field.get("type").unwrap_or(field),
                    output,
                    depth + 1,
                );
            }
        }
        "enum" => {
            output.push(0);
            if let Some(fields) = definition
                .get("variants")
                .and_then(Value::as_array)
                .and_then(|variants| variants.first())
                .and_then(|variant| variant.get("fields"))
                .and_then(Value::as_array)
            {
                for field in fields {
                    zero_type(
                        registry,
                        field.get("type").unwrap_or(field),
                        output,
                        depth + 1,
                    );
                }
            }
        }
        kind => panic!("unsupported fixture type definition {kind}"),
    }
}

fn zero_type(registry: &TypeRegistry, field_type: &Value, output: &mut Vec<u8>, depth: usize) {
    assert!(depth < 64, "recursive zero-value fixture");
    if let Some(primitive) = field_type.as_str() {
        let width = match primitive {
            "bool" | "u8" | "i8" => 1,
            "u16" | "i16" => 2,
            "u32" | "i32" | "f32" => 4,
            "u64" | "i64" | "f64" => 8,
            "u128" | "i128" => 16,
            "pubkey" => 32,
            "string" | "bytes" => 4,
            other => panic!("unsupported fixture primitive {other}"),
        };
        output.resize(output.len() + width, 0);
        return;
    }
    let object = field_type.as_object().unwrap();
    if let Some(defined) = object.get("defined") {
        let name = defined
            .as_str()
            .or_else(|| defined.get("name").and_then(Value::as_str))
            .unwrap();
        let definition = registry.definition(name).unwrap();
        zero_type_definition(registry, definition.get("type").unwrap(), output, depth + 1);
    } else if object.contains_key("option") || object.contains_key("vec") {
        output
            .extend_from_slice(&[0, 0, 0, 0][..if object.contains_key("option") { 1 } else { 4 }]);
    } else if let Some(array) = object.get("array").and_then(Value::as_array) {
        let length = usize::try_from(array[1].as_u64().unwrap()).unwrap();
        for _ in 0..length {
            zero_type(registry, &array[0], output, depth + 1);
        }
    } else {
        panic!("unsupported fixture type {field_type}");
    }
}

fn event_data(decoder: &PinnedIdlDecoder, name: &str) -> Vec<u8> {
    let registry = decoder.registry(PinnedProgram::Dusk);
    let (discriminator, descriptor) = registry
        .events
        .iter()
        .find(|(_, descriptor)| descriptor.name == name)
        .unwrap();
    let mut data = ANCHOR_EVENT_CPI_TAG.to_vec();
    data.extend_from_slice(discriminator);
    data.extend_from_slice(&zero_named_type(&registry.types, &descriptor.name));
    data
}

fn account_data(decoder: &PinnedIdlDecoder, program: PinnedProgram, name: &str) -> Vec<u8> {
    let registry = decoder.registry(program);
    let (discriminator, descriptor) = registry
        .accounts
        .iter()
        .find(|(_, descriptor)| descriptor.name == name)
        .unwrap();
    let mut data = discriminator.to_vec();
    data.extend_from_slice(&zero_named_type(&registry.types, &descriptor.name));
    if name == "Market" {
        write_account_field(
            &mut data,
            &registry.types,
            "Market",
            &["version"],
            &[PINNED_MARKET_LAYOUT_VERSION],
        );
    }
    data
}

const CONCENTRATION_RAMP_FIXTURE: &str =
    include_str!("../../../../../api/src/tests/fixtures/concentration-ramp-scheduled.json");

fn concentration_ramp_wire() -> (Vec<u8>, Value) {
    let fixture: Value = serde_json::from_str(CONCENTRATION_RAMP_FIXTURE).unwrap();
    let hex = fixture["eventCpiHex"].as_str().unwrap();
    assert_eq!(hex.len() % 2, 0);
    let bytes = (0..hex.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&hex[index..index + 2], 16).unwrap())
        .collect();
    (bytes, fixture["decoded"].clone())
}

#[test]
fn concentration_ramp_event_decodes_losslessly() {
    let decoder = decoder();
    let (data, expected) = concentration_ramp_wire();
    let decoded = decoder
        .decode_event_cpi_instruction(&context(), DUSK_PROGRAM_ID, vec![0, 4], 0, &data)
        .unwrap();
    assert_eq!(decoded.status, EventDecodeStatus::Decoded);
    assert_eq!(
        decoded.event_name.as_deref(),
        Some("ConcentrationRampScheduled")
    );
    assert_eq!(decoded.transport, EventTransport::AnchorEventCpi);
    assert_eq!(decoded.decoded_fields.as_ref(), Some(&expected));
    let record = decoded.canonical_record();
    assert_eq!(record.protocol_revision, crate::PROTOCOL_REVISION);
    assert_eq!(record.idl_hash, crate::DUSK_IDL_SHA256);
    assert_eq!(record.decoded_payload, Some(expected));
    assert_eq!(record.instruction_path, vec![0, 4]);

    // Every width survives: u64 beyond 2^53 and the full u16 range.
    let mut wide = data[..16].to_vec();
    for key in [[1; 32], [2; 32]] {
        wide.extend_from_slice(Pubkey::new_from_array(key).as_ref());
    }
    for (peak, core, fade) in [(1_000_000_000_u64, 0_u16, 0_u16), (u64::MAX, 1, u16::MAX)] {
        wide.extend_from_slice(&peak.to_le_bytes());
        wide.extend_from_slice(&core.to_le_bytes());
        wide.extend_from_slice(&fade.to_le_bytes());
    }
    wide.extend_from_slice(&9_007_199_254_740_993_u64.to_le_bytes());
    wide.extend_from_slice(&u64::MAX.to_le_bytes());
    let decoded = decoder
        .decode_event_cpi_instruction(&context(), DUSK_PROGRAM_ID, vec![0, 4], 1, &wide)
        .unwrap();
    assert_eq!(
        decoded.decoded_fields,
        Some(json!({
            "market": Pubkey::new_from_array([1; 32]).to_string(),
            "proposal": Pubkey::new_from_array([2; 32]).to_string(),
            "start": {"peak_amplification_nad": "1000000000", "core_half_width_bps": "0", "fade_width_bps": "0"},
            "target": {"peak_amplification_nad": "18446744073709551615", "core_half_width_bps": "1", "fade_width_bps": "65535"},
            "start_slot": "9007199254740993", "end_slot": "18446744073709551615"
        }))
    );

    let truncated = decoder
        .decode_event_cpi_instruction(
            &context(),
            DUSK_PROGRAM_ID,
            vec![0, 4],
            2,
            &data[..data.len() - 1],
        )
        .unwrap();
    assert_eq!(truncated.status, EventDecodeStatus::MalformedKnownPayload);
    assert_eq!(truncated.raw_envelope, data[..data.len() - 1]);
}

#[test]
fn registry_classifies_every_pinned_event_and_instruction() {
    let decoder = decoder();
    let actual_events: BTreeSet<_> = decoder
        .event_names(PinnedProgram::Dusk)
        .into_iter()
        .collect();
    let expected_events: BTreeSet<_> = DUSK_EVENTS.into_iter().collect();
    assert_eq!(actual_events, expected_events);
    let actual_delegate_events: BTreeSet<_> = decoder
        .event_names(PinnedProgram::LeverageDelegate)
        .into_iter()
        .collect();
    assert_eq!(
        actual_delegate_events,
        DELEGATE_EVENTS.into_iter().collect()
    );
    assert_eq!(decoder.instruction_names(PinnedProgram::Dusk).len(), 80);
    for instruction in [
        "configure_outflow_breaker",
        "lower_outflow_cap",
        "preview_outflow",
        "withdraw_parked_payout",
    ] {
        assert!(
            decoder
                .instruction_names(PinnedProgram::Dusk)
                .contains(&instruction),
            "{instruction}"
        );
    }
    let actual_delegate: BTreeSet<_> = decoder
        .instruction_names(PinnedProgram::LeverageDelegate)
        .into_iter()
        .collect();
    assert_eq!(actual_delegate, DELEGATE_INSTRUCTIONS.into_iter().collect());
}

#[test]
fn anchor_tags_and_every_idl_discriminator_are_cryptographically_verified() {
    let mut anchor_event_digest = anchor_discriminator("anchor", "event");
    anchor_event_digest.reverse();
    assert_eq!(anchor_event_digest, ANCHOR_EVENT_CPI_TAG);
    let decoder = decoder();
    assert_eq!(decoder.dusk.events.len(), 61);
    assert_eq!(decoder.dusk.instructions.len(), 80);
    assert_eq!(decoder.delegate.events.len(), 2);
    assert_eq!(decoder.delegate.instructions.len(), 19);

    let mut idl: Value = serde_json::from_slice(DUSK_IDL).unwrap();
    idl["events"][0]["discriminator"][0] = json!(0);
    let tampered = serde_json::to_vec(&idl).unwrap();
    assert!(matches!(
        ProgramRegistry::from_bytes(&tampered, DUSK_PROGRAM_ID),
        Err(DecoderError::InvalidIdl(message)) if message.contains("discriminator")
    ));
}

#[test]
fn all_dusk_events_fully_decode_from_deterministic_borsh_fixtures() {
    let decoder = decoder();
    for (ordinal, name) in DUSK_EVENTS.iter().enumerate() {
        let data = event_data(&decoder, name);
        let decoded = decoder
            .decode_event_cpi_instruction(
                &context(),
                DUSK_PROGRAM_ID,
                vec![3, u16::try_from(ordinal).unwrap()],
                0,
                &data,
            )
            .unwrap();
        assert_eq!(decoded.event_name.as_deref(), Some(*name));
        assert_eq!(decoded.status, EventDecodeStatus::Decoded, "{name}");
        assert!(decoded.decoded_fields.is_some(), "{name}");
        assert_eq!(decoded.raw_envelope, data, "{name}");
        assert_eq!(decoded.raw_event, decoded.raw_envelope[8..], "{name}");
        decoded.observation.validate().unwrap();
        let record = decoded.canonical_record();
        assert_eq!(record.event_name.as_deref(), Some(*name));
        assert_eq!(record.raw_event, decoded.raw_event);
        assert_eq!(record.event_key, decoded.observation.key.stable_key());
    }
}

#[test]
fn all_pinned_instructions_fully_decode_from_deterministic_borsh_fixtures() {
    let decoder = decoder();
    for program in [PinnedProgram::Dusk, PinnedProgram::LeverageDelegate] {
        let registry = decoder.registry(program);
        for (discriminator, descriptor) in &registry.instructions {
            let mut data = discriminator.to_vec();
            data.extend_from_slice(&zero_fields(&registry.types, &descriptor.args));
            let decoded = decoder
                .decode_instruction(program.program_id(), &data)
                .unwrap();
            assert_eq!(
                decoded.status,
                InstructionDecodeStatus::Decoded,
                "{}",
                descriptor.name
            );
            assert_eq!(
                decoded.instruction_name.as_deref(),
                Some(descriptor.name.as_str())
            );
            assert!(decoded.decoded_arguments.is_some());
            assert_eq!(decoded.raw_instruction, data);
        }
    }
}

#[test]
fn nonzero_event_fields_decode_with_lossless_integer_and_pubkey_representation() {
    let decoder = decoder();
    let registry = decoder.registry(PinnedProgram::Dusk);
    let (discriminator, _) = registry
        .events
        .iter()
        .find(|(_, descriptor)| descriptor.name == "OperatorRevenueClaimed")
        .unwrap();
    let market = Pubkey::new_from_array([1; 32]);
    let recipient = Pubkey::new_from_array([2; 32]);
    let mint = Pubkey::new_from_array([3; 32]);
    let mut data = ANCHOR_EVENT_CPI_TAG.to_vec();
    data.extend_from_slice(discriminator);
    data.extend_from_slice(market.as_ref());
    data.extend_from_slice(recipient.as_ref());
    data.extend_from_slice(&u64::MAX.to_le_bytes());
    data.extend_from_slice(mint.as_ref());
    data.extend_from_slice(&9_007_199_254_740_993_u64.to_le_bytes());
    data.extend_from_slice(&9_007_199_254_740_991_u64.to_le_bytes());
    let decoded = decoder
        .decode_event_cpi_instruction(&context(), DUSK_PROGRAM_ID, vec![1, 0], 0, &data)
        .unwrap();
    assert_eq!(
        decoded.decoded_fields,
        Some(json!({
            "market": market.to_string(), "recipient": recipient.to_string(), "asset_mint": mint.to_string(),
            "revenue_epoch": "18446744073709551615", "gross_debit": "9007199254740993", "net_credit": "9007199254740991"
        }))
    );
}

#[test]
fn event_cpi_unknown_missing_and_malformed_envelopes_remain_persistable() {
    let decoder = decoder();
    let mut unknown = ANCHOR_EVENT_CPI_TAG.to_vec();
    unknown.extend_from_slice(&[255; 8]);
    unknown.extend_from_slice(&[7, 8, 9]);
    let decoded = decoder
        .decode_event_cpi_instruction(&context(), DUSK_PROGRAM_ID, vec![2, 0], 0, &unknown)
        .unwrap();
    assert_eq!(decoded.status, EventDecodeStatus::UnknownDiscriminator);
    assert_eq!(decoded.raw_event, &unknown[8..]);
    assert_eq!(decoded.canonical_record().raw_event, &unknown[8..]);

    let missing = decoder
        .decode_event_cpi_instruction(
            &context(),
            DUSK_PROGRAM_ID,
            vec![2, 1],
            0,
            &ANCHOR_EVENT_CPI_TAG,
        )
        .unwrap();
    assert_eq!(missing.status, EventDecodeStatus::MissingDiscriminator);
    assert!(missing.raw_event.is_empty());

    let mut malformed = ANCHOR_EVENT_CPI_TAG.to_vec();
    malformed.extend_from_slice(&event_data(&decoder, "MarketCreated")[8..16]);
    let decoded = decoder
        .decode_event_cpi_instruction(&context(), DUSK_PROGRAM_ID, vec![2, 2], 0, &malformed)
        .unwrap();
    assert_eq!(decoded.status, EventDecodeStatus::MalformedKnownPayload);
    assert!(
        decoded
            .decode_error
            .as_deref()
            .unwrap()
            .contains("truncated")
    );
    assert_eq!(decoded.raw_envelope, malformed);
}

#[test]
fn trailing_known_payload_bytes_are_rejected_without_losing_raw_data() {
    let decoder = decoder();
    let mut data = event_data(&decoder, "YieldRecipientUpdated");
    data.push(99);
    let decoded = decoder
        .decode_event_cpi_instruction(&context(), DUSK_PROGRAM_ID, vec![7, 0], 0, &data)
        .unwrap();
    assert_eq!(decoded.status, EventDecodeStatus::MalformedKnownPayload);
    assert!(
        decoded
            .decode_error
            .as_deref()
            .unwrap()
            .contains("trailing bytes")
    );
    assert_eq!(decoded.raw_envelope, data);
}

#[test]
fn program_data_logs_track_exact_supplied_outer_and_nested_paths() {
    let decoder = decoder();
    let encoded = STANDARD.encode(&event_data(&decoder, "SwapExecuted")[8..]);
    let logs = vec![
        format!("Program {DUSK_PROGRAM_ID} invoke [1]"),
        format!("Program {DUSK_PROGRAM_ID} invoke [2]"),
        format!("Program data: {encoded}"),
        format!("Program {DUSK_PROGRAM_ID} success"),
        format!("Program {DUSK_PROGRAM_ID} success"),
    ];
    let output = decoder.decode_program_data_logs(&context(), &logs, &[9]);
    assert!(output.diagnostics.is_empty());
    assert_eq!(output.events.len(), 1);
    let event = &output.events[0];
    assert_eq!(event.transport, EventTransport::ProgramDataLog);
    assert_eq!(event.event_name.as_deref(), Some("SwapExecuted"));
    assert_eq!(event.observation.key.instruction_path, vec![9, 0]);
    assert_eq!(event.observation.key.event_ordinal, 0);
}

#[test]
fn program_data_parser_is_bounded_and_never_attributes_after_stack_corruption() {
    let decoder = decoder();
    let logs = vec![
        format!("Program {DUSK_PROGRAM_ID} invoke [1]"),
        "Program data: %not-base64%".to_owned(),
        "Program log: bm90IGFuIGV2ZW50".to_owned(),
        format!("Program {LEVERAGE_DELEGATE_PROGRAM_ID} success"),
        "Program data: AQID".to_owned(),
    ];
    let output = decoder.decode_program_data_logs(&context(), &logs, &[4]);
    assert!(output.events.is_empty());
    assert_eq!(
        output
            .diagnostics
            .iter()
            .map(|diagnostic| diagnostic.kind)
            .collect::<Vec<_>>(),
        vec![
            LogDiagnosticKind::InvalidBase64,
            LogDiagnosticKind::InvocationExitMismatch,
            LogDiagnosticKind::OrphanProgramData,
        ]
    );

    let huge = "A".repeat(decoder.limits.max_payload_bytes * 2);
    let logs = vec![
        format!("Program {DUSK_PROGRAM_ID} invoke [1]"),
        format!("Program data: {huge}"),
        format!("Program {DUSK_PROGRAM_ID} success"),
    ];
    let output = decoder.decode_program_data_logs(&context(), &logs, &[0]);
    assert_eq!(output.events.len(), 0);
    assert_eq!(
        output.diagnostics[0].kind,
        LogDiagnosticKind::OversizedProgramData
    );
}

#[test]
fn unknown_delegate_program_data_is_preserved_without_guessing() {
    let decoder = decoder();
    let raw = [77_u8; 12];
    let logs = vec![
        format!("Program {LEVERAGE_DELEGATE_PROGRAM_ID} invoke [1]"),
        format!("Program data: {}", STANDARD.encode(raw)),
        format!("Program {LEVERAGE_DELEGATE_PROGRAM_ID} success"),
    ];
    let output = decoder.decode_program_data_logs(&context(), &logs, &[5]);
    assert!(output.diagnostics.is_empty());
    assert_eq!(output.events.len(), 1);
    assert_eq!(
        output.events[0].status,
        EventDecodeStatus::UnknownDiscriminator
    );
    assert_eq!(output.events[0].raw_event, raw);
    assert_eq!(
        output.events[0].observation.key.identity.program_id,
        LEVERAGE_DELEGATE_PROGRAM_ID
    );
}

#[test]
fn known_delegate_program_data_decodes_with_the_delegate_idl() {
    let decoder = decoder();
    let registry = decoder.registry(PinnedProgram::LeverageDelegate);
    let (discriminator, descriptor) = registry
        .events
        .iter()
        .find(|(_, descriptor)| descriptor.name == "OrderProtocolFeePaid")
        .unwrap();
    let mut raw = discriminator.to_vec();
    raw.extend_from_slice(&zero_named_type(&registry.types, &descriptor.name));
    let logs = vec![
        format!("Program {LEVERAGE_DELEGATE_PROGRAM_ID} invoke [1]"),
        format!("Program data: {}", STANDARD.encode(&raw)),
        format!("Program {LEVERAGE_DELEGATE_PROGRAM_ID} success"),
    ];
    let output = decoder.decode_program_data_logs(&context(), &logs, &[5]);
    assert!(output.diagnostics.is_empty());
    assert_eq!(output.events.len(), 1);
    assert_eq!(output.events[0].status, EventDecodeStatus::Decoded);
    assert_eq!(
        output.events[0].event_name.as_deref(),
        Some("OrderProtocolFeePaid")
    );
    assert_eq!(output.events[0].raw_event, raw);
}

#[test]
fn canonical_payload_hash_is_deterministic_and_transport_independent() {
    let decoder = decoder();
    let cpi = event_data(&decoder, "HlpOpened");
    let from_cpi = decoder
        .decode_event_cpi_instruction(&context(), DUSK_PROGRAM_ID, vec![0], 0, &cpi)
        .unwrap();
    let logs = vec![
        format!("Program {DUSK_PROGRAM_ID} invoke [1]"),
        format!("Program data: {}", STANDARD.encode(&cpi[8..])),
        format!("Program {DUSK_PROGRAM_ID} success"),
    ];
    let from_log = decoder.decode_program_data_logs(&context(), &logs, &[0]);
    assert_eq!(
        from_cpi.observation.payload_hash,
        from_log.events[0].observation.payload_hash
    );
    assert_eq!(from_cpi.raw_event, from_log.events[0].raw_event);
}

#[test]
fn instruction_envelopes_distinguish_event_cpi_unknown_and_short_data() {
    let decoder = decoder();
    let event = event_data(&decoder, "HlpClosed");
    assert_eq!(
        decoder
            .decode_instruction(DUSK_PROGRAM_ID, &event)
            .unwrap()
            .status,
        InstructionDecodeStatus::AnchorEventCpi
    );
    assert_eq!(
        decoder
            .decode_instruction(DUSK_PROGRAM_ID, &[255; 8])
            .unwrap()
            .status,
        InstructionDecodeStatus::UnknownDiscriminator
    );
    assert_eq!(
        decoder
            .decode_instruction(DUSK_PROGRAM_ID, &[1, 2, 3])
            .unwrap()
            .status,
        InstructionDecodeStatus::MissingDiscriminator
    );

    let (known_discriminator, _) = decoder
        .dusk
        .instructions
        .iter()
        .find(|(_, descriptor)| descriptor.name == "add_leverage_margin")
        .unwrap();
    let malformed = decoder
        .decode_instruction(DUSK_PROGRAM_ID, known_discriminator)
        .unwrap();
    assert_eq!(
        malformed.status,
        InstructionDecodeStatus::MalformedKnownArguments
    );
    assert_eq!(
        malformed.instruction_name.as_deref(),
        Some("add_leverage_margin")
    );
    assert!(
        malformed
            .decode_error
            .as_deref()
            .unwrap()
            .contains("truncated")
    );
    assert_eq!(malformed.raw_instruction, known_discriminator);
}

#[test]
fn registry_classifies_every_pinned_account_declaration() {
    let decoder = decoder();
    let dusk: BTreeSet<_> = decoder
        .account_names(PinnedProgram::Dusk)
        .into_iter()
        .collect();
    let delegate: BTreeSet<_> = decoder
        .account_names(PinnedProgram::LeverageDelegate)
        .into_iter()
        .collect();
    assert_eq!(dusk, DUSK_ACCOUNTS.into_iter().collect());
    assert_eq!(delegate, DELEGATE_ACCOUNTS.into_iter().collect());
    assert_eq!(decoder.dusk.accounts.len(), 15);
    assert_eq!(decoder.delegate.accounts.len(), 12);

    let mut idl: Value = serde_json::from_slice(DUSK_IDL).unwrap();
    idl["accounts"][0]["discriminator"][0] = json!(0);
    let tampered = serde_json::to_vec(&idl).unwrap();
    assert!(matches!(
        ProgramRegistry::from_bytes(&tampered, DUSK_PROGRAM_ID),
        Err(DecoderError::InvalidIdl(message)) if message.contains("account") && message.contains("discriminator")
    ));
}

#[test]
fn all_pinned_account_declarations_decode_and_project_deterministically() {
    let decoder = decoder();
    for (program, names) in [
        (PinnedProgram::Dusk, DUSK_ACCOUNTS.as_slice()),
        (
            PinnedProgram::LeverageDelegate,
            DELEGATE_ACCOUNTS.as_slice(),
        ),
    ] {
        for name in names {
            let data = account_data(&decoder, program, name);
            let decoded = decoder
                .decode_account(&account_context(), program.program_id(), &data)
                .unwrap();
            assert_eq!(decoded.status, AccountDecodeStatus::Decoded, "{name}");
            assert_eq!(decoded.account_name.as_deref(), Some(*name));
            assert!(decoded.decoded_fields.is_some(), "{name}");
            assert!(decoded.projection_error.is_none(), "{name}");
            assert_eq!(decoded.raw_account, data, "{name}");
            assert_eq!(decoded.allocation_padding_bytes, 0, "{name}");
            assert_eq!(
                decoded.freshness.identity.program_id,
                program.program_id(),
                "{name}"
            );
            decoded.freshness.validate().unwrap();
            let expected_scope =
                if program == PinnedProgram::LeverageDelegate && *name != "LeverageOrder" {
                    AccountLayoutScope::ReferencedExternalLayout
                } else {
                    AccountLayoutScope::ExpectedProgramOwned
                };
            assert_eq!(decoded.layout_scope, Some(expected_scope), "{name}");
            if expected_scope == AccountLayoutScope::ReferencedExternalLayout {
                assert_eq!(decoded.projections, AccountProjections::default(), "{name}");
            }
        }
    }
}

#[test]
fn leverage_order_projections_keep_historical_and_ema_triggers_distinct() {
    let address = DUSK_PROGRAM_ID;
    let common = serde_json::json!({
        "owner": address, "market": address, "position": address,
        "order_id": "1", "kind": "1", "staged_owner_token_account": address,
        "staged_output_mint": address, "staged_output_amount": "0"
    });
    // The pinned EMA trigger is stored at 1e18; its NAD view is floored.
    for (trigger, stored, minimum) in [
        ("trigger_closeout_price_nad", "1000000000", None),
        ("trigger_price_e18", "1000000000000000000", Some("0")),
        ("trigger_price_e18", "1000000000999999999", Some("50")),
    ] {
        let mut fields = common.clone();
        fields[trigger] = serde_json::json!(stored);
        if let Some(value) = minimum {
            fields["min_owner_payout"] = serde_json::json!(value);
        } else {
            fields["staged_margin"] = serde_json::json!("0");
        }
        let result =
            projections::build_product_projections("LeverageOrder", address, &fields).unwrap();
        let portfolio = serde_json::to_value(result.portfolio.unwrap()).unwrap();
        let keeper = serde_json::to_value(&result.keeper_discovery[0]).unwrap();
        for projection in [portfolio, keeper] {
            assert_eq!(projection[trigger], stored);
            assert_eq!(projection["min_owner_payout"].as_str(), minimum);
            assert_eq!(
                projection.get("trigger_closeout_price_nad").is_some(),
                minimum.is_none()
            );
            if minimum.is_some() {
                assert_eq!(projection["trigger_price_nad"], "1000000000");
            } else {
                assert!(projection.get("trigger_price_nad").is_none());
                assert!(projection.get("trigger_price_e18").is_none());
            }
        }
    }
}

#[test]
fn shared_account_discriminators_never_override_runtime_owner_identity() {
    let decoder = decoder();
    let dusk_data = account_data(&decoder, PinnedProgram::Dusk, "Market");
    let delegate_data = account_data(&decoder, PinnedProgram::LeverageDelegate, "Market");
    assert_eq!(dusk_data, delegate_data);

    let dusk = decoder
        .decode_account(&account_context(), DUSK_PROGRAM_ID, &dusk_data)
        .unwrap();
    let delegate = decoder
        .decode_account(
            &account_context(),
            LEVERAGE_DELEGATE_PROGRAM_ID,
            &delegate_data,
        )
        .unwrap();
    assert_eq!(dusk.account_name.as_deref(), Some("Market"));
    assert_eq!(delegate.account_name.as_deref(), Some("Market"));
    assert_eq!(dusk.freshness.data_hash, delegate.freshness.data_hash);
    assert_ne!(
        dusk.freshness.identity.program_id,
        delegate.freshness.identity.program_id
    );
    assert_ne!(
        dusk.freshness.identity.idl_hash,
        delegate.freshness.identity.idl_hash
    );
}

#[test]
fn account_allocation_padding_is_explicit_and_nonzero_trailing_data_is_malformed() {
    let decoder = decoder();
    let mut padded = account_data(&decoder, PinnedProgram::Dusk, "Market");
    padded.extend_from_slice(&[0; 32]);
    let decoded = decoder
        .decode_account(&account_context(), DUSK_PROGRAM_ID, &padded)
        .unwrap();
    assert_eq!(decoded.status, AccountDecodeStatus::Decoded);
    assert_eq!(decoded.allocation_padding_bytes, 32);
    assert_eq!(decoded.raw_account, padded);

    let mut ambiguous = account_data(&decoder, PinnedProgram::Dusk, "Market");
    ambiguous.extend_from_slice(&[0, 0, 7]);
    let decoded = decoder
        .decode_account(&account_context(), DUSK_PROGRAM_ID, &ambiguous)
        .unwrap();
    assert_eq!(decoded.status, AccountDecodeStatus::MalformedKnownPayload);
    assert!(
        decoded
            .decode_error
            .as_deref()
            .unwrap()
            .contains("non-zero trailing byte")
    );
    assert_eq!(decoded.raw_account, ambiguous);
}

#[test]
fn unknown_missing_and_truncated_accounts_preserve_raw_data_and_freshness() {
    let decoder = decoder();
    let mut unknown = vec![255; 8];
    unknown.extend_from_slice(&[4, 5, 6]);
    let decoded = decoder
        .decode_account(&account_context(), DUSK_PROGRAM_ID, &unknown)
        .unwrap();
    assert_eq!(decoded.status, AccountDecodeStatus::UnknownDiscriminator);
    assert_eq!(decoded.raw_account, unknown);
    assert_eq!(decoded.payload, vec![4, 5, 6]);
    decoded.freshness.validate().unwrap();

    let short = vec![1, 2, 3];
    let decoded = decoder
        .decode_account(&account_context(), DUSK_PROGRAM_ID, &short)
        .unwrap();
    assert_eq!(decoded.status, AccountDecodeStatus::MissingDiscriminator);
    assert_eq!(decoded.raw_account, short);

    let known = account_data(&decoder, PinnedProgram::Dusk, "BorrowPosition");
    let truncated = known[..12].to_vec();
    let decoded = decoder
        .decode_account(&account_context(), DUSK_PROGRAM_ID, &truncated)
        .unwrap();
    assert_eq!(decoded.status, AccountDecodeStatus::MalformedKnownPayload);
    assert_eq!(decoded.account_name.as_deref(), Some("BorrowPosition"));
    assert_eq!(decoded.raw_account, truncated);
    assert!(
        decoded
            .decode_error
            .as_deref()
            .unwrap()
            .contains("truncated")
    );
}

#[test]
fn market_and_keeper_projections_cover_curve_and_all_protocol_auction_lanes() {
    let decoder = decoder();
    let data = account_data(&decoder, PinnedProgram::Dusk, "Market");
    let decoded = decoder
        .decode_account(&account_context(), DUSK_PROGRAM_ID, &data)
        .unwrap();
    let market = decoded.projections.market.as_ref().unwrap();
    assert_eq!(market.amm_kind, AmmKind::ConstantProduct);
    assert_eq!(market.auction_lanes.len(), 8);
    // The pinned layout carries only continuous auction state.
    for lane in &market.auction_lanes {
        assert!(lane.continuous.is_some());
        assert!(lane.reference_market.is_none());
        assert!(lane.epoch_start_slot.is_none());
    }
    assert_eq!(decoded.projections.keeper_discovery.len(), 8);
    assert_eq!(market.base.live_reserve.as_str(), "0");
    let active = serde_json::to_value(market).unwrap();
    assert_eq!(active["version"], PINNED_MARKET_LAYOUT_VERSION);
    assert!(active["base"].get("interest_vault").is_none());
    assert!(active["quote"].get("interest_vault").is_none());
    assert_eq!(market.params_hash_hex, format!("0x{}", "00".repeat(32)));
    assert_eq!(active["center_price_nad"], "0");
    assert_eq!(active["center_price_e18"], "0");
    assert_eq!(active["outflow"]["sides"].as_array().unwrap().len(), 2);

    let mut fields = decoded.decoded_fields.unwrap();
    // Concentrated means amplification above one NAD; 2.0x here.
    fields["config"]["amm"]["peak_amplification_nad"] = json!("2000000000");
    let concentrated = projections::build_product_projections(
        "Market",
        &account_context().account_pubkey,
        &fields,
    )
    .unwrap();
    let market = concentrated.market.unwrap();
    assert_eq!(market.amm_kind, AmmKind::ConstantProduct);
    assert_eq!(market.configured_amm_kind, AmmKind::Concentrated);

    fields["amm"]["concentrated_curve_cache"]["peak_amplification_nad"] = json!("2000000000");
    let concentrated = projections::build_product_projections(
        "Market",
        &account_context().account_pubkey,
        &fields,
    )
    .unwrap();
    assert_eq!(concentrated.market.unwrap().amm_kind, AmmKind::Concentrated);
}

#[test]
fn portfolio_and_keeper_projection_values_remain_lossless_and_semantically_bounded() {
    let decoder = decoder();
    let data = account_data(&decoder, PinnedProgram::Dusk, "BorrowPosition");
    let decoded = decoder
        .decode_account(&account_context(), DUSK_PROGRAM_ID, &data)
        .unwrap();
    let mut fields = decoded.decoded_fields.unwrap();
    fields["fixed_base_shares"] = json!(u128::MAX.to_string());
    fields["auction_debt_asset"] = json!("9");
    let projected = projections::build_product_projections(
        "BorrowPosition",
        &account_context().account_pubkey,
        &fields,
    )
    .unwrap();
    let PortfolioProjection::BorrowPosition(portfolio) = projected.portfolio.unwrap() else {
        panic!("expected borrow portfolio projection");
    };
    assert_eq!(portfolio.fixed_base_shares.as_str(), u128::MAX.to_string());
    let KeeperDiscoveryProjection::BorrowLiquidation(keeper) = &projected.keeper_discovery[0]
    else {
        panic!("expected borrow liquidation discovery projection");
    };
    assert_eq!(keeper.auction_debt_asset, AssetSide::Unknown(9));
    // The pinned BorrowPosition stores no auction start or floor price, so
    // the projection omits them instead of reporting zero.
    assert!(fields.get("auction_start_price_nad").is_none());
    assert!(fields.get("auction_floor_price_nad").is_none());
    assert_eq!(keeper.auction_start_price_nad, None);
    assert_eq!(keeper.auction_floor_price_nad, None);
    let serialized = serde_json::to_value(&projected.keeper_discovery[0]).unwrap();
    assert!(serialized.get("auction_start_price_nad").is_none());
    assert!(serialized.get("auction_floor_price_nad").is_none());
    assert_eq!(serialized["auction_start_time"], "0");
}

#[test]
fn account_context_rejects_identity_and_freshness_ambiguity() {
    let decoder = decoder();
    let data = account_data(&decoder, PinnedProgram::Dusk, "YieldAccount");
    let mut invalid = account_context();
    invalid.account_pubkey = "not-a-pubkey".to_owned();
    assert!(matches!(
        decoder.decode_account(&invalid, DUSK_PROGRAM_ID, &data),
        Err(DecoderError::InvalidAccountContext(_))
    ));
    let mut invalid = account_context();
    invalid.source.clear();
    assert!(matches!(
        decoder.decode_account(&invalid, DUSK_PROGRAM_ID, &data),
        Err(DecoderError::InvalidAccountContext(_))
    ));
    assert!(matches!(
        decoder.decode_account(
            &account_context(),
            "11111111111111111111111111111111",
            &data
        ),
        Err(DecoderError::UnpinnedProgram(_))
    ));
}

/// Candidate bytes are decoded in an isolated registry. They are never tagged
/// with the active deployment identity or written to its projection namespace.
#[test]
fn oracle_candidate_matches_sdk_wire_bytes_without_promoting_the_pin() {
    let idl: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../protocol/candidates/next-2026-10-31-8fadcc31/idl/dusk.json"
    )))
    .unwrap();
    let golden: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../protocol/candidates/next-2026-10-31-8fadcc31/fixtures/oracle-wire.json"
    )))
    .unwrap();
    let candidate_program_id = idl["address"].as_str().unwrap();
    assert_ne!(candidate_program_id, DUSK_PROGRAM_ID);
    ProgramRegistry::from_bytes(&serde_json::to_vec(&idl).unwrap(), candidate_program_id).unwrap();
    let registry = TypeRegistry::from_idl(&idl).unwrap();
    let decode_hex = |text: &str| -> Vec<u8> {
        text.as_bytes()
            .chunks_exact(2)
            .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
            .collect()
    };
    let update = decode_hex(golden["updateHex"].as_str().unwrap());
    let decoded = registry
        .decode_named_type("MarketParameterUpdate", &update, DecodeLimits::default())
        .unwrap();
    assert_eq!(decoded["variant"], "Oracle");
    let policy = &decoded["fields"][0];
    assert_eq!(policy["lambda_bps"], "3500");
    assert_eq!(policy["max_age_slots"], "18446744073709551615");
    assert_eq!(policy["base_feed_id"], format!("0x{}", "01".repeat(32)));
    let market_bytes = decode_hex(golden["marketHex"].as_str().unwrap());
    assert_eq!(
        &market_bytes[..8],
        &anchor_discriminator("account", "Market")
    );
    let (market, padding) = registry
        .decode_named_account_type("Market", &market_bytes[8..], DecodeLimits::default())
        .unwrap();
    assert_eq!(padding, 0);
    assert_eq!(market["version"], "7");
    assert_eq!(&market["oracle"]["policy"], policy);
    assert_eq!(market["parameter_revisions"].as_array().unwrap().len(), 8);
    assert!(
        registry
            .decode_named_type(
                "MarketParameterUpdate",
                &update[..update.len() - 1],
                DecodeLimits::default()
            )
            .is_err()
    );
    assert_active_pin_is_the_vendored_lock("next-2026-10-31-8fadcc31");
}

/// The compiled revision is the vendored lock's, never an archived or
/// candidate revision under test.
fn assert_active_pin_is_the_vendored_lock(other_revision: &str) {
    assert_eq!(
        crate::vendored_protocol_lock()["revision"],
        crate::PROTOCOL_REVISION
    );
    assert_ne!(crate::PROTOCOL_REVISION, other_revision);
}

/// An archived layout still decodes under its own IDL, but the active
/// projection contract refuses it instead of inventing the e18 prices and
/// breaker state that layout never stored.
#[test]
fn layout16_market_decodes_under_its_own_idl_but_never_projects_as_the_active_layout() {
    let idl = include_bytes!(
        "../../../../../protocol/candidates/devnet-2026-11-14-main-grid/idl/dusk.json"
    );
    let registry = archived_registry(idl);
    let bytes = include_bytes!("../../../../../api/src/tests/fixtures/market-layout16.bin");
    let (fields, padding) = registry
        .types
        .decode_named_account_type("Market", &bytes[8..], DecodeLimits::default())
        .unwrap();
    assert_eq!(padding, 0);
    assert_eq!(fields["version"], "16");
    assert!(
        fields["amm"]
            .get("hlp_funding_base_pricing_offset_nad")
            .is_none()
    );
    assert!(fields["amm"].get("center_price_nad").is_some());
    let error =
        projections::build_product_projections("Market", DUSK_PROGRAM_ID, &fields).unwrap_err();
    assert!(error.contains("is missing"), "{error}");
}

const ACCRUED_INTEREST_CANDIDATE_IDL: &[u8] = include_bytes!(
    "../../../../../protocol/candidates/next-2026-11-15-accrued-interest/idl/dusk.json"
);
const ACCRUED_INTEREST_CANDIDATE_MANIFEST: &str = include_str!(
    "../../../../../protocol/candidates/next-2026-11-15-accrued-interest/candidate.json"
);

fn accrued_interest_registry() -> ProgramRegistry {
    archived_registry(ACCRUED_INTEREST_CANDIDATE_IDL)
}

fn candidate_decode(registry: &ProgramRegistry, name: &str, bytes: &[u8]) -> Value {
    registry
        .types
        .decode_named_type(name, bytes, DecodeLimits::default())
        .unwrap()
}

/// Accounts whose pinned projection reads state the pre-e18 layouts never
/// stored (e18 prices, the outflow breaker, parked payouts, guardians).
const ACCOUNTS_REFUSED_FROM_PRE_E18_LAYOUTS: [&str; 3] =
    ["FutarchyAuthority", "LeveragePosition", "Market"];

/// The layout-19 candidate keeps the retired program's address and its own
/// IDL hash: it decodes in its own registry and never under the active pin.
#[test]
fn accrued_interest_candidate_interface_drops_books_epochs_and_interest_vaults() {
    let manifest: Value = serde_json::from_str(ACCRUED_INTEREST_CANDIDATE_MANIFEST).unwrap();
    assert_eq!(manifest["revision"], "next-2026-11-15-accrued-interest");
    assert_eq!(manifest["marketLayoutVersion"], 19);
    assert_eq!(
        manifest["programs"][0]["idl"]["sha256"],
        crate::sha256_hex(ACCRUED_INTEREST_CANDIDATE_IDL)
    );
    assert_ne!(
        manifest["programs"][0]["idl"]["sha256"],
        crate::DUSK_IDL_RAW_SHA256
    );
    assert_active_pin_is_the_vendored_lock("next-2026-11-15-accrued-interest");

    let registry = accrued_interest_registry();
    let events: BTreeSet<&str> = registry
        .events
        .values()
        .map(|event| event.name.as_str())
        .collect();
    let expected_events: BTreeSet<&str> = DUSK_EVENTS
        .into_iter()
        .filter(|name| !EVENTS_ADDED_SINCE_PREVIOUS_PIN.contains(name))
        .chain(EVENTS_REMOVED_SINCE_PREVIOUS_PIN)
        .collect();
    assert_eq!(events, expected_events);
    let accounts: BTreeSet<&str> = registry
        .accounts
        .values()
        .map(|account| account.name.as_str())
        .collect();
    let expected_accounts: BTreeSet<&str> = DUSK_ACCOUNTS
        .into_iter()
        .filter(|name| *name != "IncomeEpoch")
        .collect();
    assert_eq!(accounts, expected_accounts);
    let instructions: BTreeSet<&str> = registry
        .instructions
        .values()
        .map(|instruction| instruction.name.as_str())
        .collect();
    assert_eq!(instructions.len(), 76);
    for removed in ["checkpoint_income", "fund_interest", "roll_income_epoch"] {
        assert!(!instructions.contains(removed), "{removed}");
    }

    for event in registry.events.values() {
        let bytes = zero_named_type(&registry.types, &event.name);
        candidate_decode(&registry, &event.name, &bytes);
    }
    for account in registry.accounts.values() {
        let bytes = zero_named_type(&registry.types, &account.name);
        let (mut fields, padding) = registry
            .types
            .decode_named_account_type(&account.name, &bytes, DecodeLimits::default())
            .unwrap();
        assert_eq!(padding, 0, "{}", account.name);
        if account.name == "Market" {
            fields["version"] = serde_json::json!("19");
        }
        let projected =
            projections::build_product_projections(&account.name, DUSK_PROGRAM_ID, &fields);
        if ACCOUNTS_REFUSED_FROM_PRE_E18_LAYOUTS.contains(&account.name.as_str()) {
            let error = projected.unwrap_err();
            assert!(error.contains("is missing"), "{}: {error}", account.name);
        } else {
            projected.unwrap_or_else(|error| panic!("{}: {error}", account.name));
        }
    }
}

#[test]
fn accrued_interest_candidate_market_and_yield_accounts_decode_without_income_books() {
    let registry = accrued_interest_registry();
    let market_bytes = zero_named_type(&registry.types, "Market");
    let (mut market, _) = registry
        .types
        .decode_named_account_type("Market", &market_bytes, DecodeLimits::default())
        .unwrap();
    market["version"] = serde_json::json!("19");
    assert!(market.get("income").is_none());
    for side in ["base_side", "quote_side"] {
        assert!(market[side].get("interest_vault").is_none());
        let fees = &market[side]["fees"];
        for removed in [
            "public_interest_advance",
            "interest_vault_balance",
            "interest_liability",
            "unallocated_interest_liability",
            "revenue_interest_liability",
        ] {
            assert!(fees.get(removed).is_none(), "{side}.fees.{removed}");
        }
        let ledger = fees["ledger"].as_object().unwrap();
        assert_eq!(
            ledger.keys().map(String::as_str).collect::<BTreeSet<_>>(),
            [
                "credited",
                "deficit",
                "funding_recognized",
                "operator_claimable",
                "operator_fraction_q64",
                "protocol_fraction_q64",
                "protocol_pending",
                "protocol_unpaid",
                "public_recognized",
            ]
            .into_iter()
            .collect()
        );
    }
    // 8-byte discriminator plus the layout-19 body.
    assert_eq!(market_bytes.len() + 8, 4_478);
    for vault in ["base_hlp_vault", "quote_hlp_vault"] {
        assert!(market[vault].get("base_interest_checkpoint_q64").is_none());
        assert!(market[vault]["base_interest_growth_index_q64"].is_string());
        // A frozen vault holds its public interest for its creditors.
        assert_eq!(market[vault]["held_base_interest"], "0");
        assert_eq!(market[vault]["held_quote_interest"], "0");
    }
    // Its NAD-only market has no e18 prices or breaker state, so the pinned
    // projection refuses it rather than mixing layouts.
    let error =
        projections::build_product_projections("Market", DUSK_PROGRAM_ID, &market).unwrap_err();
    assert!(error.contains("is missing"), "{error}");

    // The archived layout-17 decoder must still reject layout-19 bytes.
    let mut account = anchor_discriminator("account", "Market").to_vec();
    account.extend_from_slice(&market_bytes);
    assert!(
        legacy_registry()
            .types
            .decode_named_account_type("Market", &account[8..], DecodeLimits::default())
            .is_err()
    );

    let yield_bytes = zero_named_type(&registry.types, "YieldAccount");
    let (mut holder, _) = registry
        .types
        .decode_named_account_type("YieldAccount", &yield_bytes, DecodeLimits::default())
        .unwrap();
    assert!(holder.get("income").is_none());
    assert!(holder.get("income_initialized").is_none());
    holder["accrued_interest_amount"] = json!(u64::MAX.to_string());
    let projection =
        projections::build_product_projections("YieldAccount", DUSK_PROGRAM_ID, &holder).unwrap();
    let PortfolioProjection::YieldAccount(portfolio) = projection.portfolio.unwrap() else {
        panic!("expected yield portfolio projection");
    };
    assert_eq!(
        portfolio.accrued_interest_amount.as_str(),
        u64::MAX.to_string()
    );

    let cohort = candidate_decode(
        &registry,
        "JuniorCohort",
        &zero_named_type(&registry.types, "JuniorCohort"),
    );
    assert!(cohort.get("income_end").is_none());
    assert_eq!(cohort["final_income"].as_array().unwrap().len(), 2);
}

#[test]
fn accrued_interest_candidate_events_and_operator_claims_decode_losslessly() {
    let registry = accrued_interest_registry();
    let market = Pubkey::new_from_array([1; 32]);
    let mint = Pubkey::new_from_array([2; 32]);

    let mut accrued = Vec::new();
    accrued.extend_from_slice(market.as_ref());
    accrued.extend_from_slice(mint.as_ref());
    accrued.push(1);
    accrued.extend_from_slice(&10_u64.to_le_bytes());
    accrued.extend_from_slice(&20_u64.to_le_bytes());
    for value in [1_u128, 2, u128::MAX, 3, 4] {
        accrued.extend_from_slice(&value.to_le_bytes());
    }
    for value in [11_u64, 22, 33, u64::MAX] {
        accrued.extend_from_slice(&value.to_le_bytes());
    }
    let decoded = candidate_decode(&registry, "BorrowInterestAccrued", &accrued);
    assert_eq!(decoded["asset_side"], "1");
    assert_eq!(decoded["credit_interest"], u128::MAX.to_string());
    assert_eq!(decoded["protocol_credit"], "11");
    assert_eq!(decoded["operator_credit"], "22");
    assert_eq!(decoded["lp_credit"], "33");
    assert_eq!(decoded["vault_netted"], u64::MAX.to_string());

    let mut claimed = Vec::new();
    for key in [
        market,
        Pubkey::new_from_array([3; 32]),
        Pubkey::new_from_array([4; 32]),
        mint,
    ] {
        claimed.extend_from_slice(key.as_ref());
    }
    claimed.push(2);
    claimed.extend_from_slice(Pubkey::new_from_array([5; 32]).as_ref());
    for value in [5_u64, 7, 9, 11] {
        claimed.extend_from_slice(&value.to_le_bytes());
    }
    claimed.extend_from_slice(&zero_named_type(&registry.types, "MarketEventMetadata"));
    let decoded = candidate_decode(&registry, "YieldClaimed", &claimed);
    assert_eq!(decoded["token_kind"], "2");
    assert_eq!(decoded["swap_fee_amount"], "5");
    assert_eq!(decoded["interest_amount"], "7");
    assert_eq!(decoded["interest_remaining"], "9");
    assert_eq!(decoded["recipient_credit"], "11");

    for name in ["BorrowInterestPaid", "ReferralInterestAccrued"] {
        let decoded = candidate_decode(&registry, name, &zero_named_type(&registry.types, name));
        assert!(decoded.get("interest_vault_credit").is_none(), "{name}");
        assert_eq!(decoded["interest_paid"], "0", "{name}");
    }

    let mut operator = Vec::new();
    operator.extend_from_slice(market.as_ref());
    operator.extend_from_slice(Pubkey::new_from_array([6; 32]).as_ref());
    operator.extend_from_slice(&3_u64.to_le_bytes());
    operator.extend_from_slice(&(u128::from(u64::MAX) + 1).to_le_bytes());
    operator.extend_from_slice(&u128::MAX.to_le_bytes());
    operator.extend_from_slice(&[1, 254]);
    let (decoded, padding) = registry
        .types
        .decode_named_account_type("OperatorRevenueAccount", &operator, DecodeLimits::default())
        .unwrap();
    assert_eq!(padding, 0);
    assert_eq!(
        decoded["claimable"],
        json!([
            (u128::from(u64::MAX) + 1).to_string(),
            u128::MAX.to_string()
        ])
    );
    assert_eq!(decoded["sealed"], true);
    assert_eq!(decoded["bump"], "254");
}

fn event_cpi_prefix(decoder: &PinnedIdlDecoder, name: &str) -> Vec<u8> {
    let (discriminator, _) = decoder
        .registry(PinnedProgram::Dusk)
        .events
        .iter()
        .find(|(_, descriptor)| descriptor.name == name)
        .unwrap();
    let mut data = ANCHOR_EVENT_CPI_TAG.to_vec();
    data.extend_from_slice(discriminator);
    data
}

fn decode_live_event(decoder: &PinnedIdlDecoder, data: &[u8]) -> Value {
    let decoded = decoder
        .decode_event_cpi_instruction(&context(), DUSK_PROGRAM_ID, vec![4, 0], 0, data)
        .unwrap();
    assert_eq!(
        decoded.status,
        EventDecodeStatus::Decoded,
        "{:?}",
        decoded.decode_error
    );
    decoded.decoded_fields.unwrap()
}

/// The pinned `BorrowInterestAccrued` credits are u128: one accrual can
/// recognize more than `u64::MAX` atoms. Every value decodes exactly through
/// the live decoder, and the previous pin's u64 layout rejects the longer
/// payload instead of misreading it.
#[test]
fn widened_interest_credits_decode_exactly_and_never_under_the_u64_pin() {
    const CREDITS: [&str; 4] = [
        "protocol_credit",
        "operator_credit",
        "lp_credit",
        "vault_netted",
    ];
    let decoder = decoder();
    let previous = previous_pin_registry();
    for (types, width) in [
        (&decoder.registry(PinnedProgram::Dusk).types, "u128"),
        (&previous.types, "u64"),
    ] {
        let fields = types.definition("BorrowInterestAccrued").unwrap()["type"]["fields"]
            .as_array()
            .unwrap()
            .clone();
        for credit in CREDITS {
            let field = fields.iter().find(|field| field["name"] == credit).unwrap();
            assert_eq!(field["type"], width, "{credit}");
        }
    }

    let above = u128::from(u64::MAX) + 1;
    let credits = [above, 3 * above + 7, u128::MAX, 0];
    let mut accrued = Vec::new();
    accrued.extend_from_slice(Pubkey::new_from_array([1; 32]).as_ref());
    accrued.extend_from_slice(Pubkey::new_from_array([2; 32]).as_ref());
    accrued.push(0);
    accrued.extend_from_slice(&10_u64.to_le_bytes());
    accrued.extend_from_slice(&20_u64.to_le_bytes());
    for value in [1_u128, 2, 3, 4, 5].into_iter().chain(credits) {
        accrued.extend_from_slice(&value.to_le_bytes());
    }

    let mut data = event_cpi_prefix(&decoder, "BorrowInterestAccrued");
    data.extend_from_slice(&accrued);
    let decoded = decode_live_event(&decoder, &data);
    for (name, value) in CREDITS.into_iter().zip(credits) {
        assert_eq!(decoded[name], value.to_string(), "{name}");
    }
    assert_eq!(decoded["hlp_interest"], "5");

    let error = previous
        .types
        .decode_named_type("BorrowInterestAccrued", &accrued, DecodeLimits::default())
        .unwrap_err();
    assert!(error.contains("trailing bytes"), "{error}");
}

#[test]
fn e18_market_prices_project_exactly_with_floored_nad_views() {
    let decoder = decoder();
    let types = &decoder.registry(PinnedProgram::Dusk).types;
    let mut data = account_data(&decoder, PinnedProgram::Dusk, "Market");
    let prices: [(&str, &[&str], u128); 4] = [
        (
            "center_price",
            &["amm", "center_price_e18"],
            1_234_567_890_987_654_321,
        ),
        // Below one NAD: the NAD view floors to zero, the e18 value survives.
        ("price_ema", &["amm", "price_ema_e18"], 999_999_999),
        (
            "last_trade_price",
            &["amm", "last_trade_price_e18"],
            u128::MAX,
        ),
        (
            "last_marginal_observation",
            &["last_marginal_observation_e18"],
            7 * E18_UNITS_PER_NAD,
        ),
    ];
    for (_, path, value) in prices {
        write_account_field(&mut data, types, "Market", path, &value.to_le_bytes());
    }
    let decoded = decoder
        .decode_account(&account_context(), DUSK_PROGRAM_ID, &data)
        .unwrap();
    assert_eq!(decoded.status, AccountDecodeStatus::Decoded);
    assert_eq!(decoded.projection_error, None);
    let fields = decoded.decoded_fields.as_ref().unwrap();
    assert_eq!(
        fields["amm"]["center_price_e18"], "1234567890987654321",
        "the bytes land in the IDL field the projection reads"
    );
    let market = serde_json::to_value(decoded.projections.market.unwrap()).unwrap();
    for (name, _, e18) in prices {
        assert_eq!(market[format!("{name}_e18")], e18.to_string(), "{name}");
        assert_eq!(
            market[format!("{name}_nad")],
            nad_from_e18(e18).to_string(),
            "{name}"
        );
    }
    assert_eq!(market["center_price_nad"], "1234567890");
    assert_eq!(market["price_ema_nad"], "0");
    assert_eq!(market["price_ema_e18"], "999999999");
    assert_eq!(
        market["last_trade_price_nad"],
        (u128::MAX / 1_000_000_000).to_string()
    );
    assert_eq!(market["last_marginal_observation_nad"], "7");
}

#[test]
fn market_outflow_breaker_and_parked_payout_liability_project() {
    let decoder = decoder();
    let types = &decoder.registry(PinnedProgram::Dusk).types;
    let mut data = account_data(&decoder, PinnedProgram::Dusk, "Market");
    for (side, liability) in [("base_side", 41_u64), ("quote_side", u64::MAX)] {
        write_account_field(
            &mut data,
            types,
            "Market",
            &[side, "reserves", "parked_payout_liability"],
            &liability.to_le_bytes(),
        );
    }
    let mut outflow = vec![1];
    outflow.extend_from_slice(&2_500_u16.to_le_bytes());
    outflow.extend_from_slice(&123_456_789_u64.to_le_bytes());
    for side in 0..2_u8 {
        for meter in 0..2_u8 {
            let index = u128::from(side * 2 + meter);
            outflow.extend_from_slice(&(u128::from(u64::MAX) + 1 + index).to_le_bytes());
            outflow.extend_from_slice(&(1_000 * (index + 1)).to_le_bytes());
            outflow.extend_from_slice(&(500 + u64::from(side * 2 + meter)).to_le_bytes());
        }
        for vault in 1..=3_u64 {
            outflow.extend_from_slice(&(100 * u64::from(side) + vault).to_le_bytes());
        }
        outflow.extend_from_slice(&[0x20 + side; 32]);
        outflow.extend_from_slice(&(7_000 + u64::from(side)).to_le_bytes());
    }
    assert_eq!(outflow.len(), zero_named_type(types, "OutflowState").len());
    write_account_field(&mut data, types, "Market", &["outflow"], &outflow);

    let decoded = decoder
        .decode_account(&account_context(), DUSK_PROGRAM_ID, &data)
        .unwrap();
    assert_eq!(decoded.status, AccountDecodeStatus::Decoded);
    assert_eq!(decoded.projection_error, None);
    let market = decoded.projections.market.unwrap();
    assert_eq!(market.base.parked_payout_liability.as_str(), "41");
    assert_eq!(
        market.quote.parked_payout_liability.as_str(),
        u64::MAX.to_string()
    );
    let outflow = serde_json::to_value(&market.outflow).unwrap();
    assert_eq!(outflow["withdrawals_paused"], true);
    assert_eq!(outflow["cap_bps"], 2_500);
    assert_eq!(outflow["last_slot"], "123456789");
    let sides = outflow["sides"].as_array().unwrap();
    assert_eq!(sides.len(), 2);
    for (side, projected) in sides.iter().enumerate() {
        let meters = projected["meters"].as_array().unwrap();
        assert_eq!(meters.len(), 2);
        for (meter, projected) in meters.iter().enumerate() {
            let index = (side * 2 + meter) as u128;
            assert_eq!(
                projected["level_nad"],
                (u128::from(u64::MAX) + 1 + index).to_string()
            );
            assert_eq!(projected["floor_nad"], (1_000 * (index + 1)).to_string());
            assert_eq!(projected["floor_init_slot"], (500 + index).to_string());
        }
        assert_eq!(
            projected["observed"],
            json!([1_usize, 2, 3].map(|vault| (100 * side + vault).to_string()))
        );
        assert_eq!(
            projected["leverage_vault"],
            Pubkey::new_from_array([0x20 + side as u8; 32]).to_string()
        );
        assert_eq!(projected["operator_cap"], (7_000 + side).to_string());
    }
}

#[test]
fn leverage_position_parked_payout_projects_to_portfolio_and_keeper() {
    let decoder = decoder();
    let types = &decoder.registry(PinnedProgram::Dusk).types;
    let mut data = account_data(&decoder, PinnedProgram::Dusk, "LeveragePosition");
    write_account_field(
        &mut data,
        types,
        "LeveragePosition",
        &["collateral_amount"],
        &5_u64.to_le_bytes(),
    );
    write_account_field(
        &mut data,
        types,
        "LeveragePosition",
        &["parked_payout"],
        &123_456_789_012_u64.to_le_bytes(),
    );
    let decoded = decoder
        .decode_account(&account_context(), DUSK_PROGRAM_ID, &data)
        .unwrap();
    assert_eq!(decoded.projection_error, None);
    let Some(PortfolioProjection::LeveragePosition(portfolio)) = &decoded.projections.portfolio
    else {
        panic!("expected leverage portfolio projection");
    };
    assert_eq!(portfolio.parked_payout.as_str(), "123456789012");
    assert_eq!(portfolio.collateral_amount.as_str(), "5");
    assert_eq!(portfolio.margin_amount.as_str(), "0");
    let KeeperDiscoveryProjection::LeverageLiquidation(keeper) =
        &decoded.projections.keeper_discovery[0]
    else {
        panic!("expected leverage liquidation discovery projection");
    };
    assert_eq!(keeper.parked_payout.as_str(), "123456789012");
}

#[test]
fn futarchy_authority_projects_member_guardians_in_slot_order_and_outflow_cap() {
    let decoder = decoder();
    let types = &decoder.registry(PinnedProgram::Dusk).types;
    let mut data = account_data(&decoder, PinnedProgram::Dusk, "FutarchyAuthority");
    let first = Pubkey::new_from_array([7; 32]);
    let second = Pubkey::new_from_array([3; 32]);
    let mut keys = Vec::new();
    for key in [
        first,
        Pubkey::default(),
        second,
        Pubkey::default(),
        Pubkey::default(),
    ] {
        keys.extend_from_slice(key.as_ref());
    }
    write_account_field(
        &mut data,
        types,
        "FutarchyAuthority",
        &["guardians", "keys"],
        &keys,
    );
    write_account_field(
        &mut data,
        types,
        "FutarchyAuthority",
        &["outflow_cap_bps"],
        &1_500_u16.to_le_bytes(),
    );
    let decoded = decoder
        .decode_account(&account_context(), DUSK_PROGRAM_ID, &data)
        .unwrap();
    assert_eq!(decoded.projection_error, None);
    let discovery = &decoded.projections.keeper_discovery;
    assert_eq!(discovery.len(), 3);
    let Some(KeeperDiscoveryProjection::ProtocolOutflowConfig(config)) = discovery.last() else {
        panic!("expected protocol outflow configuration");
    };
    assert_eq!(config.authority_account, account_context().account_pubkey);
    assert_eq!(
        config.guardians,
        vec![first.to_string(), second.to_string()]
    );
    assert_eq!(config.outflow_cap_bps, 1_500);

    // An authority with no guardians projects an empty list, not default keys.
    let empty = decoder
        .decode_account(
            &account_context(),
            DUSK_PROGRAM_ID,
            &account_data(&decoder, PinnedProgram::Dusk, "FutarchyAuthority"),
        )
        .unwrap();
    let Some(KeeperDiscoveryProjection::ProtocolOutflowConfig(config)) =
        empty.projections.keeper_discovery.last()
    else {
        panic!("expected protocol outflow configuration");
    };
    assert!(config.guardians.is_empty());
}

#[test]
fn yield_accrued_interest_above_u64_projects_losslessly() {
    let decoder = decoder();
    let types = &decoder.registry(PinnedProgram::Dusk).types;
    let mut data = account_data(&decoder, PinnedProgram::Dusk, "YieldAccount");
    let accrued = u128::from(u64::MAX) + 5;
    write_account_field(
        &mut data,
        types,
        "YieldAccount",
        &["accrued_interest_amount"],
        &accrued.to_le_bytes(),
    );
    let decoded = decoder
        .decode_account(&account_context(), DUSK_PROGRAM_ID, &data)
        .unwrap();
    let Some(PortfolioProjection::YieldAccount(portfolio)) = decoded.projections.portfolio else {
        panic!("expected yield portfolio projection");
    };
    assert_eq!(
        portfolio.accrued_interest_amount.as_str(),
        accrued.to_string()
    );
}

#[test]
fn parked_payout_withdrawals_and_parked_leverage_closes_decode() {
    let decoder = decoder();
    let types = &decoder.registry(PinnedProgram::Dusk).types;
    let market = Pubkey::new_from_array([1; 32]);
    let position = Pubkey::new_from_array([2; 32]);
    let owner = Pubkey::new_from_array([3; 32]);
    let debt_mint = Pubkey::new_from_array([4; 32]);
    let signer = Pubkey::new_from_array([5; 32]);
    let mut metadata = Vec::new();
    metadata.extend_from_slice(signer.as_ref());
    metadata.extend_from_slice(market.as_ref());
    metadata.extend_from_slice(&99_u64.to_le_bytes());
    assert_eq!(
        metadata.len(),
        zero_named_type(types, "MarketEventMetadata").len()
    );

    let mut withdrawn = event_cpi_prefix(&decoder, "ParkedPayoutWithdrawn");
    for key in [market, position, owner, debt_mint] {
        withdrawn.extend_from_slice(key.as_ref());
    }
    withdrawn.extend_from_slice(&u64::MAX.to_le_bytes());
    withdrawn.extend_from_slice(&77_u64.to_le_bytes());
    withdrawn.push(1);
    withdrawn.extend_from_slice(&metadata);
    let decoded = decode_live_event(&decoder, &withdrawn);
    assert_eq!(
        decoded,
        json!({
            "market": market.to_string(), "position": position.to_string(),
            "owner": owner.to_string(), "debt_asset_mint": debt_mint.to_string(),
            "received": u64::MAX.to_string(), "remaining": "77", "closed": true,
            "metadata": {"signer": signer.to_string(), "market": market.to_string(), "slot": "99"}
        })
    );

    let collateral_mint = Pubkey::new_from_array([6; 32]);
    let mut payload = Vec::new();
    for key in [market, position, owner, debt_mint, collateral_mint] {
        payload.extend_from_slice(key.as_ref());
    }
    // debt_repaid, interest_paid, collateral_sold, closeout_value, residual,
    // parked
    for value in [1_u64, 2, 3, 4, 5, 6_000_000_000_000] {
        payload.extend_from_slice(&value.to_le_bytes());
    }
    payload.extend_from_slice(&zero_named_type(types, "LeverageSwapReceipt"));
    payload.extend_from_slice(&metadata);
    let mut closed = event_cpi_prefix(&decoder, "LeveragePositionClosed");
    closed.extend_from_slice(&payload);
    let decoded = decode_live_event(&decoder, &closed);
    assert_eq!(decoded["parked"], "6000000000000");
    assert_eq!(decoded["residual"], "5");
    assert_eq!(decoded["metadata"]["slot"], "99");

    // The previous pin had no parked payouts: it has no withdrawal event and
    // rejects the longer close rather than misreading it.
    let previous = previous_pin_registry();
    assert!(
        !previous
            .events
            .values()
            .any(|event| event.name == "ParkedPayoutWithdrawn")
    );
    let error = previous
        .types
        .decode_named_type("LeveragePositionClosed", &payload, DecodeLimits::default())
        .unwrap_err();
    assert!(error.contains("trailing bytes"), "{error}");
}

#[test]
fn retirement_decoder_stays_bound_to_the_retired_program_address() {
    let live = decoder();
    let helper = PinnedIdlDecoder::legacy_retirement().unwrap();
    let retired = crate::retirement_release()["programId"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(live.program_id(PinnedProgram::Dusk), DUSK_PROGRAM_ID);
    assert_eq!(helper.program_id(PinnedProgram::Dusk), retired);
    assert_ne!(retired, DUSK_PROGRAM_ID);
    let mut data = ANCHOR_EVENT_CPI_TAG.to_vec();
    data.extend_from_slice(&[0; 8]);
    for (decoder, foreign) in [(&helper, DUSK_PROGRAM_ID), (&live, retired.as_str())] {
        assert!(matches!(
            decoder.decode_event_cpi_instruction(&context(), foreign, vec![0], 0, &data),
            Err(DecoderError::UnpinnedProgram(_))
        ));
    }
}
