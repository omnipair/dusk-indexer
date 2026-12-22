//! Program observation and the historical interval owned by this event
//! revision.
use {
    anyhow::{bail, Context, Result},
    dusk_indexer_foundation::{
        deployment::{current_deployment, pinned_deployment, DeploymentPin},
        vendored_protocol_status, PROTOCOL_REVISION,
    },
    solana_account::Account,
    solana_account_decoder_client_types::{UiAccountEncoding, UiDataSliceConfig},
    solana_client::{nonblocking::rpc_client::RpcClient, rpc_config::RpcAccountInfoConfig},
    solana_commitment_config::CommitmentConfig,
    solana_pubkey::Pubkey,
    std::str::FromStr,
};

pub(crate) const UPGRADEABLE_LOADER: &str = "BPFLoaderUpgradeab1e11111111111111111111111";

/// The only lock status a daemon starts on, written by the post-deploy
/// promotion once the pinned programs are verified on chain.
const DEPLOYED_STATUS: &str = "deployed";
/// Set to exactly `1` to start on a non-deployed (candidate) lock for a
/// deliberate rehearsal. Never set in production.
pub(crate) const ALLOW_CANDIDATE_PROTOCOL: &str = "DUSK_ALLOW_CANDIDATE_PROTOCOL";

/// Startup gate on the vendored lock's `status`. Returns whether the start
/// is a rehearsal admitted by the override; refuses anything else that is
/// not `deployed`. Decoding and replay never consult the status.
pub(crate) fn require_deployed_protocol(
    status: &str,
    revision: &str,
    allow_candidate: Option<&str>,
) -> Result<bool> {
    if status == DEPLOYED_STATUS {
        return Ok(false);
    }
    if allow_candidate == Some("1") {
        return Ok(true);
    }
    bail!(
        "protocol lock {revision} has status {status:?}, not {DEPLOYED_STATUS:?}; refusing to \
         start before promotion ({ALLOW_CANDIDATE_PROTOCOL}=1 admits a deliberate rehearsal only)"
    )
}

/// [`require_deployed_protocol`] for the vendored lock and this process's
/// environment.
pub(crate) fn require_deployed_vendored_protocol() -> Result<bool> {
    let status = vendored_protocol_status()?;
    let allow_candidate = std::env::var(ALLOW_CANDIDATE_PROTOCOL).ok();
    let rehearsal =
        require_deployed_protocol(&status, PROTOCOL_REVISION, allow_candidate.as_deref())?;
    if rehearsal {
        log::warn!(
            "starting on protocol lock {PROTOCOL_REVISION} with status {status:?} because \
             {ALLOW_CANDIDATE_PROTOCOL}=1; this is a rehearsal, not a production deployment"
        );
    }
    Ok(rehearsal)
}

/// Loader instructions that replace, re-authorize or close a program:
/// Upgrade, SetAuthority, Close and SetAuthorityChecked.
const DEPLOYMENT_CHANGES: [u32; 4] = [3, 4, 5, 7];

/// Every pinned program and ProgramData address. A loader transaction that
/// touches one also touches the program, so the stream delivers it.
pub struct PinnedDeployments(Vec<Pubkey>);

impl PinnedDeployments {
    pub fn load() -> Result<Self> {
        let pin = pinned_deployment()?;
        let addresses = pin
            .programs
            .iter()
            .flat_map(|program| [&program.program_id, &program.deployment.program_data])
            .map(|address| Pubkey::from_str(address))
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(Self(addresses))
    }

    /// The pinned address a loader instruction replaces, re-authorizes or
    /// closes. Each instruction is its program index, account indexes and data
    /// against `keys`, top-level or inner.
    pub fn changed<'a>(
        &self,
        keys: &[Pubkey],
        instructions: impl IntoIterator<Item = (u8, &'a [u8], &'a [u8])>,
    ) -> Option<Pubkey> {
        let loader = Pubkey::from_str(UPGRADEABLE_LOADER).ok()?;
        instructions
            .into_iter()
            .find_map(|(program, accounts, data)| {
                if keys.get(usize::from(program)) != Some(&loader) {
                    return None;
                }
                let tag = u32::from_le_bytes(data.get(..4)?.try_into().ok()?);
                if !DEPLOYMENT_CHANGES.contains(&tag) {
                    return None;
                }
                accounts
                    .iter()
                    .filter_map(|index| keys.get(usize::from(*index)))
                    .find(|key| self.0.contains(key))
                    .copied()
            })
    }
}

