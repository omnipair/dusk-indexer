import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertApiOnlyTemplate, prepareApiRelease, renderApiReleaseMarkdown, selectApiImage, summarizeChangeSet, validateApiChangeSet,
} from '../lib/api-release.js';

const LIVE = 'sha256:' + 'a'.repeat(64);
const NEXT = 'sha256:' + 'b'.repeat(64);
const COMMIT = 'c'.repeat(40);
const API_IMAGE_SERVICES = ['dusk-api', 'dusk-market-activity', 'dusk-portfolio-snapshots', 'dusk-prices', 'dusk-yield-claims'];
const KEEPERS = { 'dusk-lending-keeper': 'lending', 'dusk-sentinel': 'sentinel' };
const id = (name: string) => name.replaceAll('-', '');
const image = (kind: string) => ({ 'Fn::Join': ['@', [{ 'Fn::ImportValue': `DuskRegistry:${kind}Uri` }, { Ref: `${kind}ImageDigest` }]] });
const env = (values: Record<string, string>) => Object.entries(values).map(([Name, Value]) => ({ Name, Value }));

function fixture() {
  const Resources: Record<string, any> = {
    AppLaunchTemplate: { Type: 'AWS::EC2::LaunchTemplate', Properties: { LaunchTemplateData: { ImageId: 'ami-0123456789abcdef0' } } },
  };
  const add = (name: string, kind: string, extra: Record<string, string> = {}) => {
    Resources[id(name) + 'Task'] = { Type: 'AWS::ECS::TaskDefinition', Properties: { ContainerDefinitions: [{
      Name: name, Image: image(kind), Environment: env({ DUSK_BUILD_REVISION: '8b6eef3' + '0'.repeat(33), ...extra }),
      Secrets: [{ Name: 'DATABASE_URL', ValueFrom: 'secret:' + name }],
    }] } };
    Resources[id(name) + 'Service'] = { Type: 'AWS::ECS::Service', Properties: { DesiredCount: 1, TaskDefinition: { Ref: id(name) + 'Task' } } };
  };
  for (const name of API_IMAGE_SERVICES)
    add(name, 'api', name === 'dusk-api' ? { PORT: '3000', DUSK_PARTNER_ORIGINS: 'https://www.tales.fun=16,https://tales.fun=4' } : {});
  add('dusk-grpc', 'grpc');
  for (const [name, profile] of Object.entries(KEEPERS)) add(name, 'keeper', { KEEPER_PROFILE: profile, KEEPER_MODE: { Ref: 'KeeperMode' } as any });
  const Parameters = Object.fromEntries(['apiImageDigest', 'grpcImageDigest', 'keeperImageDigest', 'indexerCommit', 'KeeperMode', 'AlertEmail1']
    .map(key => [key, { Type: 'String' }]));
  return { AWSTemplateFormatVersion: '2010-09-09', Parameters, Resources, Outputs: { ClusterName: { Value: { Ref: 'Cluster' } } } };
}

const stackParameters = [
  { ParameterKey: 'apiImageDigest', ParameterValue: LIVE },
  { ParameterKey: 'grpcImageDigest', ParameterValue: 'sha256:' + 'd'.repeat(64) },
  { ParameterKey: 'keeperImageDigest', ParameterValue: 'sha256:' + 'e'.repeat(64) },
  { ParameterKey: 'indexerCommit', ParameterValue: '8b6eef3' + '0'.repeat(33) },
  { ParameterKey: 'KeeperMode', ParameterValue: 'live' },
  { ParameterKey: 'AlertEmail1', ParameterValue: '****' },
];

