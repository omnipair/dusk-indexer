import { rolloutProblems } from '../lib/api-release.js';

type Snapshot = Parameters<typeof rolloutProblems>[0];
type Probe = {
  inspect: () => Snapshot;
  gates: () => string[];
  pause: (ms: number) => void;
  intervalMs: number;
  now?: () => number;
};

// CloudFormation may finish before ECS removes the deployment it drained.
// Retry only this transition, with the expected primary already in place.
function settling(snapshot: Snapshot): boolean {
  let pending = false;
  for (const [arn, expected] of Object.entries(snapshot.expected)) {
    const service = snapshot.services.find(s => s.serviceArn === arn);
    const deployments = service?.deployments ?? [];
    const primary = deployments.find((d: { status: string }) => d.status === 'PRIMARY');
    if (!primary || primary.taskDefinition !== expected.taskDefinition ||
        !['IN_PROGRESS', 'COMPLETED'].includes(primary.rolloutState)) return false;
    if (primary.rolloutState === 'IN_PROGRESS') pending = true;
    for (const other of deployments) {
      if (other === primary) continue;
      if (!['ACTIVE', 'DRAINING'].includes(other.status) || other.runningCount !== 0 ||
          other.pendingCount !== 0 || other.rolloutState === 'FAILED') return false;
      pending = true;
    }
    // A wrong running image, missing task or count mismatch is not bookkeeping.
    const running = (snapshot.tasks[arn] ?? []).filter(task => task.lastStatus === 'RUNNING');
    if (!service.desiredCount || service.runningCount !== service.desiredCount ||
        running.length !== service.desiredCount || running.some(task =>
          task.taskDefinitionArn !== expected.taskDefinition || expected.containers.some(name =>
            task.containers?.find((c: { name: string }) => c.name === name)?.imageDigest !== snapshot.digest)))
      return false;
  }
  return pending;
}

export function waitForApiRollout({ inspect, gates, pause, intervalMs, now = Date.now }: Probe): string[] {
  const deadline = now() + 180_000;
  for (;;) {
    const alarms = gates();
    if (alarms.length) return alarms;
    const snapshot = inspect();
    const problems = rolloutProblems(snapshot);
    if (!problems.length || !settling(snapshot)) return problems;
    const remaining = deadline - now();
    if (remaining <= 0) return problems;
    pause(Math.min(intervalMs, remaining));
  }
}
