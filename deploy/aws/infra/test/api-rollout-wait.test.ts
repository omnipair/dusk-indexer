import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitForApiRollout } from '../scripts/wait-for-api-rollout.js';
import { decideApiAutoDeploy } from '../lib/api-release.js';

const digest = 'sha256:' + 'b'.repeat(64);
function snapshot(pending: boolean) {
  const primary = { status: 'PRIMARY', rolloutState: pending ? 'IN_PROGRESS' : 'COMPLETED',
    taskDefinition: 'new', runningCount: 1, pendingCount: 0 };
  const old = { status: 'DRAINING', rolloutState: 'COMPLETED',
    taskDefinition: 'old', runningCount: 0, pendingCount: 0 };
  return {
    digest,
    expected: { api: { taskDefinition: 'new', containers: ['dusk-api'] } },
    services: [{ serviceArn: 'api', desiredCount: 1, runningCount: 1,
      deployments: pending ? [primary, old] : [primary] }],
    tasks: { api: [{ lastStatus: 'RUNNING', taskDefinitionArn: 'new', taskArn: 'running',
      containers: [{ name: 'dusk-api', imageDigest: digest }] }] },
  };
}

function simulate(read: (time: number) => ReturnType<typeof snapshot>, alarmAt = Infinity) {
  let elapsed = 0, reads = 0;
  const problems = waitForApiRollout({
    now: () => elapsed, pause: ms => { elapsed += ms; },
    intervalMs: 30_000, gates: () => elapsed >= alarmAt ? ['5xx alarm'] : [],
    inspect: () => { reads++; return read(elapsed); },
  });
  return { problems, reads, elapsed };
}

test('waits for the last 26 seconds of ECS bookkeeping after CloudFormation reports completion', () => {
  assert.deepEqual(simulate(time => snapshot(time < 26_000)), { problems: [], reads: 2, elapsed: 30_000 });
  assert.deepEqual(simulate(() => snapshot(false)), { problems: [], reads: 1, elapsed: 0 });
});

test('an alarm during convergence stops the release before another observation', () => {
  assert.deepEqual(simulate(() => snapshot(true), 30_000), { problems: ['5xx alarm'], reads: 1, elapsed: 30_000 });
});

test('an indefinitely draining task set still fails the original rollout checks after three minutes', () => {
  const result = simulate(() => snapshot(true));
  assert.equal(result.elapsed, 180_000);
  assert.match(result.problems.join(' '), /2 deployments.*IN_PROGRESS/);
});

test('a failure, unexpected task, missing container, wrong digest or live old deployment fails immediately', () => {
  for (const change of [
    (s: ReturnType<typeof snapshot>) => { s.services[0].deployments[0].rolloutState = 'FAILED'; },
    (s: ReturnType<typeof snapshot>) => { s.services[0].deployments[0].taskDefinition = 'wrong'; },
    (s: ReturnType<typeof snapshot>) => { s.services[0].runningCount = 0; },
    (s: ReturnType<typeof snapshot>) => { s.services[0].deployments[1].runningCount = 1; },
    (s: ReturnType<typeof snapshot>) => { s.tasks.api[0].taskDefinitionArn = 'old'; },
    (s: ReturnType<typeof snapshot>) => { s.tasks.api[0].containers = []; },
    (s: ReturnType<typeof snapshot>) => { s.tasks.api[0].containers[0].imageDigest = 'wrong'; },
  ]) {
    const s = snapshot(true);
    change(s);
    const result = simulate(() => s);
    assert.equal(result.reads, 1);
    assert.ok(result.problems.length);
  }
});

test('a release script update can ship pending API changes without relaxing the migration hold', () => {
  const files = ['api/src/utils/perfMetrics.ts', 'deploy/aws/infra/scripts/prepare-api-release.mjs',
    'deploy/aws/infra/scripts/wait-for-api-rollout.ts', 'deploy/aws/infra/test/api-rollout-wait.test.ts',
    'deploy/aws/infra/README.md'];
  const input = { liveCommit: '1'.repeat(40), targetCommit: '2'.repeat(40), relation: 'descendant' as const, files };
  assert.equal(decideApiAutoDeploy(input).action, 'deploy');
  assert.equal(decideApiAutoDeploy({ ...input, files: [...files, 'database/migrations/064.sql'] }).action, 'hold');
});