// Shaped like describe-change-set --include-property-values: each change is reported with its cause
// and again as a Dynamic DirectModification of the same path and values.
const REPO = '009853298730.dkr.ecr.ap-southeast-1.amazonaws.com/api';
function changeSet(plan: ReturnType<typeof prepareApiRelease>) {
  const reported = (Target: Record<string, string>, cause: Record<string, string>) => [
    { Target, ...cause }, { Target, Evaluation: 'Dynamic', ChangeSource: 'DirectModification' },
  ];
  return {
    Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE',
    Parameters: stackParameters.map(p => p.ParameterKey === 'apiImageDigest' ? { ...p, ParameterValue: NEXT } : p),
    Changes: [
      ...plan.tasks.map(LogicalResourceId => ({ ResourceChange: {
        LogicalResourceId, ResourceType: 'AWS::ECS::TaskDefinition', Action: 'Modify', Replacement: 'True',
        Details: reported({ Attribute: 'Properties', Name: 'ContainerDefinitions', RequiresRecreation: 'Always',
          Path: '/Properties/ContainerDefinitions/0/Image', BeforeValue: `${REPO}@${LIVE}`, AfterValue: `${REPO}@${NEXT}` },
        { Evaluation: 'Static', ChangeSource: 'ParameterReference', CausingEntity: 'apiImageDigest' }),
      } })),
      ...Object.entries(plan.services).map(([LogicalResourceId, task]) => ({ ResourceChange: {
        LogicalResourceId, ResourceType: 'AWS::ECS::Service', Action: 'Modify', Replacement: 'False',
        Details: reported({ Attribute: 'Properties', Name: 'TaskDefinition', RequiresRecreation: 'Never',
          Path: '/Properties/TaskDefinition', BeforeValue: `arn:${task}:26`, AfterValue: '{{changeSet:KNOWN_AFTER_APPLY}}' },
        { Evaluation: 'Static', ChangeSource: 'ResourceReference', CausingEntity: task }),
      } })),
    ],
  };
}

test('API release keeps the live template and changes only the API image digest', () => {
  const source = fixture();
  const unchanged = structuredClone(source);
  const plan = prepareApiRelease(source, stackParameters, NEXT);
  assert.deepEqual(source, unchanged, 'the fetched template must not be mutated');
  assert.deepEqual(plan.template, source, 'the release template is the live template');
  assert.deepEqual(plan.templateChanges, []);
  assert.equal(plan.apiTask, 'duskapiTask');
  assert.deepEqual(plan.tasks.sort(), API_IMAGE_SERVICES.map(n => id(n) + 'Task').sort(), 'the API and its four workers share the image');
  assert.deepEqual(Object.keys(plan.services).sort(), API_IMAGE_SERVICES.map(n => id(n) + 'Service').sort());
  assert.deepEqual(plan.keepers.sort(), Object.keys(KEEPERS).flatMap(n => [id(n) + 'Task', id(n) + 'Service']).sort());
  assert.equal(plan.partnerOrigins, 'https://www.tales.fun=16,https://tales.fun=4');
  assert.deepEqual(plan.apiImageDigest, { from: LIVE, to: NEXT });
  assert.deepEqual(plan.parameters, [
    { ParameterKey: 'apiImageDigest', ParameterValue: NEXT },
    ...['grpcImageDigest', 'keeperImageDigest', 'indexerCommit', 'KeeperMode', 'AlertEmail1'].map(ParameterKey => ({ ParameterKey, UsePreviousValue: true })),
  ]);
});

test('API release refuses digests, stacks and templates it cannot release narrowly', () => {
  assert.throws(() => prepareApiRelease(fixture(), stackParameters, 'sha256:abc'), /sha256/);
  assert.throws(() => prepareApiRelease(fixture(), stackParameters, LIVE), /already runs/);
  assert.throws(() => prepareApiRelease(fixture(), stackParameters.slice(1), NEXT), /no apiImageDigest/);
  for (const [mutate, message] of [
    [(t: any) => { t.Resources.secondApiTask = structuredClone(t.Resources.duskapiTask); }, /one dusk-api task/],
    [(t: any) => { t.Resources.duskapiTask.Properties.ContainerDefinitions[0].Image = image('grpc'); }, /does not take its image/],
    [(t: any) => { t.Resources.dusklendingkeeperTask.Properties.ContainerDefinitions[0].Image = image('api'); }, /Keeper tasks use the API image/],
    [(t: any) => { t.Resources.AppLaunchTemplate.Properties.LaunchTemplateData.UserData = { 'Fn::Sub': 'echo ${apiImageDigest}' }; }, /also read by AppLaunchTemplate/],
    [(t: any) => { delete t.Resources.duskpricesService; }, /one service for duskpricesTask/],
  ] as const) {
    const template = fixture();
    mutate(template);
    assert.throws(() => prepareApiRelease(template, stackParameters, NEXT), message);
  }
});

