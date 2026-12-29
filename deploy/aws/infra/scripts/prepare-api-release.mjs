// API-only image releases for DuskServicesSingaporeV2. Starts from the LIVE
// template, changes only the apiImageDigest parameter, keeps every other
// parameter (indexerCommit, KeeperMode, ...) as UsePreviousValue and refuses any
// change set that would touch more than the API image tasks and their services.
//
// Without --auto-deploy it creates a change set for human review and never
// executes it. With --auto-deploy (the aws-production job after a merge) it:
//   1. releases only when every file changed since the live API's commit is an
//      API image file or cannot affect it; anything else holds for a human,
//   2. refuses while the stack is busy, another change set awaits review or a
//      release gate alarm fires,
//   3. executes the checked change set, cancels it if a gate fires mid-update,
//   4. checks ECS runs the new digest everywhere, then watches the gates and a
//      smoke test for 10 minutes, and
//   5. rolls back to the previous digest, through the same checks, on failure.
import { parseArgs } from 'node:util';
import { waitForApiRollout } from './wait-for-api-rollout.ts';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  COMMIT_PATTERN, DIGEST_PATTERN, V2_API_RELEASE, alarmProblems, assertReadyToExecute, decideApiAutoDeploy,
  prepareApiRelease, protocolReleaseProblem, publishedCommit, renderApiReleaseMarkdown, renderAutoDeployMarkdown, rolloutProblems, selectApiImage,
  statusProblem, summarizeChangeSet, validateApiChangeSet,
} from '../lib/api-release.ts';

const ACCOUNT = '009853298730';
const REGION = 'ap-southeast-1';
const STACK = V2_API_RELEASE.stack;
const { values } = parseArgs({ options: {
  profile: { type: 'string' },
  'api-digest': { type: 'string' },
  commit: { type: 'string' },
  'output-dir': { type: 'string' },
  'change-set-name': { type: 'string' },
  'create-change-set': { type: 'boolean', default: false },
  'summary-markdown': { type: 'string' },
  'auto-deploy': { type: 'boolean', default: false },
  'decide-only': { type: 'boolean', default: false },
  'repo-dir': { type: 'string' },
  'github-output': { type: 'string' },
  // Overrides for offline tests only; the workflow never passes them.
  'smoke-url': { type: 'string' },
  'monitor-seconds': { type: 'string' },
  'poll-seconds': { type: 'string' },
} });
const auto = values['auto-deploy'];
if (!values['output-dir']) throw Error('--output-dir is required');
if (values['decide-only'] && !auto) throw Error('--decide-only needs --auto-deploy');
if (auto) {
  if (!values['api-digest'] || !values.commit) throw Error('--auto-deploy needs --api-digest (from the publish job) and --commit');
  if (values['change-set-name']) throw Error('--auto-deploy names its own change sets');
} else if (!!values['api-digest'] === !!values.commit) throw Error('Pass exactly one of --api-digest sha256:<64 hex> or --commit <40 hex>');
if (values['api-digest'] && !DIGEST_PATTERN.test(values['api-digest'])) throw Error('--api-digest must be sha256:<64 hex>');
if (values.commit && !COMMIT_PATTERN.test(values.commit)) throw Error('--commit must be a full 40-character SHA');
if (values['change-set-name'] && !/^api-release-[A-Za-z0-9-]{1,100}$/.test(values['change-set-name']))
  throw Error('--change-set-name must start with api-release- (the release roles are scoped to that prefix)');
const seconds = (name, fallback) => {
  const value = values[name] === undefined ? fallback : Number(values[name]);
  if (!Number.isInteger(value) || value < 0) throw Error(`--${name} must be whole seconds`);
  return value;
};
const monitorSeconds = seconds('monitor-seconds', 600);
const pollSeconds = Math.max(1, seconds('poll-seconds', 30));
const smokeUrl = values['smoke-url'] ?? V2_API_RELEASE.statusUrl;

