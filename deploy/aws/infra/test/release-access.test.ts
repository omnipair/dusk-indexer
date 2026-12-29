import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { RegistryStack } from '../lib/services.js';
import { V2_API_RELEASE } from '../lib/api-release.js';
import { DUSK_INDEXER_MAIN_SUBJECT, DUSK_INDEXER_PRODUCTION_SUBJECT, ReleaseAccessStack } from '../lib/release-access.js';

const config = JSON.parse(readFileSync(new URL('../release.config.example.json', import.meta.url), 'utf8'));
const env = { account: config.account, region: config.primaryRegion };
const asList = (value: unknown) => (Array.isArray(value) ? value : [value]) as any[];
const SERVICES_STACK = 'arn:aws:cloudformation:ap-southeast-1:009853298730:stack/DuskServicesSingaporeV2/*';

function synthesize(v2 = true) {
  const app = new App();
  const access = new ReleaseAccessStack(app, 'Access', { env, v2 });
  const registry = new RegistryStack(app, 'Registry', { env });
  return { access: Template.fromStack(access).toJSON(), registry: Template.fromStack(registry).toJSON() };
}
function role(template: any, prefix: string) {
  const [id, resource] = Object.entries<any>(template.Resources).find(([key, r]) => r.Type === 'AWS::IAM::Role' && key.startsWith(prefix))!;
  const statements = Object.values<any>(template.Resources)
    .filter(r => r.Type === 'AWS::IAM::Policy' && r.Properties.Roles.some((ref: any) => ref.Ref === id))
    .flatMap(p => p.Properties.PolicyDocument.Statement);
  const allowed = statements.filter(s => s.Effect === 'Allow');
  return {
    resource, statements, allowed,
    allowedActions: allowed.flatMap(s => asList(s.Action)).sort(),
    denied: statements.filter(s => s.Effect === 'Deny').flatMap(s => asList(s.Action)),
    find: (action: string) => allowed.find(s => asList(s.Action).includes(action)),
  };
}
const PREPARE = [
  'cloudformation:CreateChangeSet', 'cloudformation:DeleteChangeSet', 'cloudformation:DescribeChangeSet',
  'cloudformation:DescribeStacks', 'cloudformation:GetTemplate', 'ecr:DescribeImages', 's3:GetObject', 's3:PutObject', 'ssm:GetParameters',
];

test('V2 and original release access never grant each other stack or template access', () => {
  const original = synthesize(false).access;
  const v2 = synthesize().access;
  assert.doesNotMatch(JSON.stringify(original), /SingaporeV2|api-release-v2|DuskV2ApiRelease/);
  assert.doesNotMatch(JSON.stringify(v2), /DuskServicesSingapore\/|api-release\/|DuskApiRelease/);
  for (const prefix of ['ApiReleasePreparer', 'ApiReleaseDeployer']) {
    assert.equal(role(original, prefix).find('cloudformation:CreateChangeSet').Resource, SERVICES_STACK.replace('SingaporeV2', 'Singapore'));
    assert.equal(role(v2, prefix).find('cloudformation:CreateChangeSet').Resource, SERVICES_STACK);
    assert.deepEqual(role(v2, prefix).allowedActions, role(original, prefix).allowedActions);
  }
});

test('the preparer trusts main and the deployer trusts only the aws-production environment', () => {
  const { access, registry } = synthesize();
  assert.equal(Object.values<any>(access.Resources).filter(r => r.Type === 'AWS::IAM::Role').length, 2);
  for (const [prefix, subject, hours] of [['ApiReleasePreparer', DUSK_INDEXER_MAIN_SUBJECT, 1], ['ApiReleaseDeployer', DUSK_INDEXER_PRODUCTION_SUBJECT, 2]] as const) {
    const trust = role(access, prefix).resource.Properties.AssumeRolePolicyDocument.Statement;
    assert.equal(trust.length, 1);
    assert.equal(trust[0].Action, 'sts:AssumeRoleWithWebIdentity');
    assert.deepEqual(trust[0].Condition.StringEquals, {
      'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com', 'token.actions.githubusercontent.com:sub': subject,
    }, prefix);
    assert.equal(role(access, prefix).resource.Properties.MaxSessionDuration, hours * 3600);
  }
  assert.equal(DUSK_INDEXER_PRODUCTION_SUBJECT, 'repo:omnipair@205608207/dusk-indexer@1335315149:environment:aws-production');
  const publisherSubjects = (Object.values(registry.Resources) as any[]).filter(r => r.Type === 'AWS::IAM::Role'
    && r.Properties.AssumeRolePolicyDocument.Statement.some((s: any) => s.Action === 'sts:AssumeRoleWithWebIdentity'))
    .map(r => r.Properties.AssumeRolePolicyDocument.Statement[0].Condition.StringEquals['token.actions.githubusercontent.com:sub']);
  assert.ok(publisherSubjects.includes(DUSK_INDEXER_MAIN_SUBJECT), 'release and publish roles must share the reviewed immutable subject');
  assert.equal(Object.values<any>(access.Resources).filter(r => r.Type === 'AWS::IAM::OIDCProvider').length, 0, 'reuses the registry provider');
});