test('template guard allows only the dusk-api task definition and keeps partner origins as live', () => {
  const live = fixture();
  const changed = (mutate: (t: any) => void) => { const t: any = structuredClone(live); mutate(t); return t; };
  const api = (t: any) => t.Resources.duskapiTask.Properties.ContainerDefinitions[0];
  assert.deepEqual(assertApiOnlyTemplate(live, changed(t => { api(t).Environment.push({ Name: 'FEATURE', Value: 'on' }); }), 'duskapiTask'), ['duskapiTask']);
  for (const [mutate, message] of [
    [(t: any) => { t.Resources.duskpricesTask.Properties.ContainerDefinitions[0].Environment.push({ Name: 'X', Value: '1' }); }, /changes duskpricesTask/],
    [(t: any) => { t.Resources.dusklendingkeeperService.Properties.DesiredCount = 0; }, /changes dusklendingkeeperService/],
    [(t: any) => { delete t.Resources.AppLaunchTemplate; }, /changes AppLaunchTemplate/],
    [(t: any) => { t.Parameters.Extra = { Type: 'String' }; }, /changes Parameters/],
    [(t: any) => { t.Outputs = {}; }, /changes Outputs/],
    [(t: any) => { api(t).Environment.find((e: any) => e.Name === 'DUSK_PARTNER_ORIGINS').Value = 'https://tales.fun=32'; }, /DUSK_PARTNER_ORIGINS/],
    [(t: any) => { api(t).Environment = api(t).Environment.filter((e: any) => e.Name !== 'DUSK_PARTNER_ORIGINS'); }, /DUSK_PARTNER_ORIGINS/],
    [(t: any) => { api(t).Environment.push({ Name: 'DUSK_PARTNER_ORIGINS', Value: 'https://other.example=4' }); }, /DUSK_PARTNER_ORIGINS/],
    [(t: any) => { api(t).Environment.find((e: any) => e.Name === 'DUSK_BUILD_REVISION').Value = 'f'.repeat(40); }, /DUSK_BUILD_REVISION/],
    [(t: any) => { api(t).Image = '009853298730.dkr.ecr.ap-southeast-1.amazonaws.com/api@' + NEXT; }, /apiImageDigest parameter/],
  ] as const) assert.throws(() => assertApiOnlyTemplate(live, changed(mutate), 'duskapiTask'), message);
});

