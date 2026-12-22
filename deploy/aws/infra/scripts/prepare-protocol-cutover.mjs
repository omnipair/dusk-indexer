// Prepares (never executes) the change set that moves one live service stack to
// the protocol pinned in protocol/protocol.lock.json, which must be `deployed`.
// Run it for DuskIndexerOregon first, then DuskServicesSingapore:
//
//   npm run prepare:protocol-cutover -- --stack DuskIndexerOregon --indexer-digest sha256:... \
//     --commit <main sha> --output-dir /abs/path/cutover-oregon [--create-change-set]
//   npm run prepare:protocol-cutover -- --stack DuskServicesSingapore --api-digest sha256:... \
//     --grpc-digest sha256:... --commit <main sha> --output-dir /abs/path/cutover-singapore [--create-change-set]
//
// It patches the deployed template: only the identity variables of non-keeper
// tasks and the named image parameters change; keepers and hosts stay as
// deployed. With --create-change-set it uploads that template, creates the
// change set and refuses it unless AWS's computed scope is exactly those task
// definitions and services. A human reviews and executes it in the console.
import { parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { loadProtocolIdentity } from '../lib/config.ts';
import { prepareProtocolCutover, validateCutoverChangeSet } from '../lib/protocol-cutover.ts';

const REGIONS = { DuskServicesSingapore: 'ap-southeast-1', DuskIndexerOregon: 'us-west-2' };
const { values } = parseArgs({ options: {
  profile: { type: 'string', default: 'dusk-admin' },
  stack: { type: 'string' },
  'output-dir': { type: 'string' },
  'api-digest': { type: 'string' },
  'grpc-digest': { type: 'string' },
  'indexer-digest': { type: 'string' },
  commit: { type: 'string' },
  'change-set-name': { type: 'string' },
  'create-change-set': { type: 'boolean', default: false },
} });
const region = REGIONS[values.stack];
if (!region) throw Error(`--stack must be one of ${Object.keys(REGIONS).join(', ')}`);
if (!values['output-dir']) throw Error('--output-dir is required');
if (!values.commit) throw Error('--commit (the promoted main commit the images were built from) is required');
const identity = loadProtocolIdentity();
const directory = resolve(values['output-dir']);
mkdirSync(directory, { recursive: true, mode: 0o700 });
const awsIn = (where, ...args) => {
  const r = spawnSync('aws', [...args, '--profile', values.profile, '--region', where, '--no-cli-pager', '--output', 'json'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120000 });
  if (r.status !== 0) throw Error(r.stderr || 'AWS request failed');
  return JSON.parse(r.stdout || '{}');
};
const aws = (...args) => awsIn(region, ...args);
const save = (name, value) => { const path = join(directory, name); writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 }); return path; };
if (aws('sts', 'get-caller-identity').Account !== '009853298730') throw Error('Unexpected AWS account');
const stack = aws('cloudformation', 'describe-stacks', '--stack-name', values.stack).Stacks[0];
if (!['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'].includes(stack.StackStatus)) throw Error('Wait for the stack to stabilize');
const original = aws('cloudformation', 'get-template', '--stack-name', stack.StackName, '--template-stage', 'Original').TemplateBody;
const source = typeof original === 'string' ? JSON.parse(original) : original;
save('template-before.json', source);
save('stack-before.json', stack);
// The images must carry exactly this pin: the commit they were built from
// pins the same deployed identity as this checkout, and each digest was
// published by the main image workflow for that commit (<commit>-<run>-<attempt>).
const lockAtCommit = spawnSync('git', ['show', `${values.commit}:protocol/protocol.lock.json`], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
if (lockAtCommit.status !== 0) throw Error(`Cannot read protocol/protocol.lock.json at ${values.commit}; fetch it first`);
const pinned = JSON.parse(lockAtCommit.stdout);
const pinnedDusk = pinned.programs?.find(p => p.name === 'dusk');
if (pinned.status !== 'deployed' || pinned.revision !== identity.revision || pinnedDusk?.programId !== identity.programId
  || pinnedDusk?.idl?.canonicalSha256 !== identity.idlHash)
  throw Error(`The images' commit ${values.commit} does not pin this deployed protocol`);
const registry = awsIn('ap-southeast-1', 'cloudformation', 'describe-stacks', '--stack-name', 'DuskRegistry').Stacks[0];
const repositoryOf = kind => /\/([a-z0-9._/-]+)$/.exec(registry.Outputs.find(o => o.OutputKey === `${kind}Repository`)?.OutputValue ?? '')?.[1];
for (const [kind, digest] of [['api', values['api-digest']], ['grpc', values['grpc-digest']], ['indexer', values['indexer-digest']]]) {
  if (!digest) continue;
  const repository = repositoryOf(kind);
  if (!repository) throw Error(`DuskRegistry has no ${kind}Repository output`);
  const detail = awsIn('ap-southeast-1', 'ecr', 'describe-images', '--repository-name', repository, '--image-ids', `imageDigest=${digest}`).imageDetails?.[0];
  if (!detail?.imageTags?.some(tag => tag.startsWith(`${values.commit}-`)))
    throw Error(`${kind} image ${digest} was not published for ${values.commit}`);
}
const plan = prepareProtocolCutover(source, stack.Parameters, identity, {
  api: values['api-digest'], grpc: values['grpc-digest'], indexer: values['indexer-digest'], commit: values.commit,
});
const file = save('cutover-template.json', plan.template);
const parameterFile = save('cutover-parameters.json', plan.parameters);
const result = { stack: stack.StackName, region, protocol: identity, commit: values.commit, from: plan.from, to: plan.to, tasks: plan.tasks,
  services: plan.services, keepersUnchanged: plan.keepers, pinnedHostImages: plan.pinnedHostImages,
  pinnedParameterReaders: plan.pinnedParameterReaders, executed: false };
if (values['create-change-set']) {
  const digest = createHash('sha256').update(JSON.stringify(plan.template)).digest('hex');
  const toolkit = aws('cloudformation', 'describe-stacks', '--stack-name', 'CDKToolkit').Stacks[0];
  const outputs = Object.fromEntries(toolkit.Outputs.map(o => [o.OutputKey, o.OutputValue]));
  const key = `protocol-cutover/${digest}.json`;
  aws('s3api', 'put-object', '--bucket', outputs.BucketName, '--key', key, '--body', file, '--server-side-encryption', 'AES256',
    '--content-type', 'application/json');
  const name = values['change-set-name'] ?? `protocol-cutover-${identity.revision}`;
  const change = aws('cloudformation', 'create-change-set', '--stack-name', stack.StackName, '--change-set-name', name,
    '--change-set-type', 'UPDATE', '--template-url', `https://${outputs.BucketDomainName}/${key}`,
    '--parameters', `file://${parameterFile}`, '--capabilities', 'CAPABILITY_IAM',
    '--description', `OPERATOR ONLY: move services to ${identity.revision} (${identity.programId}). Keepers and hosts unchanged. Prepared, not executed.`);
  result.changeSetArn = change.Id;
  result.templateSha256 = digest;
  result.reviewed = false;
  save('cutover-plan.json', result);
  aws('cloudformation', 'wait', 'change-set-create-complete', '--change-set-name', change.Id);
  const review = aws('cloudformation', 'describe-change-set', '--change-set-name', change.Id, '--include-property-values');
  save('reviewed-change-set.json', review);
  try {
    result.changed = validateCutoverChangeSet(plan.resources, review);
  } catch (error) {
    // Never leave a refused change set available for execution.
    aws('cloudformation', 'delete-change-set', '--change-set-name', change.Id);
    result.deleted = true;
    save('cutover-plan.json', result);
    throw error;
  }
  result.reviewed = true;
}
save('cutover-plan.json', result);
console.log(JSON.stringify(result, null, 2));
// Deliberately no ExecuteChangeSet, UpdateService, RunTask or transaction API.
