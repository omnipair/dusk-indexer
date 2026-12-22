import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { prepareProtocolCutover, validateCutoverChangeSet } from '../lib/protocol-cutover.js';
import type { ProtocolIdentity } from '../lib/config.js';

const OLD = { DUSK_PROTOCOL_REVISION: 'mainnet-2026-11-19', DUSK_PROGRAM_ID: 'DuskWhswJYrzABDn8GqQD191X9RobRi5jhgGntXEdnKj', DUSK_IDL_HASH: 'f'.repeat(64) };
const NEW: ProtocolIdentity = { status: 'deployed', revision: 'mainnet-2026-12-22', cluster: 'mainnet-beta',
  programId: 'Duskgc8p91jVZV5h9BrUitdZmLjqSVFakoWoW4sKTjcr', idlHash: 'c'.repeat(64), delegateProgramId: 'DeLeg2Ls6rAdG8z3tgt8u8XKJh3La96zVFX2GFYaRsim' };
const env = (extra: Record<string, string>) => Object.entries({ DUSK_CLUSTER: 'mainnet-beta', ...OLD, ...extra }).map(([Name, Value]) => ({ Name, Value }));
const task = (name: string, extra: Record<string, string> = {}) => ({ Type: 'AWS::ECS::TaskDefinition',
  Properties: { ContainerDefinitions: [{ Name: name, Image: { Ref: 'apiImageDigest' }, Environment: env(extra) }] } });
const service = (taskId: string) => ({ Type: 'AWS::ECS::Service', Properties: { TaskDefinition: { Ref: taskId }, DesiredCount: 1 } });

function live() {
  return {
    Parameters: { apiImageDigest: { Type: 'String' }, grpcImageDigest: { Type: 'String' }, keeperImageDigest: { Type: 'String' },
      indexerCommit: { Type: 'String' }, KeeperMode: { Type: 'String' }, Ami: { Type: 'AWS::SSM::Parameter::Value<AWS::EC2::Image::Id>' } },
    Resources: {
      ApiTask: task('dusk-api'), ApiService: service('ApiTask'),
      PricesTask: task('dusk-prices'), PricesService: service('PricesTask'),
      LendingTask: task('dusk-lending', { KEEPER_PROFILE: 'lending' }), LendingService: service('LendingTask'),
      Hosts: { Type: 'AWS::EC2::LaunchTemplate', Properties: { LaunchTemplateData: { ImageId: { Ref: 'Ami' } } } },
      Alb: { Type: 'AWS::ElasticLoadBalancingV2::LoadBalancer', Properties: {} },
    },
  };
}
const parameters = ['apiImageDigest', 'grpcImageDigest', 'keeperImageDigest', 'indexerCommit', 'KeeperMode', 'Ami']
  .map(ParameterKey => ({ ParameterKey, ParameterValue: 'x', ...(ParameterKey === 'Ami' ? { ResolvedValue: 'ami-0123456789abcdef0' } : {}) }));
const API = 'sha256:' + 'a'.repeat(64), COMMIT = 'b'.repeat(40);

test('a cutover moves every service identity and image, and leaves keepers, hosts and the rest as deployed', () => {
  const plan = prepareProtocolCutover(live(), parameters, NEW, { api: API, commit: COMMIT });
  assert.deepEqual(plan.tasks.sort(), ['ApiTask', 'PricesTask']);
  assert.deepEqual(plan.services.sort(), ['ApiService', 'PricesService']);
  assert.deepEqual(plan.keepers, ['LendingTask']);
  for (const id of plan.tasks) {
    const environment = Object.fromEntries(plan.template.Resources[id].Properties.ContainerDefinitions[0].Environment.map((e: any) => [e.Name, e.Value]));
    assert.equal(environment.DUSK_PROGRAM_ID, NEW.programId);
    assert.equal(environment.DUSK_PROTOCOL_REVISION, NEW.revision);
    assert.equal(environment.DUSK_IDL_HASH, NEW.idlHash);
  }
  assert.deepEqual(plan.template.Resources.LendingTask, live().Resources.LendingTask, 'keepers move with their own release');
  assert.equal(plan.template.Resources.Hosts.Properties.LaunchTemplateData.ImageId, 'ami-0123456789abcdef0');
  const byKey = Object.fromEntries(plan.parameters.map(p => [p.ParameterKey, p]));
  assert.deepEqual(byKey.apiImageDigest, { ParameterKey: 'apiImageDigest', ParameterValue: API });
  assert.deepEqual(byKey.indexerCommit, { ParameterKey: 'indexerCommit', ParameterValue: COMMIT });
  for (const key of ['grpcImageDigest', 'keeperImageDigest', 'KeeperMode', 'Ami']) assert.equal((byKey[key] as any).UsePreviousValue, true);
});

test('a cutover refuses a candidate pin, a split fleet, a repeat and a missing parameter', () => {
  assert.throws(() => prepareProtocolCutover(live(), parameters, { ...NEW, status: 'candidate' }, { api: API }), /verified on chain/);
  const split = live();
  split.Resources.PricesTask = task('dusk-prices', { DUSK_PROGRAM_ID: NEW.programId });
  assert.throws(() => prepareProtocolCutover(split, parameters, NEW, { api: API }), /different protocol identities/);
  const done = prepareProtocolCutover(live(), parameters, NEW, { api: API }).template;
  assert.throws(() => prepareProtocolCutover(done, parameters, NEW, { api: API }), /already run/);
  assert.throws(() => prepareProtocolCutover(live(), parameters, NEW, { indexer: API }), /no indexerImageDigest/);
  assert.throws(() => prepareProtocolCutover(live(), parameters, NEW, { api: 'sha256:short' }), /Invalid api/);
});

test('only the cut-over task definitions and services may appear in the change set', () => {
  const expected = ['ApiTask', 'ApiService'];
  const change = (id: string, type: string, action = 'Modify') => ({ ResourceChange: { LogicalResourceId: id, ResourceType: type, Action: action } });
  const ok = { Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE',
    Changes: [change('ApiTask', 'AWS::ECS::TaskDefinition'), change('ApiService', 'AWS::ECS::Service')] };
  assert.deepEqual(validateCutoverChangeSet(expected, ok), expected);
  assert.throws(() => validateCutoverChangeSet(expected, { ...ok, Changes: [...ok.Changes, change('Hosts', 'AWS::EC2::LaunchTemplate')] }), /Hosts/);
  assert.throws(() => validateCutoverChangeSet(expected, { ...ok, Changes: [change('ApiTask', 'AWS::ECS::TaskDefinition', 'Remove')] }), /ApiTask/);
  assert.throws(() => validateCutoverChangeSet(expected, { ...ok, Status: 'FAILED' }), /not available/);
});