test('change-set review accepts only the API image tasks and services, rolled by the new digest', () => {
  const plan = prepareApiRelease(fixture(), stackParameters, NEXT);
  const review = changeSet(plan);
  validateApiChangeSet(plan, review, stackParameters);
  assert.equal(summarizeChangeSet(review).length, 10);
  const keeper = { LogicalResourceId: 'dusklendingkeeperTask', ResourceType: 'AWS::ECS::TaskDefinition', Action: 'Modify', Replacement: 'True' };
  for (const [mutate, message] of [
    [(r: any) => r.Changes.push({ ResourceChange: keeper }), /restart keeper resources: dusklendingkeeperTask/],
    [(r: any) => r.Changes.push({ ResourceChange: { LogicalResourceId: 'AppLaunchTemplate', ResourceType: 'AWS::EC2::LaunchTemplate', Action: 'Modify' } }), /outside the API image tasks[\s\S]*SSM AMI/],
    [(r: any) => r.Changes.pop(), /leaves API image resources unchanged/],
    [(r: any) => r.Changes.push(structuredClone(r.Changes[0])), /more than once/],
    [(r: any) => { r.Changes[0].ResourceChange.Action = 'Remove'; }, /Remove instead of Modify/],
    [(r: any) => { r.Changes.at(-1).ResourceChange.Replacement = 'True'; }, /service would be replaced/],
    [(r: any) => { r.Changes[0].ResourceChange.Details[0].ChangeSource = 'DirectModification'; }, /other than apiImageDigest/],
    [(r: any) => { r.Changes.at(-1).ResourceChange.Details[0].CausingEntity = 'duskgrpcTask'; }, /other than its new task definition/],
    // A DirectModification passes only as an exact copy of an allowed change.
    [(r: any) => { r.Changes[0].ResourceChange.Details[1].Target = { ...r.Changes[0].ResourceChange.Details[1].Target,
      Path: '/Properties/ContainerDefinitions/0/Environment', AfterValue: 'DUSK_BUILD_REVISION=f' }; }, /other than apiImageDigest/],
    [(r: any) => { r.Changes[0].ResourceChange.Details[1].Target = { ...r.Changes[0].ResourceChange.Details[1].Target,
      AfterValue: `${REPO}@sha256:${'9'.repeat(64)}` }; }, /other than apiImageDigest/],
    [(r: any) => { r.Changes.at(-1).ResourceChange.Details.shift(); }, /other than its new task definition/],
    [(r: any) => { r.Parameters.find((p: any) => p.ParameterKey === 'indexerCommit').ParameterValue = 'f'.repeat(40); }, /indexerCommit changes/],
    [(r: any) => { r.Parameters.find((p: any) => p.ParameterKey === 'KeeperMode').ParameterValue = 'shadow'; }, /KeeperMode changes/],
    [(r: any) => { r.Parameters.find((p: any) => p.ParameterKey === 'apiImageDigest').ParameterValue = LIVE; }, /apiImageDigest is/],
    [(r: any) => { r.Parameters.push({ ParameterKey: 'Extra', ParameterValue: '1' }); }, /Extra is new/],
    [(r: any) => { r.Status = 'FAILED'; r.StatusReason = "The submitted information didn't contain changes."; }, /not available for review/],
    [(r: any) => { r.ExecutionStatus = 'EXECUTE_IN_PROGRESS'; }, /not available for review/],
    [(r: any) => { r.NextToken = 'more'; }, /more than one page/],
  ] as const) {
    const r = structuredClone(review);
    mutate(r);
    assert.throws(() => validateApiChangeSet(plan, r, stackParameters), message);
  }
  const retained = structuredClone(review);
  retained.Parameters = retained.Parameters.map((p: any) => p.ParameterKey === 'apiImageDigest' ? p : { ParameterKey: p.ParameterKey, UsePreviousValue: true });
  validateApiChangeSet(plan, retained, stackParameters);
});

test('API image selection uses only images the main publish workflow tagged', () => {
  const details = [
    { imageDigest: NEXT, imageTags: [`${COMMIT}-100-1`], imagePushedAt: '2026-12-05T10:00:00Z' },
    { imageDigest: 'sha256:' + 'f'.repeat(64), imageTags: [`${COMMIT}-101-1`], imagePushedAt: '2026-12-05T11:00:00Z' },
    { imageDigest: LIVE, imageTags: [`${'1'.repeat(40)}-90-1`], imagePushedAt: 1764900000 },
    { imageDigest: 'sha256:' + '9'.repeat(64), imageTags: ['latest'] },
  ];
  assert.deepEqual(selectApiImage(details, { commit: COMMIT }),
    { digest: 'sha256:' + 'f'.repeat(64), commit: COMMIT, tags: [`${COMMIT}-101-1`], pushedAt: '2026-12-05T11:00:00.000Z', candidates: 2 });
  assert.equal(selectApiImage(details, { digest: NEXT }).commit, COMMIT);
  assert.equal(selectApiImage(details, { digest: LIVE }).pushedAt, new Date(1764900000 * 1000).toISOString());
  assert.throws(() => selectApiImage(details, { commit: '2'.repeat(40) }), /No API image is published/);
  assert.throws(() => selectApiImage(details, { commit: 'abc' }), /40-character/);
  assert.throws(() => selectApiImage(details, { digest: 'sha256:' + '8'.repeat(64) }), /not in the registry/);
  assert.throws(() => selectApiImage(details, { digest: 'sha256:' + '9'.repeat(64) }), /not published by the main image workflow/);
  assert.throws(() => selectApiImage(details, {}), /exactly one/);
  assert.throws(() => selectApiImage([{ imageDigest: NEXT, imageTags: [`${COMMIT}-1-1`, `${'1'.repeat(40)}-2-1`] }], { digest: NEXT }), /several commits/);
});

