import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  V2_API_RELEASE, alarmProblems, assertReadyToExecute, classifyChangedFiles, decideApiAutoDeploy, prepareApiRelease, protocolReleaseProblem, statusProblem,
  publishedCommit, renderAutoDeployMarkdown, rolloutProblems,
} from '../lib/api-release.js';

const LIVE_COMMIT = '1'.repeat(40);
const TARGET = '2'.repeat(40);
const DIGEST = 'sha256:' + 'b'.repeat(64);
const decide = (files: string[], relation: any = 'descendant', liveCommit: string | null = LIVE_COMMIT) =>
  decideApiAutoDeploy({ liveCommit, targetCommit: TARGET, relation, files });

test('a merge releases the API by itself only when nothing but API image files can have changed', () => {
  const deploy = decide(['api/src/routes/index.ts', 'api/public/logo.svg', 'indexer/src/main.rs', 'grpc/src/lib.rs',
    'docs/release.md', '.github/workflows/dusk.yml', 'deploy/aws/infra/test/api-release.test.ts', 'api/scripts/backfill.ts']);
  assert.equal(deploy.action, 'deploy');
  assert.deepEqual(deploy.apiFiles, ['api/src/routes/index.ts', 'api/public/logo.svg']);
  assert.equal(deploy.unrelatedFiles, 6);
  for (const held of [
    'protocol/dusk.lock.json', // the protocol identity the API, indexer and keepers must share
    'database/migrations/070_new_table.sql', // schema the API reads
    'deploy/aws/infra/lib/services.ts', // task settings and infrastructure never auto-apply
    'deploy/aws/infra/bin/app.ts',
    'deploy/aws/infra/release.config.example.json',
    '.dockerignore', // decides what enters the image
    'something-new/file.txt', // unknown paths need a human
  ]) {
    const decision = decide(['api/src/index.ts', held]);
    assert.equal(decision.action, 'hold', held);
    assert.deepEqual(decision.heldFiles, [held]);
  }
  assert.equal(decide(['indexer/src/main.rs', 'deploy/aws/infra/lib/services.ts']).action, 'skip', 'no API image change: nothing to release');
  assert.equal(decide([]).action, 'skip');
});

test('automatic releases compare against the live API commit and never go backwards', () => {
  assert.equal(decide([], 'same').action, 'skip');
  assert.match(decide(['api/src/index.ts'], 'ancestor').reason, /older than the live API/);
  assert.equal(decide(['api/src/index.ts'], 'ancestor').action, 'skip');
  assert.equal(decide(['api/src/index.ts'], 'diverged').action, 'hold');
  assert.equal(decide(['api/src/index.ts'], 'unknown').action, 'hold');
  assert.equal(decide(['api/src/index.ts'], null, null).action, 'hold', 'an untagged live image cannot be compared');
  assert.equal(publishedCommit([{ imageDigest: DIGEST, imageTags: [`${LIVE_COMMIT}-9-1`] }], DIGEST), LIVE_COMMIT);
  assert.equal(publishedCommit([{ imageDigest: DIGEST, imageTags: ['latest'] }], DIGEST), null);
  assert.equal(publishedCommit([{ imageDigest: DIGEST, imageTags: [`${LIVE_COMMIT}-9-1`, `${TARGET}-9-1`] }], DIGEST), null);
  assert.equal(publishedCommit([], DIGEST), null);
});

test('every path Dockerfile.dusk-api copies is classified, so a new image input cannot slip past', () => {
  const dockerfile = readFileSync(new URL('../../../../Dockerfile.dusk-api', import.meta.url), 'utf8');
  assert.doesNotMatch(dockerfile, /^\s*ADD\s/m, 'use COPY so the inputs stay explicit');
  const sources = dockerfile.split('\n').filter(line => /^\s*COPY\s/.test(line) && !/--from=/.test(line))
    .flatMap(line => line.trim().split(/\s+/).slice(1).filter(token => !token.startsWith('--')).slice(0, -1));
  assert.deepEqual(sources.sort(), ['api/package-lock.json', 'api/package-lock.json', 'api/package.json', 'api/package.json',
    'api/public', 'api/src', 'api/tsconfig.json', 'api/vendor', 'api/vendor', 'protocol'].sort(), 'update API_IMAGE_FILES with any new COPY source');
  for (const source of sources) {
    const sample = /\.[a-z]+$/.test(source) ? source : `${source}/sample.ts`;
    const { api, held } = classifyChangedFiles([sample]);
    if (source === 'protocol') assert.deepEqual(held, [sample], 'the protocol pin always needs a human release');
    else assert.deepEqual(api, [sample], `${source} must count as an API image change`);
  }
});

