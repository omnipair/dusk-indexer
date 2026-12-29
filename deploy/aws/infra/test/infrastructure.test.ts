import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { NetworkStack, PeeringStack, WestRoutesStack } from '../lib/network.js';
import { DatabaseStack } from '../lib/database.js';
import { RegistryStack, RuntimeSecretsStack, ServicesStack } from '../lib/services.js';
import { AlertsStack } from '../lib/alerts.js';
import { prepareApiRelease, protocolReleaseProblem, V2_API_RELEASE } from '../lib/api-release.js';
import { FRESH_DATABASE, FRESH_KEEPER_DATABASE, freshRuntimeSecret } from '../lib/fresh-fleet.js';
import { assertDeployableProtocol, browserOriginsFor, FRESH_FLEET_NAMESPACE, FROZEN_PROTOCOL_LOCK, loadParity, loadProtocolIdentity, validateConfig, type ReleaseConfig } from '../lib/config.js';

const config = JSON.parse(readFileSync(new URL('../release.config.example.json', import.meta.url), 'utf8')) as ReleaseConfig;
const context = JSON.parse(readFileSync(new URL('../cdk.context.json', import.meta.url), 'utf8'));
context['@aws-cdk/core:defaultCrossStackReferences'] = 'strong';

test('service parity, immutable images, network boundaries and isolated signer permissions survive synthesis', () => {
  validateConfig(config);
  const app = new App({ context });
  const parity = loadParity();
  const common = { crossRegionReferences: true, terminationProtection: true };
  const primaryEnv = { account: config.account, region: config.primaryRegion };
  const westEnv = { account: config.account, region: config.indexerRegion };
  const primary = new NetworkStack(app, 'Primary', { ...common, env: primaryEnv, primary: true });
  const west = new NetworkStack(app, 'West', { ...common, env: westEnv, primary: false });
  const peer = new PeeringStack(app, 'Peer', { ...common, env: primaryEnv, primary, west });
  new WestRoutesStack(app, 'Routes', { ...common, env: westEnv, west, peering: peer });
  const database = new DatabaseStack(app, 'Database', { ...common, env: primaryEnv, primary, west, parity });
  const registry = new RegistryStack(app, 'Registry', { ...common, env: primaryEnv });
  const mainSpecs = parity.services.filter(s => !['timescaledb', 'dusk-indexer'].includes(s.name));
  const westSpecs = parity.services.filter(s => s.name === 'dusk-indexer');
  const mainSecrets = new RuntimeSecretsStack(app, 'Secrets', { ...common, env: primaryEnv, services: mainSpecs });
  const westSecrets = new RuntimeSecretsStack(app, 'WestSecrets', { ...common, env: westEnv, services: westSpecs });
  const browserOrigins = ['https://beta.omnipair.fi', 'https://dusk-webapp-git-feat-test-omnipair.vercel.app'];
  const expectedOrigins = [...browserOrigins, 'https://v2.omnipair.fi'].join(',');
  const hlpRecoveryMarket = 'GWrmPqBcmBgX3fcE3GPA6xgCUP3Cbd4DRvXHyfwu1795';
  const partnerOrigins = { 'https://partner.example': 16 };
  const protocol = loadProtocolIdentity();
  const fleet = new ServicesStack(app, 'Fleet', { ...common, env: primaryEnv, network: primary, registry, runtimeSecrets: mainSecrets, specs: mainSpecs, parity, config: { ...config, browserOrigins, partnerOrigins, hlpRecoveryMarket }, primary: true, protocol });
  const indexer = new ServicesStack(app, 'Indexer', { ...common, env: westEnv, network: west, registry, runtimeSecrets: westSecrets, specs: westSpecs, parity, config, primary: false, protocol });
  app.synth();
  const fleetTemplate = Template.fromStack(fleet);
  const indexerTemplate = Template.fromStack(indexer);
  fleetTemplate.resourceCountIs('AWS::ECS::Service', 12);
  const fleetServices = Object.entries(fleetTemplate.findResources('AWS::ECS::Service')) as [string, any][];
  const apiService = fleetServices.find(([name]) => name.startsWith('duskapiService'))!;
  const grpcService = fleetServices.find(([name]) => name.startsWith('duskgrpcService'))!;
  assert.ok(grpcService[1].DependsOn.includes(apiService[0]), 'gRPC must discover the API endpoint after its service is created');
  const fleetTasks = Object.values(fleetTemplate.findResources('AWS::ECS::TaskDefinition')) as any[];
  const apiTask = fleetTasks.find(task => task.Properties.ContainerDefinitions[0].Name === 'dusk-api')!;
  const grpcTask = fleetTasks.find(task => task.Properties.ContainerDefinitions[0].Name === 'dusk-grpc')!;
  for (const task of fleetTasks) {
    const container = task.Properties.ContainerDefinitions[0];
    const market = container.Environment.find((entry:any) => entry.Name === 'KEEPER_HLP_MARKET');
    if (container.Name === 'dusk-hlp-recovery') assert.equal(market?.Value,hlpRecoveryMarket);
    else assert.equal(market,undefined,'hLP market selection must not leak to another profile');
  }
  assert.equal(apiTask.Properties.ContainerDefinitions[0].Environment.find((entry: any) => entry.Name === 'CORS_ORIGIN').Value, expectedOrigins);
  assert.equal(grpcTask.Properties.ContainerDefinitions[0].Environment.find((entry: any) => entry.Name === 'ALLOWED_ORIGINS').Value, expectedOrigins);
  assert.equal(apiTask.Properties.ContainerDefinitions[0].Environment.find((entry: any) => entry.Name === 'DUSK_PARTNER_ORIGINS').Value, 'https://partner.example=16');
  for (const task of fleetTasks) {
    const environment = task.Properties.ContainerDefinitions[0].Environment as any[];
    const partners = environment.find(entry => entry.Name === 'DUSK_PARTNER_ORIGINS')?.Value;
    const admitsBrowsers = environment.some(entry => entry.Name === 'CORS_ORIGIN');
    assert.equal(partners, admitsBrowsers ? 'https://partner.example=16' : undefined, 'partner budgets travel with the browser allowlist');
  }
  assert.ok(apiTask.Properties.ContainerDefinitions[0].Secrets.some((s:any)=>s.Name==='DUSK_VERCEL_WEBHOOK_SECRET'));
  for (const task of fleetTasks.filter(t=>t!==apiTask))
    assert.ok(!task.Properties.ContainerDefinitions[0].Secrets.some((s:any)=>s.Name==='DUSK_VERCEL_WEBHOOK_SECRET'),'callback authority belongs only to the API');
  assert.equal(apiTask.Properties.Cpu, '1280', 'API task keeps one core plus Service Connect headroom');
  assert.equal(apiTask.Properties.ContainerDefinitions[0].Cpu, 1024);
  const reservedCpu = fleetTasks.reduce((sum, task) => sum + (task.Properties.Cpu
    ? Number(task.Properties.Cpu) : task.Properties.ContainerDefinitions.reduce((n: number, c: any) => n + (c.Cpu ?? 0), 0)), 0);
  assert.ok(reservedCpu <= 2048, 'all twelve services must still fit on one two-core app host');
  const alarms = Object.entries(fleetTemplate.findResources('AWS::CloudWatch::Alarm')) as [string, any][];
  const snapshotMemory = alarms.find(([name]) => name.startsWith('duskportfoliosnapshotsMemoryUtilizationHigh'))![1].Properties;
  assert.equal(snapshotMemory.Threshold,85);
  assert.equal(snapshotMemory.EvaluationPeriods,3);
  assert.equal(snapshotMemory.Metrics.find((metric:any)=>metric.Expression)?.Expression,'reserved * 0.125');
  const keeperMemory = alarms.find(([name]) => name.startsWith('dusklendingkeeperMemoryUtilizationHigh'))![1].Properties;
  assert.equal(keeperMemory.Metrics.find((metric:any)=>metric.Expression)?.Expression,'reserved * 0.0625');
  const apiMemory = alarms.find(([name]) => name.startsWith('duskapiMemoryUtilizationHigh'))![1].Properties;
  assert.equal(apiMemory.MetricName,'MemoryUtilization','Service Connect task alarms retain their complete task-memory denominator');
  assert.ok(fleetTasks.every(t => t.Properties.NetworkMode === 'bridge' && t.Properties.RequiresCompatibilities.includes('EC2')));
  const capacity = Object.values(fleetTemplate.findResources('AWS::AutoScaling::AutoScalingGroup')) as any[];
  fleetTemplate.resourceCountIs('AWS::AutoScaling::LaunchConfiguration', 0);
  fleetTemplate.resourceCountIs('AWS::EC2::LaunchTemplate', 1);
  const appLaunch = Object.values(fleetTemplate.findResources('AWS::EC2::LaunchTemplate'))[0] as any;
  const appRoot = appLaunch.Properties.LaunchTemplateData.BlockDeviceMappings.find((mapping: any) => mapping.DeviceName === '/dev/xvda');
  assert.ok(appRoot.Ebs.VolumeSize >= 30, 'ECS-optimized AL2023 cannot launch below its root snapshot size');
  assert.equal(appRoot.Ebs.Encrypted, true);
  assert.equal(capacity.length, 1);
  assert.equal(capacity[0].Properties.MinSize, '1');
  assert.equal(capacity[0].Properties.MaxSize, '2');
  const fleetSerialized = JSON.stringify(fleetTemplate.toJSON());
  assert.ok(fleetSerialized.includes('t3a.medium'));
  assert.ok(fleetSerialized.includes('169.254.169.254/32'));
  assert.ok(!fleetSerialized.includes('"Privileged":true'));
  const webTargets = Object.entries(fleetTemplate.findResources('AWS::ElasticLoadBalancingV2::TargetGroup')) as [string, any][];
  const apiTarget = webTargets.find(([, resource]) => resource.Properties.Port === 3000);
  // Every live image serves the status route; /healthz exists only in images
  // built from this change, so the probe moves in a later change.
  assert.equal(apiTarget?.[1].Properties.HealthCheckPath, '/api/dusk/v1/status');
  const apiApp = readFileSync(new URL('../../../../api/src/app.ts', import.meta.url), 'utf8');
  assert.match(apiApp, /app\.get\('\/healthz'/);
  const apiRoutes = readFileSync(new URL('../../../../api/src/routes/v1/duskRoutes.ts', import.meta.url), 'utf8');
  assert.match(apiRoutes, /router\.get\(\s*'\/status'/, 'ALB probe must be a registered readiness route');
  const webTarget = webTargets.find(([, resource]) => resource.Properties.Port === 50051 && resource.Properties.ProtocolVersion === 'HTTP1');
  assert.ok(webTarget);
  const listenerRules = Object.values(fleetTemplate.findResources('AWS::ElasticLoadBalancingV2::ListenerRule')) as any[];
  const preflight = listenerRules.find(rule => rule.Properties.Conditions.some((condition: any) => condition.Field === 'http-request-method' && condition.HttpRequestMethodConfig.Values.includes('OPTIONS')));
  assert.ok(preflight, 'gRPC-Web preflight needs an HTTP/1 route before native gRPC');
  assert.ok(preflight.Properties.Conditions.some((condition: any) => condition.Field === 'host-header' && condition.HostHeaderConfig.Values.includes('grpc.dusk.omnipair.fi')));
  assert.equal(preflight.Properties.Actions[0].TargetGroupArn.Ref, webTarget[0]);
  indexerTemplate.resourceCountIs('AWS::ECS::Service', 1);
  assert.equal(parity.services.length, 14);
  for (const template of [fleetTemplate, indexerTemplate]) {
    const tasks = Object.values(template.findResources('AWS::ECS::TaskDefinition')) as any[];
    for (const task of tasks) {
      const container = task.Properties.ContainerDefinitions[0];
      assert.equal(container.Image['Fn::Join'][0], '@');
      assert.equal(container.Environment.find((e: any) => e.Name === 'DUSK_CLUSTER').Value, 'mainnet-beta');
      // Every task runs exactly the vendored lock's identity, never a literal.
      for (const [name, value] of [['DUSK_PROTOCOL_REVISION', protocol.revision], ['DUSK_PROGRAM_ID', protocol.programId], ['DUSK_IDL_HASH', protocol.idlHash]])
        assert.equal(container.Environment.find((e: any) => e.Name === name).Value, value);
      assert.equal(container.Environment.find((e: any) => e.Name === 'DUSK_ALLOW_CANDIDATE_PROTOCOL'), undefined, 'production never admits a candidate pin');
      assert.equal(container.Environment.find((e: any) => e.Name === 'DUSK_DEVNET_MOCK_ORACLE_ENABLED').Value, 'false');
      const profile = container.Environment.find((e: any) => e.Name === 'KEEPER_PROFILE');
      if (profile) {
        assert.deepEqual(container.Environment.find((e: any) => e.Name === 'KEEPER_MODE').Value, { Ref: 'KeeperMode' });
        const parameters = template.toJSON().Parameters;
        assert.equal(parameters.KeeperMode.Default, 'shadow');
        assert.deepEqual(parameters.KeeperMode.AllowedValues, ['shadow','live']);
        const environment = Object.fromEntries(container.Environment.map((e:any)=>[e.Name,e.Value]));
        if (profile.Value !== 'sentinel') {
          assert.equal(environment.KEEPER_RISK_POLICY,'/app/config/risk-policy.json');
          assert.equal(environment.KEEPER_MINIMUM_LAMPORTS,'50000000');
          assert.equal(environment.KEEPER_MAX_SENDS_PER_PASS,'1');
        }
        const ceilingFields: Record<string,string[]> = {
          lending:['KEEPER_FLASH_MAX_REPAY','KEEPER_FLASH_MAX_PAYMENT_DEBIT'],
          leverage:['KEEPER_FLASH_MAX_REPAY','KEEPER_FLASH_MAX_PAYMENT_DEBIT'],
          'hlp-recovery':['KEEPER_HLP_MAX_SOCIALIZED_LOSS','KEEPER_HLP_MAX_PAYMENT_DEBIT'],
          'auction-arbitrage':['KEEPER_AUCTION_MAX_SOLD','KEEPER_AUCTION_MAX_PAYMENT'],
        };
        for (const field of ceilingFields[profile.Value] ?? [])
          assert.equal(environment[field],'18446744073709551615','retain the explicit owner-selected inventory ceiling');
        if (['lending','leverage'].includes(profile.Value)) assert.equal(environment.KEEPER_FLASH_SETTLEMENT,'inventory');
        const taskEntry = Object.entries(template.findResources('AWS::ECS::TaskDefinition'))
          .find(([,t]:any)=>t.Properties.ContainerDefinitions[0].Name===container.Name);
        const signingService = Object.values(template.findResources('AWS::ECS::Service'))
          .find((s:any)=>s.Properties.TaskDefinition.Ref===taskEntry?.[0]) as any;
        assert.equal(signingService.Properties.AvailabilityZoneRebalancing,'DISABLED');
        assert.equal(signingService.Properties.DeploymentConfiguration.MinimumHealthyPercent,0);
        assert.equal(signingService.Properties.DeploymentConfiguration.MaximumPercent,100);
        if (profile.Value==='sentinel') {
          assert.ok(!container.Environment.some((e:any)=>['SIGNER_PROVIDER','SIGNER_KEY_ID','KEEPER_RISK_POLICY'].includes(e.Name)));
          assert.ok(!(container.Secrets??[]).some((s:any)=>s.Name==='DATABASE_URL'));
        }
      }
      const providerSecrets = (container.Secrets ?? []).filter((secret: any) => ['JUPITER_API_KEY', 'BIRDEYE_API_KEY'].includes(secret.Name));
      if (['dusk-api', 'dusk-prices'].includes(container.Name)) {
        assert.deepEqual(providerSecrets.map((secret: any) => secret.Name).sort(), ['BIRDEYE_API_KEY', 'JUPITER_API_KEY']);
      } else assert.equal(providerSecrets.length, 0);
    }
  }
  const statements = (Object.values(fleetTemplate.findResources('AWS::IAM::Policy')) as any[])
    .flatMap(policy => policy.Properties.PolicyDocument.Statement);
  const serviceConnectPoll = statements.find(s => s.Action === 'ecs:Poll' && !s.Condition);
  assert.ok(serviceConnectPoll, 'Service Connect needs polling independent of the ordinary cluster context');
  assert.equal(serviceConnectPoll.Resource, '*');
  const signing = statements.filter(s => s.Action === 'kms:Sign');
  assert.equal(signing.length, 5);
  assert.equal(new Set(signing.map(s => s.Resource)).size, 5);
  for (const statement of signing) {
    assert.match(statement.Resource, /^arn:aws:kms:us-east-1:009853298730:key\//);
    assert.deepEqual(statement.Condition, { StringEquals: { 'kms:SigningAlgorithm': 'ED25519_SHA_512', 'kms:MessageType': 'RAW' } });
  }
  for (const stack of [primary, west]) {
    const resources = Template.fromStack(stack).toJSON().Resources;
    for (const resource of Object.values(resources) as any[]) {
      const rules = resource.Type === 'AWS::EC2::SecurityGroup' ? resource.Properties.SecurityGroupIngress ?? []
        : resource.Type === 'AWS::EC2::SecurityGroupIngress' ? [resource.Properties] : [];
      for (const rule of rules) assert.ok(!['0.0.0.0/0', '::/0'].includes(rule.CidrIp ?? rule.CidrIpv6));
    }
  }
  const db = Template.fromStack(database).toJSON().Resources;
  const volume = Object.values(db).find((r: any) => r.Type === 'AWS::EC2::Volume') as any;
  assert.equal(volume.Properties.Encrypted, true);
  assert.equal(volume.DeletionPolicy, 'Retain');
  const instance = Object.values(db).find((r: any) => r.Type === 'AWS::EC2::Instance') as any;
  assert.equal(instance.Properties.InstanceType, 't3a.xlarge');
  const launchTemplate = Object.values(db).find((r: any) => r.Type === 'AWS::EC2::LaunchTemplate') as any;
  assert.equal(launchTemplate.Properties.LaunchTemplateData.MetadataOptions.HttpTokens, 'required');
  const bucket = Object.values(db).find((r: any) => r.Type === 'AWS::S3::Bucket') as any;
  assert.equal(bucket.DeletionPolicy, 'Retain');
  assert.equal(bucket.Properties.VersioningConfiguration.Status, 'Enabled');
  assert.deepEqual(bucket.Properties.PublicAccessBlockConfiguration, {
    BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true,
  });
  const publishers = Object.values(Template.fromStack(registry).findResources('AWS::IAM::Role')) as any[];
  const subjects = publishers.filter(r => r.Properties.AssumeRolePolicyDocument.Statement.some((s: any) => s.Action === 'sts:AssumeRoleWithWebIdentity'))
    .map(r => r.Properties.AssumeRolePolicyDocument.Statement[0].Condition.StringEquals['token.actions.githubusercontent.com:sub']);
  assert.deepEqual(subjects.sort(), ['repo:omnipair@205608207/dusk-indexer@1335315149:ref:refs/heads/main', 'repo:omnipair@205608207/dusk-keepers@1335315268:ref:refs/heads/main']);
});

test('include V2 exactly once by default and when reusing an existing release list', () => {
  const v2 = 'https://v2.omnipair.fi';
  assert.deepEqual(browserOriginsFor({}), ['https://beta.omnipair.fi', v2]);
  const browserOrigins = [v2, 'https://preview.omnipair.fi'];
  assert.deepEqual(browserOriginsFor({ browserOrigins }), browserOrigins);
  assert.throws(() => validateConfig({ ...config, browserOrigins: [] }), /Invalid existing browser origins/);
  assert.throws(() => validateConfig({ ...config, browserOrigins: ['https://beta.omnipair.fi'], partnerOrigins: { [v2]: 16 } }), /Partner origins/);
});

test('configuration rejects shared wallets, extra signers and mismatched geography', () => {
  const copy = () => structuredClone(config) as any;
  const shared = copy(); shared.kms.leverage = shared.kms.lending;
  assert.throws(() => validateConfig(shared), /distinct/);
  const extra = copy(); extra.kms.sentinel = extra.kms.lending;
  assert.throws(() => validateConfig(extra), /distinct/);
  const wrong = copy(); wrong.primaryRegion = 'us-east-1';
  assert.throws(() => validateConfig(wrong), /Railway/);
  for (const origin of ['*', 'https://*.vercel.app', 'https://beta.omnipair.fi/path', 'http://beta.omnipair.fi']) {
    const invalid = copy(); invalid.browserOrigins = [origin];
    assert.throws(() => validateConfig(invalid), /exact HTTPS/);
  }
  for (const origin of ['*', 'http://partner.example', 'https://partner.example/', 'https://beta.omnipair.fi', 'https://v2.omnipair.fi']) {
    const invalid = copy(); invalid.partnerOrigins = { [origin]: 16 };
    assert.throws(() => validateConfig(invalid), /Partner origins/);
  }
  for (const sockets of [0, 33, 1.5]) {
    const invalid = copy(); invalid.partnerOrigins = { 'https://partner.example': sockets };
    assert.throws(() => validateConfig(invalid), /Partner socket budgets/);
  }
  const partner = copy(); partner.partnerOrigins = { 'https://partner.example': 16 };
  assert.doesNotThrow(() => validateConfig(partner));
});

test('hLP market configuration rejects URLs and malformed addresses', () => {
  for (const hlpRecoveryMarket of ['', 'https://example.com', 'not a market', '0'.repeat(44)])
    assert.throws(() => validateConfig({ ...config,hlpRecoveryMarket }),/Solana public address/);
});

test('approved budget and notification destinations stay separate from source material', () => {
  const app = new App({ context });
  const alerts = new AlertsStack(app, 'DuskAlertsTest', { env: { account: config.account, region: config.primaryRegion }, primary: true });
  const stack = new AlertsStack(app, 'DuskAlertsWestTest', { env: { account: config.account, region: config.indexerRegion }, primary: false });
  const template = Template.fromStack(alerts).toJSON();
  const budget = Object.values(template.Resources).find((r: any) => r.Type === 'AWS::Budgets::Budget') as any;
  assert.deepEqual(budget.Properties.Budget.BudgetLimit, { Amount: 400, Unit: 'USD' });
  for (const key of ['AlertEmail1', 'AlertEmail2']) {
    assert.equal(template.Parameters[key].NoEcho, true);
    assert.equal(template.Parameters[key].Default, '');
  }
  Template.fromStack(stack).resourceCountIs('AWS::Budgets::Budget', 0);
  const policy = JSON.parse(readFileSync(new URL('../bootstrap-execution-policy.json', import.meta.url), 'utf8'));
  assert.ok(policy.Statement.some((s: any) => s.Effect === 'Deny' && s.Action.includes('kms:Sign') && s.Action.includes('kms:ScheduleKeyDeletion')));
});

test('services deploy only a release verified on chain; a candidate synthesizes only on request', () => {
  const protocol = loadProtocolIdentity();
  assert.ok(['candidate', 'deployed'].includes(protocol.status));
  assert.doesNotThrow(() => assertDeployableProtocol({ ...protocol, status: 'deployed' }, false));
  assert.throws(() => assertDeployableProtocol({ ...protocol, status: 'candidate' }, false), /is candidate; its programs are not verified on chain/);
  assert.throws(() => assertDeployableProtocol({ ...protocol, status: 'unknown' }, false), /not verified/);
  assert.doesNotThrow(() => assertDeployableProtocol({ ...protocol, status: 'candidate' }, true));
});

test('the fresh fleet runs beside the original one: own namespace, hostnames, certificate and origins, no keepers', () => {
  const app = new App({ context });
  const parity = loadParity();
  const env = { account: config.account, region: config.primaryRegion };
  const network = new NetworkStack(app, 'Primary', { env, primary: true });
  const registry = new RegistryStack(app, 'Registry', { env });
  const specs = parity.services.filter(s => !['timescaledb', 'dusk-indexer'].includes(s.name) && !s.sourcePublicSettings.KEEPER_PROFILE);
  const runtimeSecrets = new RuntimeSecretsStack(app, 'FreshSecrets', { env, services: specs });
  const certificateArn = `arn:aws:acm:${config.primaryRegion}:${config.account}:certificate/00000000-0000-4000-8000-000000000000`;
  const fresh = new ServicesStack(app, 'Fresh', { env, network, registry, runtimeSecrets, specs, parity, config, primary: true,
    protocol: loadProtocolIdentity(), fleet: { namespace: FRESH_FLEET_NAMESPACE, apiHostname: 'api.v2.dusk.omnipair.fi',
      grpcHostname: 'grpc.v2.dusk.omnipair.fi', certificateArn, browserOrigins: ['https://v2.omnipair.fi'] } });
  const template = Template.fromStack(fresh), text = JSON.stringify(template.toJSON());
  assert.ok(!text.includes('dusk-mainnet.internal') && !text.includes('"api.dusk.omnipair.fi"') && !text.includes('"grpc.dusk.omnipair.fi"'),
    'nothing of the original fleet is named');
  assert.ok(text.includes('dusk-v2.internal') && text.includes('api.v2.dusk.omnipair.fi') && text.includes('grpc.v2.dusk.omnipair.fi') && text.includes(certificateArn));
  const tasks = Object.values(template.findResources('AWS::ECS::TaskDefinition')) as any[];
  const environments = tasks.map(task => Object.fromEntries(task.Properties.ContainerDefinitions[0].Environment.map((e: any) => [e.Name, e.Value])));
  assert.ok(environments.every(e => !e.KEEPER_PROFILE), 'keepers move with their own release');
  assert.ok(environments.every(e => e.DUSK_PROGRAM_ID === loadProtocolIdentity().programId));
  assert.equal(environments.find(e => e.ALLOWED_ORIGINS)!.DUSK_API_URL, 'http://api.dusk-v2.internal:3000');
  assert.equal(environments.find(e => e.CORS_ORIGIN)!.CORS_ORIGIN, 'https://v2.omnipair.fi');
  // Its pools fit the 30 sessions of dusk_mainnet_v2 beside the indexer's 5 and its migration session.
  const pools = environments.map(e => Number(e.DUSK_DB_POOL_MAX ?? 0));
  assert.equal(environments.filter(e => e.DUSK_DB_POOL_MAX).length, 6);
  assert.ok(pools.reduce((a, b) => a + b, 0) + 5 <= 30);
  const probes = (Object.values(template.findResources('AWS::ElasticLoadBalancingV2::TargetGroup')) as any[]).filter(t => t.Properties.Port === 3000);
  assert.deepEqual(probes.map(t => t.Properties.HealthCheckPath), ['/healthz']);
});

test('the original fleet keeps the frozen identity it was released with', () => {
  const frozen = loadProtocolIdentity(FROZEN_PROTOCOL_LOCK), active = loadProtocolIdentity();
  assert.deepEqual([frozen.status, frozen.revision, frozen.programId], ['deployed', 'mainnet-2026-11-19', 'DuskWhswJYrzABDn8GqQD191X9RobRi5jhgGntXEdnKj']);
  assert.notEqual(frozen.programId, active.programId);
});

test('a fresh fleet needs its own hostnames and a certificate of this account and region', () => {
  const certificateArn = `arn:aws:acm:${config.primaryRegion}:${config.account}:certificate/00000000-0000-4000-8000-000000000000`;
  const fresh = { apiHostname: 'api.v2.dusk.omnipair.fi', grpcHostname: 'grpc.v2.dusk.omnipair.fi', certificateArn };
  validateConfig({ ...config, freshFleet: fresh });
  for (const bad of [{ apiHostname: 'api.dusk.omnipair.fi' }, { grpcHostname: 'api.v2.dusk.omnipair.fi' }, { apiHostname: 'https://x.y' },
    { certificateArn: certificateArn.replace(config.primaryRegion, 'us-east-1') }, { browserOrigins: ['http://v2.omnipair.fi'] }])
    assert.throws(() => validateConfig({ ...config, freshFleet: { ...fresh, ...bad } }));
});

test('the fresh fleet copies runtime settings and names only its own database', () => {
  const original = JSON.stringify({ DATABASE_URL: 'postgresql://dusk_app:secret@db.dusk.omnipair.fi:5432/dusk_mainnet?sslmode=verify-full', DUSK_RPC_URL: 'https://rpc.example', JUPITER_API_KEY: 'k' });
  const fresh = JSON.parse(freshRuntimeSecret(original));
  assert.equal(new URL(fresh.DATABASE_URL).pathname, `/${FRESH_DATABASE}`);
  assert.equal(new URL(fresh.DATABASE_URL).searchParams.get('sslmode'), 'verify-full');
  assert.equal(fresh.DUSK_RPC_URL, 'https://rpc.example');
  assert.equal(fresh.JUPITER_API_KEY, 'k');
  assert.throws(() => freshRuntimeSecret(JSON.stringify({ DATABASE_URL: 'postgresql://u@h:5432/dusk_keeper_mainnet' })), /another database/);
  assert.equal(freshRuntimeSecret(JSON.stringify({ SOLANA_RPC_HTTP_URL: 'x' })), JSON.stringify({ SOLANA_RPC_HTTP_URL: 'x' }));
});

const freshKms = Object.fromEntries(['lending', 'leverage', 'hlp-recovery', 'auction-arbitrage', 'lifecycle'].map((profile, i) => [profile, {
  keyArn: `arn:aws:kms:us-east-1:${config.account}:key/00000000-0000-4000-8000-00000000000${i + 1}`,
  publicKey: `${'Fresh'.padEnd(31, 'A')}${i + 1}`,
}]));
const freshMarket = 'NewMarket1111111111111111111111111111111111';

function freshKeeperFleet(fleetKms?: typeof freshKms) {
  const app = new App({ context });
  const parity = loadParity();
  const env = { account: config.account, region: config.primaryRegion };
  const network = new NetworkStack(app, 'Primary', { env, primary: true });
  const registry = new RegistryStack(app, 'Registry', { env });
  const specs = parity.services.filter(s => !['timescaledb', 'dusk-indexer'].includes(s.name));
  const runtimeSecrets = new RuntimeSecretsStack(app, 'FreshSecrets', { env, services: specs });
  const certificateArn = `arn:aws:acm:${config.primaryRegion}:${config.account}:certificate/00000000-0000-4000-8000-000000000000`;
  return new ServicesStack(app, 'Fresh', { env, network, registry, runtimeSecrets, specs, parity, config, primary: true,
    protocol: loadProtocolIdentity(), fleet: { namespace: FRESH_FLEET_NAMESPACE, apiHostname: 'api.v2.dusk.omnipair.fi',
      grpcHostname: 'grpc.v2.dusk.omnipair.fi', certificateArn, browserOrigins: ['https://v2.omnipair.fi'], kms: fleetKms, hlpRecoveryMarket: freshMarket } });
}

test('V2 API release rolls only the API and its four workers, preserving every keeper mode', () => {
  const template = Template.fromStack(freshKeeperFleet(freshKms)).toJSON() as Parameters<typeof prepareApiRelease>[0];
  const parameters = Object.keys(template.Parameters!).map(ParameterKey => ({
    ParameterKey, ParameterValue: ParameterKey === 'apiImageDigest' ? 'sha256:' + 'a'.repeat(64) : 'retained',
  }));
  const plan = prepareApiRelease(template, parameters, 'sha256:' + 'b'.repeat(64));
  assert.deepEqual(Object.values(plan.imageContainers).flat().sort(),
    ['dusk-api', 'dusk-market-activity', 'dusk-portfolio-snapshots', 'dusk-prices', 'dusk-yield-claims']);
  assert.equal(Object.keys(plan.services).length, 5);
  assert.equal(plan.keepers.length, 12);
  assert.equal(plan.parameters.filter(p => p.ParameterKey.startsWith('KeeperMode') && p.UsePreviousValue).length, 6);
  assert.deepEqual(plan.parameters.filter(p => !p.UsePreviousValue).map(p => p.ParameterKey), ['apiImageDigest']);
  const container = template.Resources[plan.apiTask].Properties.ContainerDefinitions.find((c: any) => c.Name === 'dusk-api');
  const live = Object.fromEntries(container.Environment.map((v: any) => [v.Name, v.Value]));
  const pin = readFileSync(new URL('../../../../protocol/protocol.lock.json', import.meta.url), 'utf8');
  const problem = protocolReleaseProblem(pin, live);
  if (loadProtocolIdentity().status === 'deployed') assert.equal(problem, null);
  else assert.match(problem!, /not verified/);
  assert.ok(JSON.stringify(template).includes(new URL(V2_API_RELEASE.statusUrl).hostname));
});

test('fresh fleet keepers sign only with their own wallets, each profile switched on its own', () => {
  const template = Template.fromStack(freshKeeperFleet(freshKms)), text = JSON.stringify(template.toJSON());
  for (const identity of Object.values(config.kms))
    assert.ok(!text.includes(identity.keyArn) && !text.includes(identity.publicKey), 'never an original keeper wallet');
  if (config.hlpRecoveryMarket) assert.ok(!text.includes(config.hlpRecoveryMarket), 'never the original hLP market');
  const tasks = Object.values(template.findResources('AWS::ECS::TaskDefinition')) as any[];
  const keepers = tasks.map(task => task.Properties.ContainerDefinitions[0].Environment)
    .map((env: any[]) => ({ values: Object.fromEntries(env.map(e => [e.Name, e.Value])) }))
    .filter(k => k.values.KEEPER_PROFILE);
  assert.equal(keepers.length, 6);
  const parameters = template.toJSON().Parameters;
  assert.equal(parameters.KeeperMode, undefined, 'no shared switch');
  for (const { values } of keepers) {
    const profile = values.KEEPER_PROFILE;
    const id = `KeeperMode${profile.split('-').map((p: string) => p[0].toUpperCase() + p.slice(1)).join('')}`;
    assert.equal(parameters[id].Default, 'shadow');
    assert.deepEqual(values.KEEPER_MODE, { Ref: id });
    assert.equal(values.DUSK_PROGRAM_ID, loadProtocolIdentity().programId);
    // The keeper reads its lock, contracts and layouts only from its image.
    for (const name of ['DUSK_PROTOCOL_LOCK', 'DUSK_INSTRUCTION_CONTRACT', 'DUSK_ACCOUNT_LAYOUT', 'DUSK_ACCOUNT_RESOLUTION', 'DUSK_ORDER_LAYOUT', 'KEEPER_LIQUIDATION_LOOKUP_TABLE'])
      assert.equal(values[name], undefined, `${profile} must not set ${name}`);
    if (profile === 'sentinel') { assert.equal(values.SIGNER_KEY_ID, undefined); continue; }
    assert.equal(values.SIGNER_KEY_ID, freshKms[profile].keyArn);
    assert.equal(values.KEEPER_SIGNER_PUBLIC_KEY, freshKms[profile].publicKey);
    if (profile === 'hlp-recovery') assert.equal(values.KEEPER_HLP_MARKET, freshMarket);
  }
  const signing = (Object.values(template.findResources('AWS::IAM::Policy')) as any[])
    .flatMap(policy => policy.Properties.PolicyDocument.Statement)
    .filter((s: any) => [s.Action].flat().some((a: string) => a.startsWith('kms:')));
  assert.equal(signing.length, 10, 'GetPublicKey and Sign for each of five signers');
  assert.ok(signing.every((s: any) => Object.values(freshKms).some(identity => s.Resource === identity.keyArn)), 'each on one fresh key');
});

test('fresh fleet keepers never fall back to the original wallets', () => {
  assert.throws(() => freshKeeperFleet(undefined), /Missing KMS identity/);
});

test('the fresh fleet keepers need their own keys, wallets and market', () => {
  const certificateArn = `arn:aws:acm:${config.primaryRegion}:${config.account}:certificate/00000000-0000-4000-8000-000000000000`;
  const fresh = { apiHostname: 'api.v2.dusk.omnipair.fi', grpcHostname: 'grpc.v2.dusk.omnipair.fi', certificateArn };
  validateConfig({ ...config, freshFleet: { ...fresh, kms: freshKms, hlpRecoveryMarket: freshMarket } });
  assert.throws(() => validateConfig({ ...config, freshFleet: { ...fresh, kms: config.kms } }), /their own KMS keys/);
  assert.throws(() => validateConfig({ ...config, freshFleet: { ...fresh, kms: { ...freshKms, lending: config.kms.lending } } }), /their own KMS keys/);
  assert.throws(() => validateConfig({ ...config, freshFleet: { ...fresh, kms: { ...freshKms, lending: { ...freshKms.lending, publicKey: config.kms.lending.publicKey } } } }), /their own KMS keys/);
  assert.throws(() => validateConfig({ ...config, freshFleet: { ...fresh, kms: { ...freshKms, lending: freshKms.leverage } } }), /distinct/);
  assert.throws(() => validateConfig({ ...config, freshFleet: { ...fresh, hlpRecoveryMarket: 'https://x' } }), /hLP recovery market/);
});

test('fresh fleet keepers journal in their own database', () => {
  const original = JSON.stringify({ DATABASE_URL: 'postgresql://keeper_writer:s@db.dusk.omnipair.fi:5432/dusk_keeper_mainnet?sslmode=verify-full', SOLANA_RPC_HTTP_URL: 'r' });
  const fresh = JSON.parse(freshRuntimeSecret(original, true));
  assert.equal(new URL(fresh.DATABASE_URL).pathname, `/${FRESH_KEEPER_DATABASE}`);
  assert.equal(fresh.SOLANA_RPC_HTTP_URL, 'r');
  assert.throws(() => freshRuntimeSecret(JSON.stringify({ DATABASE_URL: 'postgresql://u@h:5432/dusk_mainnet' }), true), /another database/);
});
