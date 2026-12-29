import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { parse } from 'yaml';
import { V2_API_RELEASE } from '../lib/api-release.js';

// Structural checks on the workflows that can reach production. A change that
// loosens who can release, from where, or with which role fails CI here.
const directory = new URL('../../../../.github/workflows/', import.meta.url);
const text = (name: string) => readFileSync(new URL(name, directory), 'utf8');
const load = (name: string) => parse(text(name));
const publish = load('publish-aws-images.yml');
const prepare = load('prepare-api-release.yml');
const steps = (job: any) => job.steps as any[];
const step = (job: any, uses: string) => steps(job).find(s => String(s.uses).startsWith(uses));
const runs = (job: any) => steps(job).map(s => s.run ?? '').join('\n');

test('every action in the release workflows is pinned to a full commit SHA', () => {
  for (const workflow of ['publish-aws-images.yml', 'prepare-api-release.yml'])
    for (const line of text(workflow).split('\n').filter(l => /^\s*-?\s*uses:/.test(l)))
      assert.match(line, /uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${workflow}: ${line.trim()}`);
});

test('images publish only after main CI passes for the exact commit', () => {
  assert.deepEqual(Object.keys(publish.on).sort(), ['workflow_dispatch', 'workflow_run']);
  assert.deepEqual(publish.on.workflow_run, { workflows: ['Dusk native integration'], types: ['completed'], branches: ['main'] });
  const release = publish.jobs.release;
  for (const condition of ["github.ref == 'refs/heads/main'", "conclusion == 'success'", "head_branch == 'main'", 'head_repository.id == github.event.repository.id'])
    assert.ok(release.if.includes(condition), condition);
  assert.ok(steps(release).some(s => s.name === 'Require successful main CI for this exact commit'));
  assert.equal(step(release, 'aws-actions/configure-aws-credentials').with['role-to-assume'], '${{ vars.DUSK_AWS_IMAGE_PUBLISHER_ROLE }}');
});

test('the automatic API release decides read-only, then deploys in aws-production one at a time', () => {
  const plan = publish.jobs['plan-api-release'];
  assert.equal(plan.needs, 'release');
  assert.equal(plan.if, "vars.DUSK_AUTO_DEPLOY_API == 'true' && vars.DUSK_AWS_API_RELEASE_ROLE_V2 != ''");
  assert.equal(plan.environment, undefined);
  assert.equal(step(plan, 'aws-actions/configure-aws-credentials').with['role-to-assume'], '${{ vars.DUSK_AWS_API_RELEASE_ROLE_V2 }}');
  assert.match(runs(plan), /--auto-deploy --decide-only/);

  const deploy = publish.jobs['release-api'];
  assert.deepEqual(deploy.needs, ['release', 'plan-api-release']);
  assert.equal(deploy.if, "vars.DUSK_AUTO_DEPLOY_API == 'true' && needs.plan-api-release.outputs.action == 'deploy'");
  assert.equal(deploy.environment.name, 'aws-production');
  assert.equal(deploy.environment.url, V2_API_RELEASE.statusUrl);
  assert.equal(deploy.environment.url, 'https://api.v2.dusk.omnipair.fi/api/dusk/v1/status');
  assert.deepEqual(deploy.concurrency, { group: 'release-api-production', 'cancel-in-progress': false });
  assert.deepEqual(deploy.permissions, { contents: 'read', 'id-token': 'write' });
  assert.equal(step(deploy, 'aws-actions/configure-aws-credentials').with['role-to-assume'], '${{ vars.DUSK_AWS_API_DEPLOY_ROLE_V2 }}');
  assert.match(runs(deploy), /--auto-deploy/);
  assert.doesNotMatch(runs(deploy), /--decide-only|--smoke-url|--monitor-seconds|--poll-seconds|--change-set-name/, 'production uses the built-in gates');

  for (const job of [plan, deploy]) {
    const checkout = step(job, 'actions/checkout').with;
    assert.equal(checkout.ref, '${{ env.SOURCE_SHA }}', 'release the commit CI tested, not the moving main tip');
    assert.equal(checkout['fetch-depth'], 0, 'the decision compares full history');
    assert.equal(checkout['persist-credentials'], false);
    assert.match(runs(job), /--api-digest "\$API_DIGEST" --commit "\$SOURCE_SHA"/);
  }
  assert.equal(publish.env.SOURCE_SHA, '${{ github.event.workflow_run.head_sha || github.sha }}');
});

test('only the release-api job can use the deploy role or the aws-production environment', () => {
  const files = readdirSync(directory).filter(f => /\.ya?ml$/.test(f));
  for (const file of files) {
    const workflow = load(file);
    assert.ok(!('pull_request_target' in (workflow.on ?? {})), `${file} must not run untrusted code with secrets`);
    for (const [name, job] of Object.entries<any>(workflow.jobs)) {
      const allowed = file === 'publish-aws-images.yml' && name === 'release-api';
      if (!allowed) {
        assert.doesNotMatch(JSON.stringify(job), /DUSK_AWS_API_DEPLOY_ROLE/, `${file}:${name} must not assume the deploy role`);
        assert.doesNotMatch(JSON.stringify(job.environment ?? ''), /aws-production/, `${file}:${name} must not use aws-production`);
      }
    }
  }
});

test('the manual change-set workflow still only prepares', () => {
  assert.deepEqual(Object.keys(prepare.on), ['workflow_dispatch']);
  const job = prepare.jobs.prepare;
  assert.equal(job.if, "github.ref == 'refs/heads/main'");
  assert.equal(step(job, 'actions/checkout').with['fetch-depth'], 0, 'verify the lock for an earlier published baseline');
  assert.equal(job.environment, undefined);
  assert.equal(step(job, 'aws-actions/configure-aws-credentials').with['role-to-assume'], '${{ vars.DUSK_AWS_API_RELEASE_ROLE_V2 }}');
  assert.doesNotMatch(runs(job), /--auto-deploy/);
});
