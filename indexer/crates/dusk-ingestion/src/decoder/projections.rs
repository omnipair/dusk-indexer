use {serde::Serialize, serde_json::Value, solana_pubkey::Pubkey, std::str::FromStr};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct UnsignedInteger(String);

impl UnsignedInteger {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct SignedInteger(String);

impl SignedInteger {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AmmKind {
    ConstantProduct,
    Concentrated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AssetSide {
    Base,
    Quote,
    Unknown(u8),
}

impl AssetSide {
    fn from_code(code: u8) -> Self {
        match code {
            0 => Self::Base,
            1 => Self::Quote,
            other => Self::Unknown(other),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AuctionDestination {
    Fee,
    Buyback,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RevenueSource {
    SwapFee,
    Interest,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MarketAssetProjection {
    pub asset_mint: String,
    pub decimals: u8,
    pub hlp_mint: String,
    pub reserve_vault: String,
    pub collateral_vault: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interest_vault: Option<String>,
    pub live_reserve: UnsignedInteger,
    pub cash_reserve: UnsignedInteger,
    /// Leverage payouts parked for owners to withdraw later, in raw atoms.
    pub parked_payout_liability: UnsignedInteger,
    pub srlp_supply: UnsignedInteger,
}

/// One outflow-breaker meter, mirrored from `OutflowMeter`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OutflowMeterProjection {
    pub level_nad: UnsignedInteger,
    pub floor_nad: UnsignedInteger,
    /// One plus the slot the floor was first set at; zero while unset.
    pub floor_init_slot: UnsignedInteger,
}

/// One market side's breaker state, mirrored from `OutflowSide`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OutflowSideProjection {
    /// `[cash, custody]`.
    pub meters: Vec<OutflowMeterProjection>,
    /// Last observed balances of the `[reserve, collateral, leverage]` vaults.
    pub observed: Vec<UnsignedInteger>,
    pub leverage_vault: String,
    /// Operator's absolute daily cap in raw atoms; zero means none.
    pub operator_cap: UnsignedInteger,
}

/// The market's outflow circuit breaker, mirrored from `OutflowState`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MarketOutflowProjection {
    pub withdrawals_paused: bool,
    pub cap_bps: u16,
    pub last_slot: UnsignedInteger,
    /// `[base, quote]`.
    pub sides: Vec<OutflowSideProjection>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProtocolAuctionLaneProjection {
    pub market: String,
    pub sold_asset_side: AssetSide,
    pub sold_asset_mint: String,
    pub destination: AuctionDestination,
    pub revenue_source: RevenueSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reference_market: Option<String>,
    pub liability: UnsignedInteger,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub epoch_start_slot: Option<UnsignedInteger>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tracked_inventory: Option<UnsignedInteger>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub continuous: Option<ProtocolAuctionCurveProjection>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProtocolAuctionCurveProjection {
    pub accepted_mint: String,
    pub virtual_sold_reserve: UnsignedInteger,
    pub virtual_payment_reserve: UnsignedInteger,
    pub sold_rate_per_day: UnsignedInteger,
    pub last_update_slot: UnsignedInteger,
    pub stream_remainder: UnsignedInteger,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MarketProjection {
    pub market: String,
    pub version: u8,
    pub srlp_mint: String,
    pub base: MarketAssetProjection,
    pub quote: MarketAssetProjection,
    /// Curve currently admitted by the protected-profit gate and executable by
    /// swaps.
    pub amm_kind: AmmKind,
    /// Operator/config target. This may differ from `amm_kind` while a ramp
    /// or deferred controller admission is pending.
    pub configured_amm_kind: AmmKind,
    pub initialized: bool,
    pub reduce_only: bool,
    pub params_hash_hex: String,
    /// Each `*_nad` price is `floor(*_e18 / 1e9)` of its exact `*_e18`
    /// sibling, which the program stores.
    pub last_marginal_observation_nad: UnsignedInteger,
    pub last_marginal_observation_e18: UnsignedInteger,
    pub center_price_nad: UnsignedInteger,
    pub center_price_e18: UnsignedInteger,
    pub price_ema_nad: UnsignedInteger,
    pub price_ema_e18: UnsignedInteger,
    pub last_trade_price_nad: UnsignedInteger,
    pub last_trade_price_e18: UnsignedInteger,
    pub curve_revision: UnsignedInteger,
    pub risk_revision: UnsignedInteger,
    pub last_update_slot: UnsignedInteger,
    pub risk_snapshot_slot: UnsignedInteger,
    pub outflow: MarketOutflowProjection,
    pub auction_lanes: Vec<ProtocolAuctionLaneProjection>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BorrowPortfolioProjection {
    pub account: String,
    pub owner: String,
    pub market: String,
    pub position_id: String,
    pub base_collateral: UnsignedInteger,
    pub quote_collateral: UnsignedInteger,
    pub fixed_base_shares: UnsignedInteger,
    pub fixed_quote_shares: UnsignedInteger,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LeveragePortfolioProjection {
    pub account: String,
    pub owner: String,
    pub market: String,
    pub position_id: String,
    pub debt_asset: AssetSide,
    pub collateral_amount: UnsignedInteger,
    /// Payout parked for the owner to withdraw, in debt-asset atoms.
    pub parked_payout: UnsignedInteger,
    pub margin_amount: UnsignedInteger,
    pub open_notional: UnsignedInteger,
    pub debt_principal: UnsignedInteger,
    pub debt_shares: UnsignedInteger,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LeverageDelegationPortfolioProjection {
    pub account: String,
    pub owner: String,
    pub market: String,
    pub position: String,
    pub debt_asset: AssetSide,
    pub delegated_program: String,
    pub approved_actions: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ReferralAccrualPortfolioProjection {
    pub account: String,
    pub referral_partner: String,
    pub market: String,
    pub asset_mint: String,
    pub amount: UnsignedInteger,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ReferralPartnerPortfolioProjection {
    pub account: String,
    pub authority: String,
    pub recipient: String,
    pub interest_share_bps: u16,
    pub active: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct YieldPortfolioProjection {
    pub account: String,
    pub owner: String,
    pub market: String,
    pub lp_mint: String,
    pub asset_mint: String,
    pub token_kind_code: u8,
    pub recipient: String,
    pub accrued_swap_fee_amount: UnsignedInteger,
    pub accrued_interest_amount: UnsignedInteger,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LeverageOrderPortfolioProjection {
    pub account: String,
    pub owner: String,
    pub market: String,
    pub position: String,
    pub order_id: UnsignedInteger,
    pub kind_code: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_closeout_price_nad: Option<UnsignedInteger>,
    /// `floor(trigger_price_e18 / 1e9)`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_price_nad: Option<UnsignedInteger>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_price_e18: Option<UnsignedInteger>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_owner_payout: Option<UnsignedInteger>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PortfolioProjection {
    BorrowPosition(BorrowPortfolioProjection),
    LeveragePosition(LeveragePortfolioProjection),
    LeverageDelegation(LeverageDelegationPortfolioProjection),
    ReferralAccrual(ReferralAccrualPortfolioProjection),
    ReferralPartner(ReferralPartnerPortfolioProjection),
    YieldAccount(YieldPortfolioProjection),
    LeverageOrder(LeverageOrderPortfolioProjection),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BorrowLiquidationDiscoveryProjection {
    pub account: String,
    pub owner: String,
    pub market: String,
    pub position_id: String,
    pub base_collateral: UnsignedInteger,
    pub quote_collateral: UnsignedInteger,
    pub fixed_base_shares: UnsignedInteger,
    pub fixed_quote_shares: UnsignedInteger,
    pub global_health_base_contribution_for_quote_debt: UnsignedInteger,
    pub global_health_quote_contribution_for_base_debt: UnsignedInteger,
    pub base_liquidation_cf_bps: u16,
    pub quote_liquidation_cf_bps: u16,
    pub auction_debt_asset: AssetSide,
    pub auction_start_time: SignedInteger,
    /// Only archived layouts stored auction start and floor prices; the
    /// pinned `BorrowPosition` has none, so these are absent rather than zero.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auction_start_price_nad: Option<UnsignedInteger>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auction_floor_price_nad: Option<UnsignedInteger>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LeverageLiquidationDiscoveryProjection {
    pub account: String,
    pub owner: String,
    pub market: String,
    pub position_id: String,
    pub debt_asset: AssetSide,
    pub collateral_amount: UnsignedInteger,
    pub parked_payout: UnsignedInteger,
    pub margin_amount: UnsignedInteger,
    pub open_notional: UnsignedInteger,
    pub debt_principal: UnsignedInteger,
    pub debt_shares: UnsignedInteger,
    pub multiplier_bps: UnsignedInteger,
    pub opened_at: SignedInteger,
    pub opened_slot: UnsignedInteger,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LeverageOrderDiscoveryProjection {
    pub account: String,
    pub owner: String,
    pub market: String,
    pub position: String,
    pub order_id: UnsignedInteger,
    pub kind_code: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_closeout_price_nad: Option<UnsignedInteger>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_price_nad: Option<UnsignedInteger>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_price_e18: Option<UnsignedInteger>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_owner_payout: Option<UnsignedInteger>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub staged_margin: Option<UnsignedInteger>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub staged_collateral_amount: Option<UnsignedInteger>,
    pub staged_owner_token_account: String,
    pub staged_output_mint: String,
    pub staged_output_amount: UnsignedInteger,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OperatorExecutionDiscoveryProjection {
    pub proposal: String,
    pub market: String,
    pub operator: String,
    pub epoch: UnsignedInteger,
    pub nonce: UnsignedInteger,
    pub families: Vec<String>,
    pub executed: bool,
    pub next_operator: Option<String>,
    pub execute_after_slot: UnsignedInteger,
    pub deadline_slot: UnsignedInteger,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProtocolAuctionConfigDiscoveryProjection {
    pub authority_account: String,
    pub destination: AuctionDestination,
    pub accepted_mint: String,
    // Epoch-auction parameters exist only in historical authority accounts.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_multiplier_bps: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub floor_multiplier_bps: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_slots: Option<UnsignedInteger>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_reference_age_slots: Option<UnsignedInteger>,
}

/// The futarchy authority's outflow-breaker configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProtocolOutflowConfigDiscoveryProjection {
    pub authority_account: String,
    /// Members of `guardians.keys` in slot order; unused (default-key) slots
    /// are omitted.
    pub guardians: Vec<String>,
    pub outflow_cap_bps: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum KeeperDiscoveryProjection {
    BorrowLiquidation(BorrowLiquidationDiscoveryProjection),
    LeverageLiquidation(LeverageLiquidationDiscoveryProjection),
    LeverageOrder(LeverageOrderDiscoveryProjection),
    OperatorProposalExecution(OperatorExecutionDiscoveryProjection),
    ProtocolAuctionLane(ProtocolAuctionLaneProjection),
    ProtocolAuctionConfig(ProtocolAuctionConfigDiscoveryProjection),
    ProtocolOutflowConfig(ProtocolOutflowConfigDiscoveryProjection),
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
pub struct AccountProjections {
    pub market: Option<MarketProjection>,
    pub portfolio: Option<PortfolioProjection>,
    pub keeper_discovery: Vec<KeeperDiscoveryProjection>,
}

pub(super) fn build_product_projections(
    account_name: &str,
    account: &str,
    fields: &Value,
) -> Result<AccountProjections, String> {
    match account_name {
        "Market" => project_market(account, fields),
        "BorrowPosition" => project_borrow(account, fields),
        "LeveragePosition" => project_leverage(account, fields),
        "LeverageDelegation" => project_delegation(account, fields),
        "ReferralAccrual" => project_referral_accrual(account, fields),
        "ReferralPartner" => project_referral_partner(account, fields),
        "YieldAccount" => project_yield(account, fields),
        "LeverageOrder" => project_leverage_order(account, fields),
        "OperatorProposal" => project_operator_proposal(account, fields),
        "FutarchyAuthority" => project_futarchy_authority(account, fields),
        _ => Ok(AccountProjections::default()),
    }
}

/// One NAD, the fixed-point unit the program prices amplification in. An
/// amplification of exactly 1.0 is the constant-product curve — the program
/// has no separate flag for it — so anything above one NAD is concentrated,
/// and zero (an uninitialized cache) reads as constant product too.
const ONE_NAD: u128 = 1_000_000_000;

/// The program stores prices at 1e18 fixed point on the same unit basis as
/// the earlier NAD (1e9) prices, so one NAD step is this many e18 units.
pub const E18_UNITS_PER_NAD: u128 = 1_000_000_000;

/// The NAD view of an exact e18 price: `floor(e18 / 1e9)`.
pub const fn nad_from_e18(e18: u128) -> u128 {
    e18 / E18_UNITS_PER_NAD
}

fn amplification_kind(value: &UnsignedInteger) -> AmmKind {
    match value.as_str().parse::<u128>() {
        Ok(amplification) if amplification > ONE_NAD => AmmKind::Concentrated,
        _ => AmmKind::ConstantProduct,
    }
}

fn project_market(account: &str, fields: &Value) -> Result<AccountProjections, String> {
    let base = market_asset(fields, "base_side")?;
    let quote = market_asset(fields, "quote_side")?;
    // The explicit-curve model replaced peak-depth/fade-scale with a prepared
    // cache: the applied curve is whatever the cache carries, the configured
    // curve is the governance target in `config.amm`.
    let applied_amplification = unsigned(
        fields,
        &["amm", "concentrated_curve_cache", "peak_amplification_nad"],
    )?;
    let amm_kind = amplification_kind(&applied_amplification);
    let configured_amplification = unsigned(fields, &["config", "amm", "peak_amplification_nad"])?;
    let configured_amm_kind = amplification_kind(&configured_amplification);
    let mut lanes = auction_lanes(account, fields, AssetSide::Base, &base.asset_mint)?;
    lanes.extend(auction_lanes(
        account,
        fields,
        AssetSide::Quote,
        &quote.asset_mint,
    )?);
    let (last_marginal_observation_nad, last_marginal_observation_e18) =
        e18_price(fields, &["last_marginal_observation_e18"])?;
    let (center_price_nad, center_price_e18) = e18_price(fields, &["amm", "center_price_e18"])?;
    let (price_ema_nad, price_ema_e18) = e18_price(fields, &["amm", "price_ema_e18"])?;
    let (last_trade_price_nad, last_trade_price_e18) =
        e18_price(fields, &["amm", "last_trade_price_e18"])?;
    let market = MarketProjection {
        market: account.to_owned(),
        version: small_u8(fields, &["version"])?,
        srlp_mint: pubkey(fields, &["srlp_mint"])?,
        base,
        quote,
        amm_kind,
        configured_amm_kind,
        initialized: boolean(fields, &["amm", "initialized"])?,
        reduce_only: boolean(fields, &["reduce_only"])?,
        params_hash_hex: hex_string(fields, &["params_hash"], 32)?,
        last_marginal_observation_nad,
        last_marginal_observation_e18,
        center_price_nad,
        center_price_e18,
        price_ema_nad,
        price_ema_e18,
        last_trade_price_nad,
        last_trade_price_e18,
        curve_revision: unsigned(fields, &["curve_revision"])?,
        risk_revision: unsigned(fields, &["risk_revision"])?,
        last_update_slot: unsigned(fields, &["last_update_slot"])?,
        risk_snapshot_slot: unsigned(fields, &["risk", "last_snapshot_slot"])?,
        outflow: market_outflow(fields)?,
        auction_lanes: lanes.clone(),
    };
    Ok(AccountProjections {
        market: Some(market),
        portfolio: None,
        keeper_discovery: lanes
            .into_iter()
            .map(KeeperDiscoveryProjection::ProtocolAuctionLane)
            .collect(),
    })
}

fn market_asset(fields: &Value, side: &str) -> Result<MarketAssetProjection, String> {
    Ok(MarketAssetProjection {
        asset_mint: pubkey(fields, &[side, "asset_mint"])?,
        decimals: small_u8(fields, &[side, "asset_decimals"])?,
        hlp_mint: pubkey(fields, &[side, "hlp_mint"])?,
        reserve_vault: pubkey(fields, &[side, "reserve_vault"])?,
        collateral_vault: pubkey(fields, &[side, "collateral_vault"])?,
        // Market layouts from 19 on have no interest vault; the decoded IDL
        // layout, not a version number, says whether the side carries one.
        interest_vault: at(fields, &[side])?
            .get("interest_vault")
            .map(|_| pubkey(fields, &[side, "interest_vault"]))
            .transpose()?,
        live_reserve: unsigned(fields, &[side, "reserves", "live_reserve"])?,
        cash_reserve: unsigned(fields, &[side, "reserves", "cash_reserve"])?,
        parked_payout_liability: unsigned(fields, &[side, "reserves", "parked_payout_liability"])?,
        srlp_supply: unsigned(fields, &[side, "shares", "srlp_supply"])?,
    })
}

fn market_outflow(fields: &Value) -> Result<MarketOutflowProjection, String> {
    let sides = fixed_array(fields, &["outflow", "sides"], 2)?
        .iter()
        .enumerate()
        .map(|(index, side)| {
            let label = format!("outflow.sides[{index}]");
            Ok(OutflowSideProjection {
                meters: fixed_array(side, &["meters"], 2)
                    .map_err(|error| format!("{label}: {error}"))?
                    .iter()
                    .map(|meter| {
                        Ok(OutflowMeterProjection {
                            level_nad: unsigned(meter, &["level_nad"])?,
                            floor_nad: unsigned(meter, &["floor_nad"])?,
                            floor_init_slot: unsigned(meter, &["floor_init_slot"])?,
                        })
                    })
                    .collect::<Result<_, String>>()
                    .map_err(|error| format!("{label}.meters: {error}"))?,
                observed: fixed_array(side, &["observed"], 3)
                    .map_err(|error| format!("{label}: {error}"))?
                    .iter()
                    .map(|balance| unsigned(balance, &[]))
                    .collect::<Result<_, String>>()
                    .map_err(|error| format!("{label}.observed: {error}"))?,
                leverage_vault: pubkey(side, &["leverage_vault"])
                    .map_err(|error| format!("{label}: {error}"))?,
                operator_cap: unsigned(side, &["operator_cap"])
                    .map_err(|error| format!("{label}: {error}"))?,
            })
        })
        .collect::<Result<_, String>>()?;
    Ok(MarketOutflowProjection {
        withdrawals_paused: boolean(fields, &["outflow", "withdrawals_paused"])?,
        cap_bps: small_u16(fields, &["outflow", "cap_bps"])?,
        last_slot: unsigned(fields, &["outflow", "last_slot"])?,
        sides,
    })
}

fn auction_lanes(
    market: &str,
    fields: &Value,
    side: AssetSide,
    sold_asset_mint: &str,
) -> Result<Vec<ProtocolAuctionLaneProjection>, String> {
    let side_field = match side {
        AssetSide::Base => "base_side",
        AssetSide::Quote => "quote_side",
        AssetSide::Unknown(_) => return Err("market auction side is unknown".to_owned()),
    };
    let specs = [
        (
            AuctionDestination::Fee,
            RevenueSource::SwapFee,
            "fee_auction_reference_market",
            "swap_protocol_fee_liability",
            "fee_swap_auction_epoch",
        ),
        (
            AuctionDestination::Fee,
            RevenueSource::Interest,
            "fee_auction_reference_market",
            "interest_protocol_fee_liability",
            "fee_interest_auction_epoch",
        ),
        (
            AuctionDestination::Buyback,
            RevenueSource::SwapFee,
            "buyback_auction_reference_market",
            "swap_buyback_fee_liability",
            "buyback_swap_auction_epoch",
        ),
        (
            AuctionDestination::Buyback,
            RevenueSource::Interest,
            "buyback_auction_reference_market",
            "interest_buyback_fee_liability",
            "buyback_interest_auction_epoch",
        ),
    ];
    specs
        .into_iter()
        .map(
            |(destination, revenue_source, reference, liability, epoch)| {
                let current = epoch.trim_end_matches("_epoch");
                let continuous = fields[side_field]["fees"]
                    .get(current)
                    .map(|_| {
                        Ok::<_, String>(ProtocolAuctionCurveProjection {
                            accepted_mint: pubkey(
                                fields,
                                &[side_field, "fees", current, "accepted_mint"],
                            )?,
                            virtual_sold_reserve: unsigned(
                                fields,
                                &[side_field, "fees", current, "virtual_sold_reserve"],
                            )?,
                            virtual_payment_reserve: unsigned(
                                fields,
                                &[side_field, "fees", current, "virtual_payment_reserve"],
                            )?,
                            sold_rate_per_day: unsigned(
                                fields,
                                &[side_field, "fees", current, "sold_rate_per_day"],
                            )?,
                            last_update_slot: unsigned(
                                fields,
                                &[side_field, "fees", current, "last_update_slot"],
                            )?,
                            stream_remainder: unsigned(
                                fields,
                                &[side_field, "fees", current, "stream_remainder"],
                            )?,
                        })
                    })
                    .transpose()?;
                let legacy = continuous.is_none();
                Ok(ProtocolAuctionLaneProjection {
                    market: market.to_owned(),
                    sold_asset_side: side,
                    sold_asset_mint: sold_asset_mint.to_owned(),
                    destination,
                    revenue_source,
                    reference_market: legacy
                        .then(|| pubkey(fields, &[side_field, "fees", reference]))
                        .transpose()?,
                    liability: unsigned(fields, &[side_field, "fees", liability])?,
                    epoch_start_slot: legacy
                        .then(|| unsigned(fields, &[side_field, "fees", epoch, "start_slot"]))
                        .transpose()?,
                    tracked_inventory: legacy
                        .then(|| {
                            unsigned(fields, &[side_field, "fees", epoch, "tracked_inventory"])
                        })
                        .transpose()?,
                    continuous,
                })
            },
        )
        .collect()
}

fn project_borrow(account: &str, fields: &Value) -> Result<AccountProjections, String> {
    let portfolio = BorrowPortfolioProjection {
        account: account.to_owned(),
        owner: pubkey(fields, &["owner"])?,
        market: pubkey(fields, &["market"])?,
        position_id: pubkey(fields, &["position_id"])?,
        base_collateral: unsigned(fields, &["base_collateral"])?,
        quote_collateral: unsigned(fields, &["quote_collateral"])?,
        fixed_base_shares: unsigned(fields, &["fixed_base_shares"])?,
        fixed_quote_shares: unsigned(fields, &["fixed_quote_shares"])?,
    };
    let keeper = BorrowLiquidationDiscoveryProjection {
        account: portfolio.account.clone(),
        owner: portfolio.owner.clone(),
        market: portfolio.market.clone(),
        position_id: portfolio.position_id.clone(),
        base_collateral: portfolio.base_collateral.clone(),
        quote_collateral: portfolio.quote_collateral.clone(),
        fixed_base_shares: portfolio.fixed_base_shares.clone(),
        fixed_quote_shares: portfolio.fixed_quote_shares.clone(),
        global_health_base_contribution_for_quote_debt: unsigned(
            fields,
            &["global_health_base_contribution_for_quote_debt"],
        )?,
        global_health_quote_contribution_for_base_debt: unsigned(
            fields,
            &["global_health_quote_contribution_for_base_debt"],
        )?,
        base_liquidation_cf_bps: small_u16(fields, &["base_liquidation_cf_bps"])?,
        quote_liquidation_cf_bps: small_u16(fields, &["quote_liquidation_cf_bps"])?,
        auction_debt_asset: AssetSide::from_code(small_u8(fields, &["auction_debt_asset"])?),
        auction_start_time: signed(fields, &["auction_start_time"])?,
        auction_start_price_nad: optional_unsigned(fields, "auction_start_price_nad")?,
        auction_floor_price_nad: optional_unsigned(fields, "auction_floor_price_nad")?,
    };
    Ok(AccountProjections {
        market: None,
        portfolio: Some(PortfolioProjection::BorrowPosition(portfolio)),
        keeper_discovery: vec![KeeperDiscoveryProjection::BorrowLiquidation(keeper)],
    })
}

fn project_leverage(account: &str, fields: &Value) -> Result<AccountProjections, String> {
    let debt_asset = AssetSide::from_code(small_u8(fields, &["debt_asset"])?);
    let portfolio = LeveragePortfolioProjection {
        account: account.to_owned(),
        owner: pubkey(fields, &["owner"])?,
        market: pubkey(fields, &["market"])?,
        position_id: pubkey(fields, &["position_id"])?,
        debt_asset,
        collateral_amount: unsigned(fields, &["collateral_amount"])?,
        parked_payout: unsigned(fields, &["parked_payout"])?,
        margin_amount: unsigned(fields, &["margin_amount"])?,
        open_notional: unsigned(fields, &["open_notional"])?,
        debt_principal: unsigned(fields, &["debt_principal"])?,
        debt_shares: unsigned(fields, &["debt_shares"])?,
    };
    let keeper = LeverageLiquidationDiscoveryProjection {
        account: portfolio.account.clone(),
        owner: portfolio.owner.clone(),
        market: portfolio.market.clone(),
        position_id: portfolio.position_id.clone(),
        debt_asset,
        collateral_amount: portfolio.collateral_amount.clone(),
        parked_payout: portfolio.parked_payout.clone(),
        margin_amount: portfolio.margin_amount.clone(),
        open_notional: portfolio.open_notional.clone(),
        debt_principal: portfolio.debt_principal.clone(),
        debt_shares: portfolio.debt_shares.clone(),
        multiplier_bps: unsigned(fields, &["multiplier_bps"])?,
        opened_at: signed(fields, &["opened_at"])?,
        opened_slot: unsigned(fields, &["opened_slot"])?,
    };
    Ok(AccountProjections {
        market: None,
        portfolio: Some(PortfolioProjection::LeveragePosition(portfolio)),
        keeper_discovery: vec![KeeperDiscoveryProjection::LeverageLiquidation(keeper)],
    })
}

fn project_delegation(account: &str, fields: &Value) -> Result<AccountProjections, String> {
    Ok(AccountProjections {
        market: None,
        portfolio: Some(PortfolioProjection::LeverageDelegation(
            LeverageDelegationPortfolioProjection {
                account: account.to_owned(),
                owner: pubkey(fields, &["owner"])?,
                market: pubkey(fields, &["market"])?,
                position: pubkey(fields, &["position"])?,
                debt_asset: AssetSide::from_code(small_u8(fields, &["debt_asset"])?),
                delegated_program: pubkey(fields, &["delegated_program"])?,
                approved_actions: small_u32(fields, &["approved_actions"])?,
            },
        )),
        keeper_discovery: Vec::new(),
    })
}

fn project_referral_accrual(account: &str, fields: &Value) -> Result<AccountProjections, String> {
    Ok(AccountProjections {
        market: None,
        portfolio: Some(PortfolioProjection::ReferralAccrual(
            ReferralAccrualPortfolioProjection {
                account: account.to_owned(),
                referral_partner: pubkey(fields, &["referral_partner"])?,
                market: pubkey(fields, &["market"])?,
                asset_mint: pubkey(fields, &["asset_mint"])?,
                amount: unsigned(fields, &["amount"])?,
            },
        )),
        keeper_discovery: Vec::new(),
    })
}

fn project_referral_partner(account: &str, fields: &Value) -> Result<AccountProjections, String> {
    Ok(AccountProjections {
        market: None,
        portfolio: Some(PortfolioProjection::ReferralPartner(
            ReferralPartnerPortfolioProjection {
                account: account.to_owned(),
                authority: pubkey(fields, &["authority"])?,
                recipient: pubkey(fields, &["recipient"])?,
                interest_share_bps: small_u16(fields, &["interest_share_bps"])?,
                active: boolean(fields, &["active"])?,
            },
        )),
        keeper_discovery: Vec::new(),
    })
}

fn project_yield(account: &str, fields: &Value) -> Result<AccountProjections, String> {
    Ok(AccountProjections {
        market: None,
        portfolio: Some(PortfolioProjection::YieldAccount(
            YieldPortfolioProjection {
                account: account.to_owned(),
                owner: pubkey(fields, &["owner"])?,
                market: pubkey(fields, &["market"])?,
                lp_mint: pubkey(fields, &["lp_mint"])?,
                asset_mint: pubkey(fields, &["asset_mint"])?,
                token_kind_code: small_u8(fields, &["token_kind"])?,
                recipient: pubkey(fields, &["recipient"])?,
                accrued_swap_fee_amount: unsigned(fields, &["accrued_swap_fee_amount"])?,
                accrued_interest_amount: unsigned(fields, &["accrued_interest_amount"])?,
            },
        )),
        keeper_discovery: Vec::new(),
    })
}

fn project_leverage_order(account: &str, fields: &Value) -> Result<AccountProjections, String> {
    let trigger_price = fields
        .get("trigger_price_e18")
        .map(|_| e18_price(fields, &["trigger_price_e18"]))
        .transpose()?;
    let portfolio = LeverageOrderPortfolioProjection {
        account: account.to_owned(),
        owner: pubkey(fields, &["owner"])?,
        market: pubkey(fields, &["market"])?,
        position: pubkey(fields, &["position"])?,
        order_id: unsigned(fields, &["order_id"])?,
        kind_code: small_u8(fields, &["kind"])?,
        trigger_closeout_price_nad: optional_unsigned(fields, "trigger_closeout_price_nad")?,
        min_owner_payout: optional_unsigned(fields, "min_owner_payout")?,
        trigger_price_nad: trigger_price.as_ref().map(|(nad, _)| nad.clone()),
        trigger_price_e18: trigger_price.map(|(_, e18)| e18),
    };
    let keeper = LeverageOrderDiscoveryProjection {
        account: portfolio.account.clone(),
        owner: portfolio.owner.clone(),
        market: portfolio.market.clone(),
        position: portfolio.position.clone(),
        order_id: portfolio.order_id.clone(),
        kind_code: portfolio.kind_code,
        trigger_closeout_price_nad: portfolio.trigger_closeout_price_nad.clone(),
        trigger_price_nad: portfolio.trigger_price_nad.clone(),
        trigger_price_e18: portfolio.trigger_price_e18.clone(),
        min_owner_payout: portfolio.min_owner_payout.clone(),
        staged_margin: optional_unsigned(fields, "staged_margin")?,
        staged_collateral_amount: optional_unsigned(fields, "staged_collateral_amount")?,
        staged_owner_token_account: pubkey(fields, &["staged_owner_token_account"])?,
        staged_output_mint: pubkey(fields, &["staged_output_mint"])?,
        staged_output_amount: unsigned(fields, &["staged_output_amount"])?,
    };
    Ok(AccountProjections {
        market: None,
        portfolio: Some(PortfolioProjection::LeverageOrder(portfolio)),
        keeper_discovery: vec![KeeperDiscoveryProjection::LeverageOrder(keeper)],
    })
}

fn project_operator_proposal(account: &str, fields: &Value) -> Result<AccountProjections, String> {
    Ok(AccountProjections {
        market: None,
        portfolio: None,
        keeper_discovery: vec![KeeperDiscoveryProjection::OperatorProposalExecution(
            OperatorExecutionDiscoveryProjection {
                proposal: account.to_owned(),
                market: pubkey(fields, &["market"])?,
                operator: pubkey(fields, &["operator"])?,
                epoch: unsigned(fields, &["epoch"])?,
                nonce: unsigned(fields, &["nonce"])?,
                families: enum_variants(fields, &["updates"])?,
                executed: boolean(fields, &["executed"])?,
                next_operator: if at(fields, &["next_operator"])?.is_null() {
                    None
                } else {
                    Some(pubkey(fields, &["next_operator"])?)
                },
                execute_after_slot: unsigned(fields, &["execute_after_slot"])?,
                deadline_slot: unsigned(fields, &["deadline_slot"])?,
            },
        )],
    })
}

fn project_futarchy_authority(account: &str, fields: &Value) -> Result<AccountProjections, String> {
    let config = |destination, field: &'static str| -> Result<_, String> {
        let legacy = fields[field].get("params").is_some();
        Ok(KeeperDiscoveryProjection::ProtocolAuctionConfig(
            ProtocolAuctionConfigDiscoveryProjection {
                authority_account: account.to_owned(),
                destination,
                accepted_mint: pubkey(fields, &[field, "accepted_mint"])?,
                start_multiplier_bps: legacy
                    .then(|| small_u16(fields, &[field, "params", "start_multiplier_bps"]))
                    .transpose()?,
                floor_multiplier_bps: legacy
                    .then(|| small_u16(fields, &[field, "params", "floor_multiplier_bps"]))
                    .transpose()?,
                duration_slots: legacy
                    .then(|| unsigned(fields, &[field, "params", "duration_slots"]))
                    .transpose()?,
                max_reference_age_slots: legacy
                    .then(|| unsigned(fields, &[field, "params", "max_reference_age_slots"]))
                    .transpose()?,
            },
        ))
    };
    let unused_guardian = Pubkey::default().to_string();
    let guardians = fixed_array(fields, &["guardians", "keys"], 5)?
        .iter()
        .enumerate()
        .map(|(slot, key)| {
            pubkey(key, &[]).map_err(|error| format!("guardians.keys[{slot}]: {error}"))
        })
        .filter(|key| !matches!(key, Ok(key) if *key == unused_guardian))
        .collect::<Result<_, String>>()?;
    Ok(AccountProjections {
        market: None,
        portfolio: None,
        keeper_discovery: vec![
            config(AuctionDestination::Fee, "fee_auction")?,
            config(AuctionDestination::Buyback, "buyback_auction")?,
            KeeperDiscoveryProjection::ProtocolOutflowConfig(
                ProtocolOutflowConfigDiscoveryProjection {
                    authority_account: account.to_owned(),
                    guardians,
                    outflow_cap_bps: small_u16(fields, &["outflow_cap_bps"])?,
                },
            ),
        ],
    })
}

fn at<'a>(value: &'a Value, path: &[&str]) -> Result<&'a Value, String> {
    let mut current = value;
    for component in path {
        current = current
            .get(*component)
            .or_else(|| current.get(component.replace("srlp", "ylp")))
            .ok_or_else(|| format!("projection field {} is missing", path.join(".")))?;
    }
    Ok(current)
}

fn text(value: &Value, path: &[&str]) -> Result<String, String> {
    at(value, path)?
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| format!("projection field {} is not a string", path.join(".")))
}

fn pubkey(value: &Value, path: &[&str]) -> Result<String, String> {
    let text = text(value, path)?;
    Pubkey::from_str(&text).map_err(|error| {
        format!(
            "projection field {} is not a pubkey: {error}",
            path.join(".")
        )
    })?;
    Ok(text)
}

fn unsigned(value: &Value, path: &[&str]) -> Result<UnsignedInteger, String> {
    let text = text(value, path)?;
    text.parse::<u128>().map_err(|error| {
        format!(
            "projection field {} is not an unsigned integer: {error}",
            path.join(".")
        )
    })?;
    Ok(UnsignedInteger(text))
}

/// A top-level field the pinned layout may not carry. Absent stays `None`;
/// present must still be a valid unsigned integer.
fn optional_unsigned(value: &Value, field: &str) -> Result<Option<UnsignedInteger>, String> {
    value
        .get(field)
        .map(|_| unsigned(value, &[field]))
        .transpose()
}

/// An exact 1e18 fixed-point price and its `floor(e18 / 1e9)` NAD view.
fn e18_price(value: &Value, path: &[&str]) -> Result<(UnsignedInteger, UnsignedInteger), String> {
    let e18 = unsigned(value, path)?;
    let exact: u128 = e18
        .as_str()
        .parse()
        .map_err(|error| format!("projection field {} exceeds u128: {error}", path.join(".")))?;
    Ok((UnsignedInteger(nad_from_e18(exact).to_string()), e18))
}

fn fixed_array<'a>(value: &'a Value, path: &[&str], length: usize) -> Result<&'a [Value], String> {
    let values = at(value, path)?
        .as_array()
        .ok_or_else(|| format!("projection field {} is not an array", path.join(".")))?;
    if values.len() != length {
        return Err(format!(
            "projection field {} has {} entries, expected {length}",
            path.join("."),
            values.len()
        ));
    }
    Ok(values)
}

fn signed(value: &Value, path: &[&str]) -> Result<SignedInteger, String> {
    let text = text(value, path)?;
    text.parse::<i128>().map_err(|error| {
        format!(
            "projection field {} is not a signed integer: {error}",
            path.join(".")
        )
    })?;
    Ok(SignedInteger(text))
}

fn small_u8(value: &Value, path: &[&str]) -> Result<u8, String> {
    unsigned(value, path)?
        .as_str()
        .parse()
        .map_err(|error| format!("projection field {} exceeds u8: {error}", path.join(".")))
}

fn small_u16(value: &Value, path: &[&str]) -> Result<u16, String> {
    unsigned(value, path)?
        .as_str()
        .parse()
        .map_err(|error| format!("projection field {} exceeds u16: {error}", path.join(".")))
}

fn small_u32(value: &Value, path: &[&str]) -> Result<u32, String> {
    unsigned(value, path)?
        .as_str()
        .parse()
        .map_err(|error| format!("projection field {} exceeds u32: {error}", path.join(".")))
}

fn boolean(value: &Value, path: &[&str]) -> Result<bool, String> {
    at(value, path)?
        .as_bool()
        .ok_or_else(|| format!("projection field {} is not a boolean", path.join(".")))
}

fn enum_variants(value: &Value, path: &[&str]) -> Result<Vec<String>, String> {
    at(value, path)?
        .as_array()
        .ok_or_else(|| format!("projection field {} is not an array", path.join(".")))?
        .iter()
        .enumerate()
        .map(|(index, value)| {
            value
                .get("variant")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .ok_or_else(|| {
                    format!(
                        "projection field {}[{index}].variant is not a string",
                        path.join(".")
                    )
                })
        })
        .collect()
}

fn hex_string(value: &Value, path: &[&str], bytes: usize) -> Result<String, String> {
    let text = text(value, path)?;
    if text.len() != 2 + bytes * 2
        || !text.starts_with("0x")
        || !text[2..].bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(format!(
            "projection field {} is not a {bytes}-byte hex string",
            path.join(".")
        ));
    }
    Ok(text)
}