const directory = resolve(values['output-dir']);
mkdirSync(directory, { recursive: true, mode: 0o700 });
// --profile for a local login; without it the AWS CLI uses ambient credentials (GitHub OIDC).
const aws = (...args) => {
  const r = spawnSync(process.env.AWS_CLI || 'aws',
    [...args, ...(values.profile ? ['--profile', values.profile] : []), '--region', REGION, '--no-cli-pager', '--output', 'json'],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw Error(r.stderr || 'AWS request failed');
  return JSON.parse(r.stdout || '{}');
};
const save = (name, value) => {
  const path = join(directory, name);
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  return path;
};
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const short = digest => digest.slice(7, 19);
const output = (key, value) => { if (values['github-output']) appendFileSync(values['github-output'], `${key}=${value}\n`); };
const describeStack = () => aws('cloudformation', 'describe-stacks', '--stack-name', STACK).Stacks[0];
const liveTemplate = () => {
  const body = aws('cloudformation', 'get-template', '--stack-name', STACK, '--template-stage', 'Original').TemplateBody;
  return typeof body === 'string' ? JSON.parse(body) : body;
};

if (aws('sts', 'get-caller-identity').Account !== ACCOUNT) throw Error('Unexpected AWS account');
const stack = describeStack();
if (!['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'].includes(stack.StackStatus))
  throw Error(`${STACK} is ${stack.StackStatus}; wait for it to stabilize`);
const live = liveTemplate();
save('template-before.json', live);
save('stack-before.json', stack);

// Only images the main publish workflow pushed to the registry's API repository are releasable.
const registry = aws('cloudformation', 'describe-stacks', '--stack-name', 'DuskRegistry').Stacks[0];
const repositoryUri = registry.Outputs?.find(o => o.OutputKey === 'apiRepository')?.OutputValue ?? '';
const repository = /^\d{12}\.dkr\.ecr\.ap-southeast-1\.amazonaws\.com\/([a-z0-9._/-]+)$/.exec(repositoryUri)?.[1];
if (!repository) throw Error('DuskRegistry has no apiRepository output');
const describeImage = digest => aws('ecr', 'describe-images', '--repository-name', repository, '--image-ids', `imageDigest=${digest}`).imageDetails ?? [];
const details = values['api-digest'] ? describeImage(values['api-digest'])
  : aws('ecr', 'describe-images', '--repository-name', repository, '--filter', 'tagStatus=TAGGED').imageDetails;
const image = selectApiImage(details ?? [], values['api-digest'] ? { digest: values['api-digest'] } : { commit: values.commit });
if (auto && image.commit !== values.commit) throw Error(`API image ${image.digest} was built from ${image.commit}, not ${values.commit}`);
// An image whose protocol pin is not verified on chain is never released, by
// hand or automatically: it would point production at programs that may not exist.
const lockAtImage = spawnSync('git', ['-C', resolve(values['repo-dir'] ?? '.'), 'show', `${image.commit}:protocol/protocol.lock.json`],
  { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
const liveApiEnvironment = Object.fromEntries((Object.values(live.Resources)
  .filter(r => r.Type === 'AWS::ECS::TaskDefinition').flatMap(r => r.Properties?.ContainerDefinitions ?? [])
  .find(c => c.Name === 'dusk-api')?.Environment ?? []).map(e => [e.Name, e.Value]));
const protocolProblem = protocolReleaseProblem(lockAtImage.status === 0 ? lockAtImage.stdout : null, liveApiEnvironment);
if (protocolProblem && !auto) throw Error(protocolProblem);

const summary = { stack: STACK, image: { repository, ...image }, executed: false };
let plan;
const finish = () => {
  save('summary.json', summary);
  if (values['summary-markdown']) {
    if (summary.autoDeploy) appendFileSync(values['summary-markdown'], renderAutoDeployMarkdown(summary.autoDeploy) + '\n');
    if (plan) appendFileSync(values['summary-markdown'], renderApiReleaseMarkdown(summary));
  }
  console.log(JSON.stringify(summary, null, 2));
  for (const problem of summary.autoDeploy?.problems ?? []) console.error(problem);
  if (summary.changeSet?.problem) console.error(summary.changeSet.problem);
};

// ---- Automatic release decision ------------------------------------------
if (auto) {
  const repoDir = resolve(values['repo-dir'] ?? '.');
  const git = (...args) => spawnSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const relationOf = (from, to) => {
    if (git('rev-parse', '--is-shallow-repository').stdout.trim() !== 'false')
      throw Error('Automatic releases compare full git history; check out with fetch-depth: 0');
    if (from === to) return 'same';
    if (git('cat-file', '-e', `${to}^{commit}`).status !== 0) throw Error(`${to} is not in the checkout`);
    if (git('cat-file', '-e', `${from}^{commit}`).status !== 0) return 'unknown';
    if (git('merge-base', '--is-ancestor', from, to).status === 0) return 'descendant';
    if (git('merge-base', '--is-ancestor', to, from).status === 0) return 'ancestor';
    return 'diverged';
  };
  const changedFiles = (from, to) => {
    const r = git('diff', '--name-only', '--no-renames', '-z', from, to);
    if (r.status !== 0) throw Error(r.stderr || 'git diff failed');
    return r.stdout.split('\0').filter(Boolean);
  };
  const liveDigest = stack.Parameters.find(p => p.ParameterKey === 'apiImageDigest')?.ParameterValue;
  let liveCommit = null;
  if (liveDigest === image.digest) liveCommit = image.commit;
  else if (liveDigest && DIGEST_PATTERN.test(liveDigest)) {
    try { liveCommit = publishedCommit(describeImage(liveDigest), liveDigest); } catch { liveCommit = null; }
  }
  const relation = liveCommit ? relationOf(liveCommit, image.commit) : null;
  const decision = decideApiAutoDeploy({
    liveCommit, targetCommit: image.commit, relation, files: relation === 'descendant' ? changedFiles(liveCommit, image.commit) : [],
    protocolProblem,
  });
  summary.autoDeploy = { decision, steps: [], problems: [] };
  output('action', decision.action);
  if (decision.action === 'hold' && process.env.GITHUB_ACTIONS) console.log(`::warning title=API release held::${decision.reason}`);
  if (values['decide-only'] || decision.action !== 'deploy') {
    summary.autoDeploy.outcome = values['decide-only'] && decision.action === 'deploy' ? 'release next' : decision.action;
    finish();
    process.exit(0);
  }
}

// ---- Change sets ------------------------------------------------------------
/** Upload the plan's template, create its change set and prove it is API-only. Deletes it if not. */
function createCheckedChangeSet(release, name, prefix, previousParameters) {
  const templateText = JSON.stringify(release.template, null, 2) + '\n';
  const templateSha256 = createHash('sha256').update(templateText).digest('hex');
  const templateFile = save(`${prefix}api-release-template.json`, templateText);
  const parameterFile = save(`${prefix}api-release-parameters.json`, release.parameters);
  const toolkit = aws('cloudformation', 'describe-stacks', '--stack-name', 'CDKToolkit').Stacks[0];
  const outputs = Object.fromEntries(toolkit.Outputs.map(o => [o.OutputKey, o.OutputValue]));
  const key = `${V2_API_RELEASE.templatePrefix}/${templateSha256}.json`;
  aws('s3api', 'put-object', '--bucket', outputs.BucketName, '--key', key, '--body', templateFile,
    '--server-side-encryption', 'AES256', '--content-type', 'application/json');
  const description = `API image ${short(release.apiImageDigest.from)} -> ${short(release.apiImageDigest.to)}${prefix ? ' (rollback)' : ''}. `
    + `Only the API image tasks and their services. ${auto ? 'Automatic release after checks.' : 'Prepared, not executed.'}`;
  aws('cloudformation', 'create-change-set', '--stack-name', STACK, '--change-set-name', name, '--change-set-type', 'UPDATE',
    '--template-url', `https://${outputs.BucketDomainName}/${key}`,
    '--parameters', `file://${parameterFile.replace(/\\/g, '/')}`,
    '--capabilities', 'CAPABILITY_IAM', '--description', description);
  let review;
  for (let attempt = 0; attempt < 60; attempt++) {
    review = aws('cloudformation', 'describe-change-set', '--stack-name', STACK, '--change-set-name', name, '--include-property-values');
    if (!['CREATE_PENDING', 'CREATE_IN_PROGRESS'].includes(review.Status)) break;
    pause(5000);
  }
  save(`${prefix}change-set.json`, review);
  const result = {
    name, id: review.ChangeSetId, status: review.Status, reason: review.StatusReason ?? null, changes: summarizeChangeSet(review),
    console: `https://${REGION}.console.aws.amazon.com/cloudformation/home?region=${REGION}#/stacks/changesets/changes`
      + `?stackId=${encodeURIComponent(stack.StackId)}&changeSetId=${encodeURIComponent(review.ChangeSetId)}`,
    templateSha256, reviewed: false, executed: false,
  };
  try {
    validateApiChangeSet(release, review, previousParameters);
    result.reviewed = true;
  } catch (error) {
    result.problem = error.message;
    // Leave nothing executable behind; change-set.json keeps the full review.
    try {
      aws('cloudformation', 'delete-change-set', '--stack-name', STACK, '--change-set-name', name);
      result.deleted = true;
    } catch { result.deleted = false; }
  }
  return result;
}

plan = prepareApiRelease(live, stack.Parameters, image.digest);
Object.assign(summary, {
  apiImageDigest: plan.apiImageDigest, apiTask: plan.apiTask,
  rolling: { tasks: plan.tasks, services: Object.keys(plan.services) }, untouchedKeepers: plan.keepers,
  partnerOrigins: plan.partnerOrigins, templateChanges: plan.templateChanges,
  keptParameters: plan.parameters.filter(p => p.UsePreviousValue).map(p => p.ParameterKey),
});
if (!values['create-change-set'] && !auto) {
  const templateText = JSON.stringify(plan.template, null, 2) + '\n';
  save('api-release-template.json', templateText);
  save('api-release-parameters.json', plan.parameters);
  summary.templateSha256 = createHash('sha256').update(templateText).digest('hex');
  finish();
  process.exit(0);
}
const name = values['change-set-name'] ?? `api-release-${image.commit.slice(0, 12)}-${stamp()}`;
summary.changeSet = createCheckedChangeSet(plan, name, '', stack.Parameters);
summary.templateSha256 = summary.changeSet.templateSha256;
if (!summary.changeSet.reviewed) {
  if (summary.autoDeploy) summary.autoDeploy.outcome = 'refused';
  process.exitCode = 1;
}
if (!auto || process.exitCode) { output('outcome', summary.autoDeploy?.outcome ?? 'prepared'); finish(); process.exit(); }

// ---- Automatic execution ----------------------------------------------------
// Deliberately no UpdateStack, UpdateService or RunTask: CloudFormation applies
// exactly the change set checked above, with the stack's own service role.
const { steps, problems } = summary.autoDeploy;
const gates = () => alarmProblems(aws('cloudwatch', 'describe-alarms', '--alarm-names', ...Object.values(V2_API_RELEASE.alarms)).MetricAlarms ?? []);
const physicalId = id => aws('cloudformation', 'describe-stack-resource', '--stack-name', STACK, '--logical-resource-id', id).StackResourceDetail.PhysicalResourceId;

/** Execute a checked change set and wait for CloudFormation to finish. */
function executeAndWait(changeSetName, cancelOnGate) {
  const before = describeStack().LastUpdatedTime;
  aws('cloudformation', 'execute-change-set', '--stack-name', STACK, '--change-set-name', changeSetName);
  let started = false;
  let cancelled = false;
  const deadline = Date.now() + 45 * 60 * 1000;
  for (;;) {
    const current = describeStack();
    if (current.StackStatus.endsWith('_IN_PROGRESS')) started = true;
    else if (started || current.LastUpdatedTime !== before) return current.StackStatus;
    if (started && cancelOnGate && !cancelled && current.StackStatus === 'UPDATE_IN_PROGRESS') {
      const firing = gates();
      if (firing.length) {
        steps.push(`Release gate fired during the update (${firing.join('; ')}); cancelled it so CloudFormation restores the previous version.`);
        aws('cloudformation', 'cancel-update-stack', '--stack-name', STACK);
        cancelled = true;
      }
    }
    if (Date.now() > deadline) throw Error(`${STACK} is still ${current.StackStatus} after 45 minutes. A human must look now.`);
    pause(pollSeconds * 1000);
  }
}

/** Read the actual running tasks as well as the service deployment state. */
function snapshot(release, digest) {
  const expected = {};
  for (const [service, task] of Object.entries(release.services))
    expected[physicalId(service)] = { taskDefinition: physicalId(task), containers: release.imageContainers[task] };
  const arns = Object.keys(expected);
  const cluster = arns[0].split('/')[1];
  const services = aws('ecs', 'describe-services', '--cluster', cluster, '--services', ...arns).services ?? [];
  const tasks = {};
  for (const arn of arns) {
    const list = aws('ecs', 'list-tasks', '--cluster', cluster, '--service-name', arn.split('/').pop(), '--desired-status', 'RUNNING').taskArns ?? [];
    tasks[arn] = list.length ? aws('ecs', 'describe-tasks', '--cluster', cluster, '--tasks', ...list).tasks ?? [] : [];
  }
  return { expected, services, tasks, digest };
}

function rollout(release, digest, restoring = false) {
  return waitForApiRollout({
    inspect: () => snapshot(release, digest),
    // The alarm that required rollback must not interrupt restoration.
    gates: restoring ? () => [] : gates,
    pause, intervalMs: pollSeconds * 1000,
  });
}

async function smoke() {
  try {
    const response = await fetch(smokeUrl, { redirect: 'error', signal: AbortSignal.timeout(10000), headers: { 'user-agent': 'dusk-api-release' } });
    if (response.status !== 200) return `HTTP ${response.status}`;
    return statusProblem(await response.json(), liveApiEnvironment);
  } catch (error) { return error.message; }
}

/** Watch the gates and the smoke test; returns the reason to roll back, if any. */
async function watch(release, digest) {
  const end = Date.now() + monitorSeconds * 1000;
  let failures = 0;
  for (;;) {
    const firing = gates();
    if (firing.length) return `release gate fired: ${firing.join('; ')}`;
    const failure = await smoke();
    failures = failure ? failures + 1 : 0;
    if (failures >= 3) return `${smokeUrl} failed 3 times in a row (${failure})`;
    if (Date.now() >= end) break;
    pause(pollSeconds * 1000);
  }
  const after = rolloutProblems(snapshot(release, digest));
  return after.length ? `after watching: ${after.join('; ')}` : null;
}

/** Put the previous digest back through the same checks. Returns true when it is verified live. */
function rollBack(previousDigest) {
  steps.push(`Rolling back to ${short(previousDigest)} through the same checks.`);
  const current = describeStack();
  const back = prepareApiRelease(liveTemplate(), current.Parameters, previousDigest);
  const changeSet = createCheckedChangeSet(back, `api-release-rollback-${image.commit.slice(0, 12)}-${stamp()}`, 'rollback-', current.Parameters);
  summary.rollback = changeSet;
  if (!changeSet.reviewed) { problems.push(`The rollback change set failed its checks: ${changeSet.problem}`); return false; }
  const status = executeAndWait(changeSet.name, false);
  changeSet.executed = true;
  if (status !== 'UPDATE_COMPLETE') { problems.push(`The rollback ended ${status}.`); return false; }
  const left = rollout(back, previousDigest, true);
  if (left.length) { problems.push(`After the rollback: ${left.join('; ')}`); return false; }
  steps.push(`Rolled back: ECS runs ${short(previousDigest)} everywhere again.`);
  return true;
}

let executed = false;
try {
  const waiting = aws('cloudformation', 'list-change-sets', '--stack-name', STACK).Summaries ?? [];
  assertReadyToExecute(describeStack(), waiting, name);
  const firing = gates();
  if (firing.length) throw Error(`Not releasing into a live problem: ${firing.join('; ')}`);
  steps.push(`Checked change set \`${name}\`: only the API image tasks and their services change.`);
  const status = executeAndWait(name, true);
  executed = true;
  summary.executed = summary.changeSet.executed = true;
  if (status !== 'UPDATE_COMPLETE') {
    // CloudFormation already restored the previous version (or needs a human if the rollback failed).
    summary.autoDeploy.outcome = status === 'UPDATE_ROLLBACK_COMPLETE' ? 'rolled back by CloudFormation' : 'failed';
    problems.push(`The update ended ${status}.${status === 'UPDATE_ROLLBACK_COMPLETE' ? '' : ' A human must look now.'}`);
  } else {
    steps.push(`CloudFormation finished: ${plan.tasks.length} task definitions and ${Object.keys(plan.services).length} services updated.`);
    const rolled = rollout(plan, image.digest);
    const reason = rolled.length ? `the rollout did not converge: ${rolled.join('; ')}` : await watch(plan, image.digest);
    if (!reason) {
      const watched = monitorSeconds >= 60 ? `${Math.round(monitorSeconds / 60)} minutes` : `${monitorSeconds} seconds`;
      steps.push(`ECS runs ${short(image.digest)} in every API image task; gates and ${smokeUrl} stayed healthy for ${watched}.`);
      summary.autoDeploy.outcome = 'released';
    } else {
      problems.push(reason);
      summary.autoDeploy.outcome = rollBack(plan.apiImageDigest.from) ? 'rolled back' : 'failed';
    }
  }
} catch (error) {
  problems.push(error.message);
  if (!executed) {
    summary.autoDeploy.outcome = 'refused';
    try { aws('cloudformation', 'delete-change-set', '--stack-name', STACK, '--change-set-name', name); summary.changeSet.deleted = true; } catch {}
  } else {
    let restored = false;
    try { restored = rollBack(plan.apiImageDigest.from); } catch (rollbackError) { problems.push(`Rollback failed: ${rollbackError.message}`); }
    summary.autoDeploy.outcome = restored ? 'rolled back' : 'failed';
  }
}
if (summary.autoDeploy.outcome !== 'released') process.exitCode = 1;
if (summary.autoDeploy.outcome === 'failed') problems.push(`A human must check ${STACK} and the API now.`);
output('outcome', summary.autoDeploy.outcome);
finish();