#[derive(Clone, Copy, Debug)]
pub struct DeploymentWindow {
    pub first_slot: u64,
    pub through_slot: u64,
}
#[derive(Default)]
pub struct Attestation {
    verified_program: bool,
    minimum_slot: u64,
}
impl Attestation {
    pub fn window(&self) -> Result<DeploymentWindow> {
        if !self.verified_program {
            bail!("FINALIZED_INVARIANT: program identity has not been observed");
        }
        Ok(DeploymentWindow {
            first_slot: pinned_deployment()?.first_slot(),
            through_slot: self.minimum_slot,
        })
    }
    /// Observe the configured program IDs and their loader links at startup.
    /// The original event revision and cursor survive later program upgrades.
    pub async fn verify(&mut self, rpc: &RpcClient, cluster: &str) -> Result<()> {
        let pin = current_deployment()?;
        if pin.cluster.name != cluster {
            bail!("FINALIZED_INVARIANT: cluster label differs from protocol lock");
        }
        let genesis = rpc
            .get_genesis_hash()
            .await
            .map_err(|_| anyhow::anyhow!("RPC genesis lookup failed"))?;
        if pin.cluster.genesis_hash != genesis.to_string() {
            bail!("FINALIZED_INVARIANT: RPC genesis differs from protocol lock");
        }
        let addresses = pin
            .programs
            .iter()
            .flat_map(|program| [&program.program_id, &program.deployment.program_data])
            .map(|address| Pubkey::from_str(address))
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let minimum = self.minimum_slot.max(pin.first_slot());
        let response = rpc
            .get_multiple_accounts_with_config(
                &addresses,
                RpcAccountInfoConfig {
                    encoding: Some(UiAccountEncoding::Base64),
                    data_slice: Some(UiDataSliceConfig {
                        offset: 0,
                        length: 45,
                    }),
                    commitment: Some(CommitmentConfig::finalized()),
                    min_context_slot: Some(minimum),
                },
            )
            .await
            .map_err(|_| anyhow::anyhow!("RPC program attestation failed"))?;
        verify_accounts(&pin, &response.value, response.context.slot, minimum)?;
        if rpc
            .get_genesis_hash()
            .await
            .map_err(|_| anyhow::anyhow!("RPC genesis recheck failed"))?
            != genesis
        {
            bail!("FINALIZED_INVARIANT: RPC cluster changed during attestation");
        }
        self.verified_program = true;
        self.minimum_slot = response.context.slot;
        Ok(())
    }
}