test('the preparer can prepare service change sets but never deploy them', () => {
  const preparer = role(synthesize().access, 'ApiReleasePreparer');
  assert.deepEqual(preparer.allowedActions, PREPARE);
  for (const statement of preparer.allowed) {
    for (const resource of asList(statement.Resource)) assert.notEqual(resource, '*', `${statement.Sid} must name its resources`);
    assert.ok(!asList(statement.Action).some(a => a.includes('*')), `${statement.Sid} must not use action wildcards`);
  }
  const create = preparer.find('cloudformation:CreateChangeSet');
  assert.equal(create.Resource, SERVICES_STACK);
  assert.equal(create.Condition.StringLike['cloudformation:ChangeSetName'], 'api-release-*');
  for (const url of asList(create.Condition.StringLike['cloudformation:TemplateUrl']))
    assert.match(JSON.stringify(url), /cdk-hnb659fds-assets-009853298730-ap-southeast-1\.s3\..*api-release-v2\/\*/);
  assert.equal(preparer.find('cloudformation:DeleteChangeSet').Condition.StringLike['cloudformation:ChangeSetName'], 'api-release-*');
  const writes = preparer.allowed.filter(s => asList(s.Action).includes('s3:PutObject')).flatMap(s => asList(s.Resource));
  assert.deepEqual(writes.map(r => JSON.stringify(r)).filter(r => !r.includes('/api-release-v2/*')), [], 'templates go under api-release-v2/ only');
  for (const action of ['cloudformation:ExecuteChangeSet', 'cloudformation:CancelUpdateStack', 'cloudformation:UpdateStack',
    'cloudformation:DeleteStack', 'iam:PassRole', 'ecs:UpdateService', 'ecs:RunTask'])
    assert.ok(preparer.denied.includes(action), `${action} must be explicitly denied`);
  assert.ok(preparer.statements.filter(s => s.Effect === 'Deny').every(s => s.Resource === '*'));
});

test('the deployer can execute only api-release change sets on the service stack and read what it rolls', () => {
  const deployer = role(synthesize().access, 'ApiReleaseDeployer');
  assert.deepEqual(deployer.allowedActions, [...PREPARE, 'cloudformation:CancelUpdateStack', 'cloudformation:DescribeStackResource',
    'cloudformation:ExecuteChangeSet', 'cloudformation:ListChangeSets', 'cloudwatch:DescribeAlarms',
    'ecs:DescribeServices', 'ecs:DescribeTasks', 'ecs:ListTasks'].sort());
  for (const statement of deployer.allowed) {
    assert.ok(!asList(statement.Action).some(a => a.includes('*')), `${statement.Sid} must not use action wildcards`);
    if (asList(statement.Resource).includes('*'))
      assert.deepEqual([statement.Action, Object.keys(statement.Condition)], ['ecs:ListTasks', ['ArnEquals']], `${statement.Sid}: * only for a cluster-scoped ListTasks`);
  }
  const execute = deployer.find('cloudformation:ExecuteChangeSet');
  assert.deepEqual(asList(execute.Action), ['cloudformation:ExecuteChangeSet']);
  assert.equal(execute.Resource, SERVICES_STACK);
  assert.deepEqual(execute.Condition, { StringLike: { 'cloudformation:ChangeSetName': 'api-release-*' } });
  assert.equal(deployer.find('cloudformation:CancelUpdateStack').Resource, SERVICES_STACK);
  assert.deepEqual(deployer.find('cloudwatch:DescribeAlarms').Resource,
    Object.values(V2_API_RELEASE.alarms).map(name => `arn:aws:cloudwatch:${env.region}:${env.account}:alarm:${name}`));
  assert.match(JSON.stringify(deployer.find('ecs:ListTasks').Condition.ArnEquals['ecs:cluster']), /:cluster\//);
  for (const resource of asList(deployer.find('ecs:DescribeServices').Resource))
    assert.match(JSON.stringify(resource), /:(service|task)\/",\{"Ref":"ServicesClusterName"\},"\/\*"/);
  for (const action of ['cloudformation:UpdateStack', 'cloudformation:CreateStack', 'cloudformation:DeleteStack', 'cloudformation:SetStackPolicy',
    'iam:PassRole', 'ecs:UpdateService', 'ecs:RunTask', 'ecs:RegisterTaskDefinition', 'ecs:StopTask', 'kms:Sign'])
    assert.ok(deployer.denied.includes(action), `${action} must be explicitly denied`);
  assert.ok(!deployer.denied.includes('cloudformation:ExecuteChangeSet'), 'the deny must not block its one job');
});

test('release gate alarms watch the dusk-api target group with measured thresholds', () => {
  const { access } = synthesize();
  const alarms = Object.values<any>(access.Resources).filter(r => r.Type === 'AWS::CloudWatch::Alarm').map(r => r.Properties);
  assert.deepEqual(alarms.map(a => a.AlarmName).sort(), Object.values(V2_API_RELEASE.alarms).sort());
  const byName = (name: string) => alarms.find(a => a.AlarmName === name);
  const unhealthy = byName(V2_API_RELEASE.alarms.unhealthyTargets);
  assert.deepEqual([unhealthy.MetricName, unhealthy.Statistic, unhealthy.Threshold, unhealthy.EvaluationPeriods, unhealthy.TreatMissingData],
    ['UnHealthyHostCount', 'Maximum', 1, 2, 'breaching']);
  const errors = byName(V2_API_RELEASE.alarms.serverErrors);
  assert.deepEqual([errors.MetricName, errors.Statistic, errors.Threshold, errors.EvaluationPeriods, errors.TreatMissingData],
    ['HTTPCode_Target_5XX_Count', 'Sum', 10, 2, 'notBreaching']);
  for (const alarm of alarms) {
    assert.deepEqual(alarm.Dimensions, [
      { Name: 'LoadBalancer', Value: { Ref: 'ApiLoadBalancerFullName' } }, { Name: 'TargetGroup', Value: { Ref: 'ApiTargetGroupFullName' } }]);
    assert.equal(alarm.AlarmActions, undefined, 'gates feed the workflow, not the pager');
  }
});
