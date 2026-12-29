import { App, Tags } from 'aws-cdk-lib';
import { readFileSync } from 'node:fs';
import { assertDeployableProtocol, FRESH_FLEET_NAMESPACE, FROZEN_PROTOCOL_LOCK, loadParity, loadProtocolIdentity, validateConfig,
  type ReleaseConfig } from '../lib/config.js';
import { NetworkStack, PeeringStack, WestRoutesStack } from '../lib/network.js';
import { DatabaseStack } from '../lib/database.js';
import { RegistryStack, RuntimeSecretsStack, ServicesStack } from '../lib/services.js';
import { AlertsStack } from '../lib/alerts.js';
import { ReleaseAccessStack } from '../lib/release-access.js';

const app = new App();
const configPath = process.env.DUSK_AWS_CONFIG ?? new URL('../release.config.json', import.meta.url);
const config = JSON.parse(readFileSync(configPath, 'utf8')) as ReleaseConfig;
validateConfig(config);
const parity = loadParity();
const common = { crossRegionReferences: true, terminationProtection: true };
const primaryEnv = { account: config.account, region: config.primaryRegion };
const westEnv = { account: config.account, region: config.indexerRegion };
const primary = new NetworkStack(app, 'DuskNetworkSingapore', { ...common, env: primaryEnv, primary: true });
const west = new NetworkStack(app, 'DuskNetworkOregon', { ...common, env: westEnv, primary: false });
const alerts = new AlertsStack(app, 'DuskAlertsSingapore', { ...common, env: primaryEnv, primary: true });
const westAlerts = new AlertsStack(app, 'DuskAlertsOregon', { ...common, env: westEnv, primary: false });
const peering = new PeeringStack(app, 'DuskPeeringSingapore', { ...common, env: primaryEnv, primary, west });
const routes = new WestRoutesStack(app, 'DuskPeeringOregon', { ...common, env: westEnv, west, peering });
const database = new DatabaseStack(app, 'DuskDatabase', { ...common, env: primaryEnv, primary, west, parity });
alerts.attachTo(database);
const registry = new RegistryStack(app, 'DuskRegistry', { ...common, env: primaryEnv });
const mainServices = parity.services.filter(s => !['timescaledb', 'dusk-indexer'].includes(s.name));
const indexerServices = parity.services.filter(s => s.name === 'dusk-indexer');
const mainSecrets = new RuntimeSecretsStack(app, 'DuskSecretsSingapore', { ...common, env: primaryEnv, services: mainServices });
const westSecrets = new RuntimeSecretsStack(app, 'DuskSecretsOregon', { ...common, env: westEnv, services: indexerServices });
// Separate access stacks keep release roles and alarms scoped to one fleet.
new ReleaseAccessStack(app, 'DuskReleaseAccessSingapore', { ...common, env: primaryEnv });
new ReleaseAccessStack(app, 'DuskReleaseAccessSingaporeV2', { ...common, env: primaryEnv, v2: true });

// Foundation creation and secret/image preparation precede task creation.
// Runtime custody and protocol checks remain enforced by the keeper binary.
if (app.node.tryGetContext('services') === true || app.node.tryGetContext('services') === 'true') {
  // The original fleet keeps serving the frozen deployment (its app stays on
  // beta), so it is synthesized with the identity it was released with.
  const frozen = loadProtocolIdentity(FROZEN_PROTOCOL_LOCK);
  const fleet = new ServicesStack(app, 'DuskServicesSingapore', { ...common, env: primaryEnv, network: primary, registry, runtimeSecrets: mainSecrets, specs: mainServices, parity, config, primary: true, protocol: frozen });
  const indexer = new ServicesStack(app, 'DuskIndexerOregon', { ...common, env: westEnv, network: west, registry, runtimeSecrets: westSecrets, specs: indexerServices, parity, config, primary: false, protocol: frozen });
  fleet.addStackDependency(database);
  fleet.addStackDependency(peering);
  indexer.addStackDependency(database);
  indexer.addStackDependency(routes);
  alerts.attachTo(fleet);
  westAlerts.attachTo(indexer);
  // The fresh deployment runs beside it: its own stacks, secrets, cluster,
  // load balancer and hostnames, on the active pin, without keepers (they
  // move with their own release). It never changes the original fleet.
  if (config.freshFleet) {
    const protocol = loadProtocolIdentity();
    const allowCandidate = app.node.tryGetContext('allowCandidateProtocol');
    assertDeployableProtocol(protocol, allowCandidate === true || allowCandidate === 'true');
    // Its keepers run only with their own wallets (freshFleet.kms).
    const freshServices = config.freshFleet.kms ? mainServices : mainServices.filter(s => !s.sourcePublicSettings.KEEPER_PROFILE);
    const freshSecrets = new RuntimeSecretsStack(app, 'DuskSecretsSingaporeV2', { ...common, env: primaryEnv, services: freshServices });
    const freshWestSecrets = new RuntimeSecretsStack(app, 'DuskSecretsOregonV2', { ...common, env: westEnv, services: indexerServices });
    const settings = { namespace: FRESH_FLEET_NAMESPACE, apiHostname: config.freshFleet.apiHostname, grpcHostname: config.freshFleet.grpcHostname,
      certificateArn: config.freshFleet.certificateArn, browserOrigins: config.freshFleet.browserOrigins ?? ['https://v2.omnipair.fi'],
      kms: config.freshFleet.kms, hlpRecoveryMarket: config.freshFleet.hlpRecoveryMarket };
    const freshFleet = new ServicesStack(app, 'DuskServicesSingaporeV2', { ...common, env: primaryEnv, network: primary, registry, runtimeSecrets: freshSecrets,
      specs: freshServices, parity, config, primary: true, protocol, fleet: settings });
    const freshIndexer = new ServicesStack(app, 'DuskIndexerOregonV2', { ...common, env: westEnv, network: west, registry, runtimeSecrets: freshWestSecrets,
      specs: indexerServices, parity, config, primary: false, protocol, fleet: settings });
    // No dependency on DuskDatabase: it already serves the original fleet, and
    // a deploy that selected it would re-resolve its host's latest-AMI
    // parameter, which can replace the shared database host.
    freshFleet.addStackDependency(peering);
    freshIndexer.addStackDependency(routes);
  }
}
Tags.of(app).add('Project', 'Dusk');
Tags.of(app).add('Environment', 'mainnet');
for (const stack of app.node.children) {
  if ('templateOptions' in stack) {
    const options = stack.templateOptions as { description?: string };
    options.description = 'Dusk mainnet Railway service parity: existing Helius, one instance per service, TimescaleDB, encrypted backups and isolated keeper IAM roles.';
  }
}