fn verify_accounts(
    pin: &DeploymentPin,
    accounts: &[Option<Account>],
    slot: u64,
    minimum: u64,
) -> Result<()> {
    if slot < minimum || accounts.len() != pin.programs.len() * 2 {
        bail!("FINALIZED_INVARIANT: incomplete or regressed deployment observation");
    }
    let loader = Pubkey::from_str("BPFLoaderUpgradeab1e11111111111111111111111")?;
    for (program, pair) in pin.programs.iter().zip(accounts.chunks_exact(2)) {
        let executable = pair[0]
            .as_ref()
            .context("FINALIZED_INVARIANT: pinned program missing")?;
        let data = pair[1]
            .as_ref()
            .context("FINALIZED_INVARIANT: pinned ProgramData missing")?;
        let deployment = &program.deployment;
        if executable.owner != loader
            || data.owner != loader
            || !executable.executable
            || data.executable
            || executable.lamports == 0
            || data.lamports == 0
            || executable.data.len() != 36
            || executable.data[..4] != 2_u32.to_le_bytes()
            || Pubkey::new_from_array(executable.data[4..36].try_into()?).to_string()
                != deployment.program_data
            || data.data.len() < 45
            || data.data[..4] != 3_u32.to_le_bytes()
            || data.data[12] > 1
        {
            bail!("FINALIZED_INVARIANT: program loader, link or flags are invalid");
        }
        let deploy_slot = u64::from_le_bytes(data.data[4..12].try_into()?);
        if deploy_slot < deployment.deploy_slot {
            bail!("FINALIZED_INVARIANT: deployment predates the indexed event history");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use {super::*, dusk_indexer_foundation::sha256_hex};
    fn fixture() -> (DeploymentPin, Vec<Option<Account>>) {
        let mut pin = pinned_deployment().unwrap();
        let loader = Pubkey::from_str("BPFLoaderUpgradeab1e11111111111111111111111").unwrap();
        let mut accounts = Vec::new();
        for program in &mut pin.programs {
            let bytes = [127, 69, 76, 70];
            program.binary.sha256 = sha256_hex(&bytes);
            program.deployment.allocated_binary_bytes = bytes.len();
            let mut executable = 2_u32.to_le_bytes().to_vec();
            executable.extend(
                Pubkey::from_str(&program.deployment.program_data)
                    .unwrap()
                    .to_bytes(),
            );
            accounts.push(Some(Account {
                data: executable,
                owner: loader,
                executable: true,
                lamports: 1,
                rent_epoch: 0,
            }));
            let mut data = 3_u32.to_le_bytes().to_vec();
            data.extend(program.deployment.deploy_slot.to_le_bytes());
            data.push(1);
            data.extend(
                Pubkey::from_str(program.deployment.upgrade_authority.as_ref().unwrap())
                    .unwrap()
                    .to_bytes(),
            );
            data.extend(bytes);
            accounts.push(Some(Account {
                data,
                owner: loader,
                executable: false,
                lamports: 1,
                rent_epoch: 0,
            }));
        }
        (pin, accounts)
    }
    #[test]
    fn loader_checks_reject_changed_program_identity() {
        let (pin, accounts) = fixture();
        let slot = pin.first_slot();
        verify_accounts(&pin, &accounts, slot, slot).unwrap();
        for case in ["link", "owner", "executable", "regressed_slot"] {
            let mut changed = accounts.clone();
            match case {
                "regressed_slot" => changed[1].as_mut().unwrap().data[4..12]
                    .copy_from_slice(&(pin.programs[0].deployment.deploy_slot - 1).to_le_bytes()),
                "link" => changed[0].as_mut().unwrap().data[4] ^= 1,
                "owner" => changed[1].as_mut().unwrap().owner = Pubkey::default(),
                "executable" => changed[0].as_mut().unwrap().executable = false,
                _ => unreachable!(),
            }
            assert!(
                verify_accounts(&pin, &changed, slot, slot).is_err(),
                "{case}"
            );
        }
        let mut headers = accounts;
        for account in headers.iter_mut().flatten() {
            account.data.truncate(45);
        }
        verify_accounts(&pin, &headers, slot, slot).unwrap();
        assert!(verify_accounts(&pin, &headers, slot - 1, slot).is_err());
        headers[1].as_mut().unwrap().data[13] ^= 1;
        assert!(verify_accounts(&pin, &headers, slot, slot).is_ok());
    }
    #[test]
    fn authorized_program_upgrade_preserves_the_event_revision() {
        let (pin, mut accounts) = fixture();
        let slot = pin.first_slot() + 100;
        let program_data = accounts[1].as_mut().unwrap();
        program_data.data[4..12].copy_from_slice(&slot.to_le_bytes());
        program_data.data[13] ^= 1;
        program_data.data[45] ^= 1;
        program_data.data.push(0);
        // A new executable, allocation and authority do not alter the
        // program ID or the vendored event decoder.
        assert!(verify_accounts(&pin, &accounts, slot, slot).is_ok());
    }
    #[test]
    fn an_unattested_deployment_has_no_window() {
        assert!(Attestation::default().window().is_err());
    }
    #[test]
    fn only_a_deployed_lock_starts_unless_a_rehearsal_is_explicit() {
        let revision = PROTOCOL_REVISION;
        assert!(!require_deployed_protocol("deployed", revision, None).unwrap());
        assert!(!require_deployed_protocol("deployed", revision, Some("1")).unwrap());
        let error = require_deployed_protocol("candidate", revision, None).unwrap_err();
        let message = error.to_string();
        assert!(message.contains("\"candidate\""), "{message}");
        assert!(message.contains(revision), "{message}");
        assert!(message.contains(ALLOW_CANDIDATE_PROTOCOL), "{message}");
        assert!(require_deployed_protocol("candidate", revision, Some("1")).unwrap());
        for value in ["", "0", "true", "yes", " 1", "1 ", "01", "11"] {
            assert!(
                require_deployed_protocol("candidate", revision, Some(value)).is_err(),
                "{value:?}"
            );
        }
        // Any other status is refused the same way, and the override admits it.
        assert!(require_deployed_protocol("", revision, None).is_err());
        assert!(require_deployed_protocol("Deployed", revision, None).is_err());
        assert!(require_deployed_protocol("retired", revision, Some("1")).unwrap());
    }
    #[test]
    fn loader_changes_to_a_pinned_deployment_are_detected() {
        let pinned = PinnedDeployments::load().unwrap();
        let (program, program_data) = (pinned.0[0], pinned.0[1]);
        let loader = Pubkey::from_str(UPGRADEABLE_LOADER).unwrap();
        let other = Pubkey::new_unique();
        let keys = [Pubkey::new_unique(), loader, program_data, program, other];
        let upgrade = 3_u32.to_le_bytes();
        let extend = 6_u32.to_le_bytes();
        assert_eq!(
            pinned.changed(&keys, [(1, &[2_u8, 3][..], &upgrade[..])]),
            Some(program_data)
        );
        // Growing ProgramData leaves the code untouched.
        assert_eq!(
            pinned.changed(&keys, [(1, &[2_u8, 3][..], &extend[..])]),
            None
        );
        // Upgrading another program, or any non-loader instruction, is not a change.
        assert_eq!(
            pinned.changed(&keys, [(1, &[4_u8][..], &upgrade[..])]),
            None
        );
        assert_eq!(
            pinned.changed(&keys, [(4, &[2_u8, 3][..], &upgrade[..])]),
            None
        );
        assert_eq!(pinned.changed(&keys, [(1, &[2_u8][..], &[3_u8][..])]), None);
    }
}
