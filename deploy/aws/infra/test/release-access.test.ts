import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { RegistryStack } from '../lib/services.js';
import { DUSK_INDEXER_MAIN_SUBJECT, ReleaseAccessStack } from '../lib/release-access.js';

const config = JSON.parse(readFileSync(new URL('../release.config.example.json', import.meta.url), 'utf8'));
const env = { account: config.account, region: config.primaryRegion };
const asList = (value: unknown) => (Array.isArray(value) ? value : [value]) as string[];

function synthesize() {
  const app = new App();
  const access = new ReleaseAccessStack(app, 'Access', { env });
  const registry = new RegistryStack(app, 'Registry', { env });
  return { access: Template.fromStack(access).toJSON(), registry: Template.fromStack(registry).toJSON() };
}

test('API release role trusts only the main-branch subject the image publisher already uses', () => {
  const { access, registry } = synthesize();
  const roles = Object.values(access.Resources).filter((r: any) => r.Type === 'AWS::IAM::Role') as any[];
  assert.equal(roles.length, 1);
  const trust = roles[0].Properties.AssumeRolePolicyDocument.Statement;
  assert.equal(trust.length, 1);
  assert.equal(trust[0].Action, 'sts:AssumeRoleWithWebIdentity');
  assert.deepEqual(trust[0].Condition.StringEquals, {
    'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
    'token.actions.githubusercontent.com:sub': DUSK_INDEXER_MAIN_SUBJECT,
  });
  assert.equal(roles[0].Properties.MaxSessionDuration, 3600);
  const publisherSubjects = (Object.values(registry.Resources) as any[]).filter(r => r.Type === 'AWS::IAM::Role'
    && r.Properties.AssumeRolePolicyDocument.Statement.some((s: any) => s.Action === 'sts:AssumeRoleWithWebIdentity'))
    .map(r => r.Properties.AssumeRolePolicyDocument.Statement[0].Condition.StringEquals['token.actions.githubusercontent.com:sub']);
  assert.ok(publisherSubjects.includes(DUSK_INDEXER_MAIN_SUBJECT), 'release and publish roles must share the reviewed immutable subject');
  assert.equal(Object.values(access.Resources).filter((r: any) => r.Type === 'AWS::IAM::OIDCProvider').length, 0, 'reuses the registry provider');
});

test('API release role can prepare service change sets but never deploy them', () => {
  const { access } = synthesize();
  const policies = (Object.values(access.Resources) as any[]).filter(r => r.Type === 'AWS::IAM::Policy');
  const statements = policies.flatMap(p => p.Properties.PolicyDocument.Statement);
  const allowed = statements.filter(s => s.Effect === 'Allow');
  const allowedActions = allowed.flatMap(s => asList(s.Action)).sort();
  assert.deepEqual(allowedActions, [
    'cloudformation:CreateChangeSet', 'cloudformation:DeleteChangeSet', 'cloudformation:DescribeChangeSet',
    'cloudformation:DescribeStacks', 'cloudformation:GetTemplate', 'ecr:DescribeImages', 's3:GetObject', 's3:PutObject', 'ssm:GetParameters',
  ]);
  for (const statement of allowed) {
    for (const resource of asList(statement.Resource)) assert.notEqual(resource, '*', `${statement.Sid} must name its resources`);
    assert.ok(!asList(statement.Action).some(a => a.includes('*')), `${statement.Sid} must not use action wildcards`);
  }
  const create = allowed.find(s => asList(s.Action).includes('cloudformation:CreateChangeSet'));
  assert.equal(create.Resource, 'arn:aws:cloudformation:ap-southeast-1:009853298730:stack/DuskServicesSingapore/*');
  assert.equal(create.Condition.StringLike['cloudformation:ChangeSetName'], 'api-release-*');
  for (const url of asList(create.Condition.StringLike['cloudformation:TemplateUrl']))
    assert.match(JSON.stringify(url), /cdk-hnb659fds-assets-009853298730-ap-southeast-1\.s3\..*api-release\/\*/);
  const remove = allowed.find(s => asList(s.Action).includes('cloudformation:DeleteChangeSet'));
  assert.equal(remove.Condition.StringLike['cloudformation:ChangeSetName'], 'api-release-*');
  const writes = allowed.filter(s => asList(s.Action).includes('s3:PutObject')).flatMap(s => asList(s.Resource));
  assert.deepEqual(writes.map(r => JSON.stringify(r)).filter(r => !r.includes('/api-release/*')), [], 'templates go under api-release/ only');
  const denied = statements.filter(s => s.Effect === 'Deny').flatMap(s => asList(s.Action));
  for (const action of ['cloudformation:ExecuteChangeSet', 'cloudformation:UpdateStack', 'cloudformation:DeleteStack', 'iam:PassRole', 'ecs:UpdateService', 'ecs:RunTask'])
    assert.ok(denied.includes(action), `${action} must be explicitly denied`);
  assert.equal(statements.filter(s => s.Effect === 'Deny').every(s => s.Resource === '*'), true);
});
