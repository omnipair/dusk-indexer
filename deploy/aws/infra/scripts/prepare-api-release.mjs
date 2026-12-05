// Prepare an API-only image release for DuskServicesSingapore. Starts from the
// LIVE template, changes only the apiImageDigest parameter, keeps every other
// parameter (indexerCommit, KeeperMode, ...) as UsePreviousValue and refuses any
// change set that would touch more than the API image tasks and their services.
// It creates a change set for human review. It never executes one.
import { parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  COMMIT_PATTERN, DIGEST_PATTERN, prepareApiRelease, renderApiReleaseMarkdown, selectApiImage,
  summarizeChangeSet, validateApiChangeSet,
} from '../lib/api-release.ts';

const ACCOUNT = '009853298730';
const REGION = 'ap-southeast-1';
const STACK = 'DuskServicesSingapore';
const { values } = parseArgs({ options: {
  profile: { type: 'string' },
  'api-digest': { type: 'string' },
  commit: { type: 'string' },
  'output-dir': { type: 'string' },
  'change-set-name': { type: 'string' },
  'create-change-set': { type: 'boolean', default: false },
  'summary-markdown': { type: 'string' },
} });
if (!values['output-dir']) throw Error('--output-dir is required');
if (!!values['api-digest'] === !!values.commit) throw Error('Pass exactly one of --api-digest sha256:<64 hex> or --commit <40 hex>');
if (values['api-digest'] && !DIGEST_PATTERN.test(values['api-digest'])) throw Error('--api-digest must be sha256:<64 hex>');
if (values.commit && !COMMIT_PATTERN.test(values.commit)) throw Error('--commit must be a full 40-character SHA');
if (values['change-set-name'] && !/^api-release-[A-Za-z0-9-]{1,100}$/.test(values['change-set-name']))
  throw Error('--change-set-name must start with api-release- (the release role is scoped to that prefix)');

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

if (aws('sts', 'get-caller-identity').Account !== ACCOUNT) throw Error('Unexpected AWS account');
const stack = aws('cloudformation', 'describe-stacks', '--stack-name', STACK).Stacks[0];
if (!['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'].includes(stack.StackStatus))
  throw Error(`${STACK} is ${stack.StackStatus}; wait for it to stabilize`);
const original = aws('cloudformation', 'get-template', '--stack-name', STACK, '--template-stage', 'Original').TemplateBody;
const live = typeof original === 'string' ? JSON.parse(original) : original;
save('template-before.json', live);
save('stack-before.json', stack);

// Only images the main publish workflow pushed to the registry's API repository are releasable.
const registry = aws('cloudformation', 'describe-stacks', '--stack-name', 'DuskRegistry').Stacks[0];
const repositoryUri = registry.Outputs?.find(o => o.OutputKey === 'apiRepository')?.OutputValue ?? '';
const repository = /^\d{12}\.dkr\.ecr\.ap-southeast-1\.amazonaws\.com\/([a-z0-9._/-]+)$/.exec(repositoryUri)?.[1];
if (!repository) throw Error('DuskRegistry has no apiRepository output');
const details = values['api-digest']
  ? aws('ecr', 'describe-images', '--repository-name', repository, '--image-ids', `imageDigest=${values['api-digest']}`).imageDetails
  : aws('ecr', 'describe-images', '--repository-name', repository, '--filter', 'tagStatus=TAGGED').imageDetails;
const image = selectApiImage(details ?? [], { digest: values['api-digest'], commit: values.commit });

const plan = prepareApiRelease(live, stack.Parameters, image.digest);
const templateText = JSON.stringify(plan.template, null, 2) + '\n';
const templateFile = save('api-release-template.json', templateText);
const templateSha256 = createHash('sha256').update(templateText).digest('hex');
const parameterFile = save('api-release-parameters.json', plan.parameters);
const summary = {
  stack: STACK, image: { repository, ...image }, apiImageDigest: plan.apiImageDigest, apiTask: plan.apiTask,
  rolling: { tasks: plan.tasks, services: Object.keys(plan.services) }, untouchedKeepers: plan.keepers,
  partnerOrigins: plan.partnerOrigins, templateChanges: plan.templateChanges, templateSha256,
  keptParameters: plan.parameters.filter(p => p.UsePreviousValue).map(p => p.ParameterKey), executed: false,
};

if (values['create-change-set']) {
  const toolkit = aws('cloudformation', 'describe-stacks', '--stack-name', 'CDKToolkit').Stacks[0];
  const outputs = Object.fromEntries(toolkit.Outputs.map(o => [o.OutputKey, o.OutputValue]));
  const key = `api-release/${templateSha256}.json`;
  aws('s3api', 'put-object', '--bucket', outputs.BucketName, '--key', key, '--body', templateFile,
    '--server-side-encryption', 'AES256', '--content-type', 'application/json');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const name = values['change-set-name'] ?? `api-release-${image.commit.slice(0, 12)}-${stamp}`;
  const description = `API image ${plan.apiImageDigest.from.slice(7, 19)} -> ${image.digest.slice(7, 19)} from commit ${image.commit.slice(0, 12)}. `
    + 'Only the API image tasks and their services. Prepared, not executed.';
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
  save('change-set.json', review);
  summary.changeSet = {
    name, id: review.ChangeSetId, status: review.Status, reason: review.StatusReason ?? null, changes: summarizeChangeSet(review),
    console: `https://${REGION}.console.aws.amazon.com/cloudformation/home?region=${REGION}#/stacks/changesets/changes`
      + `?stackId=${encodeURIComponent(stack.StackId)}&changeSetId=${encodeURIComponent(review.ChangeSetId)}`,
    reviewed: false,
  };
  try {
    validateApiChangeSet(plan, review, stack.Parameters);
    summary.changeSet.reviewed = true;
  } catch (error) {
    summary.changeSet.problem = error.message;
    // Leave nothing executable behind; change-set.json keeps the full review.
    try {
      aws('cloudformation', 'delete-change-set', '--stack-name', STACK, '--change-set-name', name);
      summary.changeSet.deleted = true;
    } catch { summary.changeSet.deleted = false; }
    process.exitCode = 1;
  }
}
save('summary.json', summary);
if (values['summary-markdown']) appendFileSync(values['summary-markdown'], renderApiReleaseMarkdown(summary));
console.log(JSON.stringify(summary, null, 2));
if (process.exitCode) console.error(summary.changeSet.problem);
// Deliberately no ExecuteChangeSet, UpdateStack, UpdateService or RunTask.