test('execution waits for an idle stack, no pending reviews and quiet release gates', () => {
  const mine = { ChangeSetName: 'api-release-x', Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE' };
  assertReadyToExecute({ StackStatus: 'UPDATE_COMPLETE' }, [mine], 'api-release-x');
  assertReadyToExecute({ StackStatus: 'UPDATE_ROLLBACK_COMPLETE' }, [mine,
    { ChangeSetName: 'empty', Status: 'FAILED', ExecutionStatus: 'UNAVAILABLE' },
    { ChangeSetName: 'old', Status: 'CREATE_COMPLETE', ExecutionStatus: 'OBSOLETE' }], 'api-release-x');
  assert.throws(() => assertReadyToExecute({ StackStatus: 'UPDATE_IN_PROGRESS' }, [mine], 'api-release-x'), /busy/);
  assert.throws(() => assertReadyToExecute({ StackStatus: 'UPDATE_COMPLETE' }, [mine,
    { ChangeSetName: 'keeper-activation', Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE' }], 'api-release-x'), /keeper-activation/);
  const ok = Object.values(V2_API_RELEASE.alarms).map(AlarmName => ({ AlarmName, StateValue: 'OK' }));
  assert.deepEqual(alarmProblems(ok), []);
  assert.equal(alarmProblems(ok.map(a => ({ ...a, StateValue: 'INSUFFICIENT_DATA' }))).length, 2);
  assert.equal(alarmProblems(ok.map(a => ({ ...a, AlarmName: a.AlarmName.replace('V2', '') }))).length, 2);
  assert.deepEqual(alarmProblems([{ ...ok[0], StateValue: 'ALARM' }, ok[1]]), [`${ok[0].AlarmName} is in ALARM`]);
  assert.deepEqual(alarmProblems([ok[0]]), [`release gate ${ok[1].AlarmName} is missing`]);
});

test('a rollout counts only when every service runs the new task definition and digest', () => {
  const task = 'arn:aws:ecs:ap-southeast-1:009853298730:task-definition/api:9';
  const arn = 'arn:aws:ecs:ap-southeast-1:009853298730:service/Cluster/api';
  const healthy = () => ({
    expected: { [arn]: { taskDefinition: task, containers: ['dusk-api'] } },
    services: [{ serviceArn: arn, desiredCount: 2, runningCount: 2,
      deployments: [{ status: 'PRIMARY', taskDefinition: task, rolloutState: 'COMPLETED' }] }],
    tasks: { [arn]: [1, 2].map(n => ({ taskArn: `t${n}`, lastStatus: 'RUNNING', taskDefinitionArn: task, containers: [{ name: 'dusk-api', imageDigest: DIGEST }] })) },
    digest: DIGEST,
  });
  assert.deepEqual(rolloutProblems(healthy()), []);
  for (const [mutate, message] of [
    [(r: any) => { r.services = []; }, /not found/],
    [(r: any) => { r.services[0].deployments.push({ status: 'ACTIVE', taskDefinition: 'old' }); }, /2 deployments/],
    [(r: any) => { r.services[0].deployments[0].taskDefinition = 'old'; }, /runs old/],
    [(r: any) => { r.services[0].deployments[0].rolloutState = 'IN_PROGRESS'; }, /rollout IN_PROGRESS/],
    [(r: any) => { r.services[0].runningCount = 1; }, /1\/2 tasks running/],
    [(r: any) => { r.tasks[arn].pop(); }, /1 running tasks, expected 2/],
    [(r: any) => { r.tasks[arn][1].containers[0].imageDigest = 'sha256:' + 'a'.repeat(64); }, /container dusk-api runs sha256:a/],
    [(r: any) => { r.tasks[arn][0].containers = []; }, /runs no image/],
    [(r: any) => { r.tasks[arn][0].taskDefinitionArn = 'old'; }, /task t1 runs old/],
  ] as const) {
    const r = healthy();
    mutate(r);
    assert.match(rolloutProblems(r).join('\n'), message);
  }
});

test('the plan names the containers that run the API image, for digest checks', () => {
  const image = { 'Fn::Join': ['@', ['repo', { Ref: 'apiImageDigest' }]] };
  const template = {
    Parameters: { apiImageDigest: { Type: 'String' } },
    Resources: {
      apiTask: { Type: 'AWS::ECS::TaskDefinition', Properties: { ContainerDefinitions: [
        { Name: 'dusk-api', Image: image }, { Name: 'log-router', Image: 'public.ecr.aws/fluent:1' }] } },
      apiService: { Type: 'AWS::ECS::Service', Properties: { TaskDefinition: { Ref: 'apiTask' } } },
    },
  };
  const plan = prepareApiRelease(template, [{ ParameterKey: 'apiImageDigest', ParameterValue: 'sha256:' + 'a'.repeat(64) }], DIGEST);
  assert.deepEqual(plan.imageContainers, { apiTask: ['dusk-api'] });
});

test('the automatic release summary says why it held and what a human must release', () => {
  const held = renderAutoDeployMarkdown({ decision: decide(['api/src/index.ts', 'database/migrations/070.sql']), steps: [], problems: [] });
  assert.match(held, /Automatic API release: hold/);
  assert.match(held, /`database\/migrations\/070\.sql`/);
  assert.match(held, /Release the API by hand once/);
  const released = renderAutoDeployMarkdown({ decision: decide(['api/src/index.ts']), outcome: 'released', steps: ['Checked change set'], problems: [] });
  assert.match(released, /Automatic API release: released/);
  const failed = renderAutoDeployMarkdown({ decision: decide(['api/src/index.ts']), outcome: 'rolled back', steps: [], problems: ['smoke failed'] });
  assert.match(failed, /\*\*Problems:\*\*\n- smoke failed/);
});

test('an image whose protocol pin is not verified on chain is held, and only a deployed pin passes', () => {
  const lock = (status?: string) => JSON.stringify({ revision: 'mainnet-2026-12-22', cluster: { name: 'mainnet-beta' },
    programs: [{ name: 'dusk', programId: 'Duskgc8p91jVZV5h9BrUitdZmLjqSVFakoWoW4sKTjcr', idl: { canonicalSha256: 'c'.repeat(64) } }], status });
  assert.equal(protocolReleaseProblem(lock('deployed')), null);
  for (const text of [lock('candidate'), lock(), '{', null])
    assert.ok(protocolReleaseProblem(text), `must hold ${text}`);
  assert.match(protocolReleaseProblem(lock('candidate'))!, /mainnet-2026-12-22 with status candidate/);
  const held = decideApiAutoDeploy({ liveCommit: 'a'.repeat(40), targetCommit: 'b'.repeat(40), relation: 'descendant',
    files: ['api/src/app.ts'], protocolProblem: protocolReleaseProblem(lock('candidate')) });
  assert.equal(held.action, 'hold');
  assert.match(held.reason, /not verified on chain/);
  assert.equal(decideApiAutoDeploy({ liveCommit: 'a'.repeat(40), targetCommit: 'b'.repeat(40), relation: 'descendant',
    files: ['api/src/app.ts'], protocolProblem: null }).action, 'deploy');
});

test('an image pinning another identity than the live services is a cutover, not an API release', () => {
  const lock = JSON.stringify({ revision: 'mainnet-2026-12-22', status: 'deployed', cluster: { name: 'mainnet-beta' },
    programs: [{ name: 'dusk', programId: 'Duskgc8p91jVZV5h9BrUitdZmLjqSVFakoWoW4sKTjcr', idl: { canonicalSha256: 'c'.repeat(64) } }] });
  const same = { DUSK_CLUSTER: 'mainnet-beta', DUSK_PROTOCOL_REVISION: 'mainnet-2026-12-22', DUSK_PROGRAM_ID: 'Duskgc8p91jVZV5h9BrUitdZmLjqSVFakoWoW4sKTjcr', DUSK_IDL_HASH: 'c'.repeat(64) };
  assert.equal(protocolReleaseProblem(lock, same), null);
  for (const key of Object.keys(same)) {
    assert.match(protocolReleaseProblem(lock, { ...same, [key]: 'different' })!, /protocol cutover/);
    assert.match(protocolReleaseProblem(lock, { ...same, [key]: undefined })!, /protocol cutover/);
  }
  assert.match(protocolReleaseProblem('{"status":"deployed"}', {})!, /complete mainnet/);
});

test('the V2 watch rejects an unhealthy API or a healthy response from the wrong deployment', () => {
  const live = { DUSK_CLUSTER: 'mainnet-beta', DUSK_PROTOCOL_REVISION: 'mainnet-2026-12-22', DUSK_PROGRAM_ID: 'v2' };
  const data = { cluster: live.DUSK_CLUSTER, protocolRevision: live.DUSK_PROTOCOL_REVISION, programs: { dusk: 'v2' }, deploymentError: null };
  assert.equal(statusProblem({ success: true, data }, live), null);
  assert.ok(statusProblem({ success: false, data }, live));
  for (const change of [{ deploymentError: 'unavailable' }, { cluster: 'devnet' },
    { protocolRevision: 'mainnet-2026-11-19' }, { programs: { dusk: 'original' } }])
    assert.ok(statusProblem({ success: true, data: { ...data, ...change } }, live));
});