test('release summary states what rolls, what stays and that nothing was executed', () => {
  const plan = prepareApiRelease(fixture(), stackParameters, NEXT);
  const review = changeSet(plan);
  const summary = {
    image: { commit: COMMIT }, apiImageDigest: plan.apiImageDigest, rolling: { tasks: plan.tasks, services: Object.keys(plan.services) },
    untouchedKeepers: plan.keepers, partnerOrigins: plan.partnerOrigins, templateSha256: '0'.repeat(64),
    changeSet: { name: 'api-release-x', status: 'CREATE_COMPLETE', changes: summarizeChangeSet(review), reviewed: true, console: 'https://console' },
  };
  const markdown = renderApiReleaseMarkdown(summary);
  assert.match(markdown, new RegExp(NEXT));
  assert.match(markdown, /5 task definitions and 5 services/);
  assert.match(markdown, /4 keeper resources/);
  assert.match(markdown, /\*\*Not executed\.\*\*/);
  assert.match(renderApiReleaseMarkdown({ ...summary, changeSet: { ...summary.changeSet, reviewed: false, deleted: true, problem: 'bad' } }), /Rejected and deleted\. Do not deploy/);
  assert.match(renderApiReleaseMarkdown({ ...summary, changeSet: undefined }), /Plan only/);
});

test('the synthesized service fleet releases the API and four workers, never keepers or gRPC', async () => {
  const { readFileSync } = await import('node:fs');
  const { App } = await import('aws-cdk-lib');
  const { NetworkStack } = await import('../lib/network.js');
  const { RegistryStack, RuntimeSecretsStack, ServicesStack } = await import('../lib/services.js');
  const { loadParity } = await import('../lib/config.js');
  const config = JSON.parse(readFileSync(new URL('../release.config.example.json', import.meta.url), 'utf8'));
  const context = JSON.parse(readFileSync(new URL('../cdk.context.json', import.meta.url), 'utf8'));
  const app = new App({ context: { ...context, '@aws-cdk/core:defaultCrossStackReferences': 'strong' } });
  const env = { account: config.account, region: config.primaryRegion };
  const parity = loadParity();
  const specs = parity.services.filter(s => !['timescaledb', 'dusk-indexer'].includes(s.name));
  const network = new NetworkStack(app, 'Network', { env, primary: true });
  const registry = new RegistryStack(app, 'Registry', { env });
  const runtimeSecrets = new RuntimeSecretsStack(app, 'Secrets', { env, services: specs });
  const partnerOrigins = { 'https://www.tales.fun': 16, 'https://tales.fun': 4 };
  const { loadProtocolIdentity } = await import('../lib/config.js');
  const fleet = new ServicesStack(app, 'Fleet', { env, network, registry, runtimeSecrets, specs, parity, config: { ...config, partnerOrigins }, primary: true, protocol: loadProtocolIdentity() });
  const template = app.synth().getStackByName(fleet.stackName).template;
  const parameters = Object.keys(template.Parameters).map(ParameterKey => ({ ParameterKey, ParameterValue: ParameterKey === 'apiImageDigest' ? LIVE : 'x' }));
  const plan = prepareApiRelease(template, parameters, NEXT);
  const names = (ids: string[]) => ids.map(task => template.Resources[task].Properties.ContainerDefinitions[0].Name).sort();
  assert.deepEqual(names(plan.tasks), [...API_IMAGE_SERVICES].sort());
  assert.equal(Object.keys(plan.services).length, 5);
  assert.equal(plan.keepers.length, 12, 'six keeper tasks and six keeper services stay untouched');
  assert.equal(plan.partnerOrigins, 'https://www.tales.fun=16,https://tales.fun=4');
  assert.deepEqual(plan.parameters.filter(p => !('UsePreviousValue' in p)), [{ ParameterKey: 'apiImageDigest', ParameterValue: NEXT }]);
  assert.ok(plan.parameters.some(p => p.ParameterKey === 'indexerCommit' && 'UsePreviousValue' in p));
});
