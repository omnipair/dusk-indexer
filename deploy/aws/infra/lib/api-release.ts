import { isDeepStrictEqual } from 'node:util';

// API-only image releases for the live DuskServicesSingaporeV2 stack. The plan
// starts from the deployed template, changes only the apiImageDigest parameter
// and proves that AWS's change set rolls only the tasks built from that image.

type Template = { Parameters?: Record<string, any>; Resources: Record<string, any>; [key: string]: any };
export type StackParameter = { ParameterKey: string; ParameterValue?: string; ResolvedValue?: string };
export type ImageDetail = { imageDigest: string; imageTags?: string[]; imagePushedAt?: string | number };
export type ApiImage = { digest: string; commit: string; tags: string[]; pushedAt: string | null; candidates: number };
export type ApiReleasePlan = ReturnType<typeof prepareApiRelease>;

export const API_DIGEST_PARAMETER = 'apiImageDigest';
/** A release has one fixed destination. Never fall back to the original fleet. */
export const V2_API_RELEASE = {
  stack: 'DuskServicesSingaporeV2',
  statusUrl: 'https://api.v2.dusk.omnipair.fi/api/dusk/v1/status',
  templatePrefix: 'api-release-v2',
  alarms: { unhealthyTargets: 'DuskV2ApiReleaseUnhealthyTargets', serverErrors: 'DuskV2ApiRelease5xx' },
} as const;
export const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
export const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
// publish-aws-images.yml tags each push <commit>-<run id>-<run attempt>.
const PUBLISHED_TAG = /^([0-9a-f]{40})-\d+-\d+$/;

const variable = (container: any, name: string) => container?.Environment?.filter((e: any) => e.Name === name);
const value = (container: any, name: string): string | undefined => variable(container, name)?.[0]?.Value;
const apiContainer = (template: Template, id: string) =>
  template.Resources[id]?.Properties?.ContainerDefinitions?.find((c: any) => c.Name === 'dusk-api');

/** True when a template fragment can read the parameter. */
function reads(fragment: unknown, parameter: string): boolean {
  if (Array.isArray(fragment)) return fragment.some(item => reads(item, parameter));
  if (!fragment || typeof fragment !== 'object') return false;
  return Object.entries(fragment).some(([key, item]) =>
    (key === 'Ref' && item === parameter)
    || (key === 'Fn::Sub' && JSON.stringify(item).includes('${' + parameter + '}'))
    || reads(item, parameter));
}

const pushedAt = (detail: ImageDetail) =>
  typeof detail.imagePushedAt === 'number' ? detail.imagePushedAt * 1000 : Date.parse(detail.imagePushedAt ?? '') || 0;

function commitOf(detail: ImageDetail): string | undefined {
  const commits = new Set((detail.imageTags ?? []).map(tag => PUBLISHED_TAG.exec(tag)?.[1]).filter(Boolean));
  if (commits.size > 1) throw new Error(`Image ${detail.imageDigest} carries tags for several commits`);
  return [...commits][0];
}

/** The commit the main image workflow built an image from, or null when its tags don't say. */
export function publishedCommit(details: ImageDetail[], digest: string): string | null {
  const detail = details.find(d => d.imageDigest === digest);
  try { return (detail && commitOf(detail)) ?? null; } catch { return null; }
}

/** Pick the API image to release from ECR DescribeImages results. */
export function selectApiImage(details: ImageDetail[], request: { digest?: string; commit?: string }): ApiImage {
  if (!!request.digest === !!request.commit) throw new Error('Choose the API image by exactly one of digest or commit');
  let candidates: ImageDetail[];
  if (request.digest) {
    if (!DIGEST_PATTERN.test(request.digest)) throw new Error('The API image digest must be sha256:<64 hex>');
    candidates = details.filter(d => d.imageDigest === request.digest);
    if (!candidates.length) throw new Error(`API image ${request.digest} is not in the registry's API repository`);
  } else {
    if (!COMMIT_PATTERN.test(request.commit!)) throw new Error('The commit must be a full 40-character SHA');
    candidates = details.filter(d => commitOf(d) === request.commit);
    if (!candidates.length) throw new Error(`No API image is published for ${request.commit} yet; wait for "Publish reviewed AWS images"`);
  }
  // A re-run publishes a second (non-reproducible) digest for the same commit; take the newest.
  const chosen = [...candidates].sort((a, b) => pushedAt(b) - pushedAt(a))[0];
  const commit = commitOf(chosen);
  if (!commit || !DIGEST_PATTERN.test(chosen.imageDigest))
    throw new Error(`API image ${chosen.imageDigest} was not published by the main image workflow`);
  return {
    digest: chosen.imageDigest, commit, tags: chosen.imageTags ?? [],
    pushedAt: pushedAt(chosen) ? new Date(pushedAt(chosen)).toISOString() : null, candidates: candidates.length,
  };
}

/**
 * Refuse a release template that differs from the live one anywhere except the
 * dusk-api task definition. Within it, partner origins, the build revision and
 * the image reference stay exactly as live. Returns the changed resource IDs.
 */
export function assertApiOnlyTemplate(live: Template, release: Template, apiTask: string): string[] {
  for (const key of new Set([...Object.keys(live), ...Object.keys(release)]))
    if (key !== 'Resources' && !isDeepStrictEqual(live[key], release[key]))
      throw new Error(`The release template changes ${key}; only the dusk-api task definition may differ`);
  const changed = [...new Set([...Object.keys(live.Resources), ...Object.keys(release.Resources)])]
    .filter(id => !isDeepStrictEqual(live.Resources[id], release.Resources[id]));
  const outside = changed.filter(id => id !== apiTask);
  if (outside.length) throw new Error(`The release template changes ${outside.join(', ')}; only the dusk-api task definition may differ`);
  const before = apiContainer(live, apiTask);
  const after = apiContainer(release, apiTask);
  if (!before || !after) throw new Error('The dusk-api container must stay in its task definition');
  if (!isDeepStrictEqual(variable(before, 'DUSK_PARTNER_ORIGINS'), variable(after, 'DUSK_PARTNER_ORIGINS')))
    throw new Error('DUSK_PARTNER_ORIGINS must stay exactly as live');
  if (!isDeepStrictEqual(variable(before, 'DUSK_BUILD_REVISION'), variable(after, 'DUSK_BUILD_REVISION')))
    throw new Error('DUSK_BUILD_REVISION must stay exactly as live; it is the Oregon deployment identity');
  if (!isDeepStrictEqual(before.Image, after.Image))
    throw new Error('The dusk-api image must stay a reference to the apiImageDigest parameter');
  return changed;
}

/** Plan an API image release from the deployed template and stack parameters. */
export function prepareApiRelease(source: Template, parameters: StackParameter[], apiDigest: string) {
  if (!DIGEST_PATTERN.test(apiDigest)) throw new Error('The API image digest must be sha256:<64 hex>');
  const current = parameters.find(p => p.ParameterKey === API_DIGEST_PARAMETER)?.ParameterValue;
  if (!current || !source.Parameters?.[API_DIGEST_PARAMETER]) throw new Error('The live stack has no apiImageDigest parameter');
  if (current === apiDigest) throw new Error('The live stack already runs this API image');
  const resources = Object.entries(source.Resources);
  const taskDefinitions = resources.filter(([, r]) => r.Type === 'AWS::ECS::TaskDefinition');
  const containers = (r: any): any[] => r.Properties?.ContainerDefinitions ?? [];
  const keeperTasks = taskDefinitions.filter(([, r]) => containers(r).some(c => value(c, 'KEEPER_PROFILE') !== undefined)).map(([id]) => id);
  const tasks = taskDefinitions.filter(([, r]) => containers(r).some(c => reads(c.Image, API_DIGEST_PARAMETER))).map(([id]) => id);
  const apiTasks = taskDefinitions.filter(([, r]) => containers(r).some(c => c.Name === 'dusk-api')).map(([id]) => id);
  if (apiTasks.length !== 1) throw new Error(`Expected one dusk-api task definition, found ${apiTasks.length}`);
  const [apiTask] = apiTasks;
  if (!tasks.includes(apiTask)) throw new Error('The dusk-api task does not take its image from apiImageDigest');
  const keepers = tasks.filter(id => keeperTasks.includes(id));
  if (keepers.length) throw new Error(`Keeper tasks use the API image: ${keepers.join(', ')}`);
  // Nothing but those task images may read the digest, so the parameter can only roll them.
  const readers = resources.filter(([id, r]) => !tasks.includes(id) && reads(r, API_DIGEST_PARAMETER)).map(([id]) => id);
  if (readers.length) throw new Error(`apiImageDigest is also read by ${readers.join(', ')}`);
  const services: Record<string, string> = {};
  const keeperServices: string[] = [];
  for (const [id, r] of resources) {
    if (r.Type !== 'AWS::ECS::Service') continue;
    const task = r.Properties?.TaskDefinition?.Ref;
    if (tasks.includes(task)) services[id] = task;
    if (keeperTasks.includes(task)) keeperServices.push(id);
  }
  for (const task of tasks)
    if (Object.values(services).filter(t => t === task).length !== 1) throw new Error(`Expected exactly one service for ${task}`);
  // The containers that run the API image, so a rollout can be checked digest by digest.
  const imageContainers = Object.fromEntries(tasks.map(id => [id,
    containers(source.Resources[id]).filter(c => reads(c.Image, API_DIGEST_PARAMETER)).map(c => c.Name as string)]));
  const template = structuredClone(source);
  const templateChanges = assertApiOnlyTemplate(source, template, apiTask);
  return {
    template, templateChanges, apiTask, tasks, services, imageContainers,
    keepers: [...keeperTasks, ...keeperServices],
    partnerOrigins: value(apiContainer(source, apiTask), 'DUSK_PARTNER_ORIGINS') ?? null,
    apiImageDigest: { from: current, to: apiDigest },
    parameters: parameters.map(p => p.ParameterKey === API_DIGEST_PARAMETER
      ? { ParameterKey: p.ParameterKey, ParameterValue: apiDigest }
      : { ParameterKey: p.ParameterKey, UsePreviousValue: true }),
  };
}

export function summarizeChangeSet(changeSet: any) {
  return (changeSet.Changes ?? []).map((c: any) => c.ResourceChange ?? {}).map((c: any) => ({
    id: c.LogicalResourceId, type: c.ResourceType, action: c.Action, replacement: c.Replacement ?? null,
  }));
}

/**
 * True when every detail has the allowed cause. With --include-property-values, CloudFormation
 * also reports each change as a Dynamic DirectModification of the same path with the same values;
 * that copy is accepted only beside an allowed detail it repeats exactly.
 */
function onlyCausedBy(details: any[], allowed: (detail: any) => boolean) {
  const caused = details.filter(allowed);
  const repeats = (d: any) => d.Evaluation === 'Dynamic' && d.ChangeSource === 'DirectModification' && !!d.Target?.Path
    && caused.some(a => a.Target?.Path === d.Target.Path
      && a.Target?.BeforeValue === d.Target.BeforeValue && a.Target?.AfterValue === d.Target.AfterValue);
  return caused.length > 0 && details.every(d => allowed(d) || repeats(d));
}

/** Refuse a prepared change set unless it rolls exactly the API image tasks and their services. */
export function validateApiChangeSet(plan: ApiReleasePlan, changeSet: any, previous: StackParameter[]) {
  if (changeSet.Status !== 'CREATE_COMPLETE' || changeSet.ExecutionStatus !== 'AVAILABLE')
    throw new Error(`The change set is not available for review (${changeSet.Status}: ${changeSet.StatusReason ?? 'no reason given'})`);
  if (changeSet.NextToken) throw new Error('The change set has more than one page of changes');
  const problems: string[] = [];
  const changes = (changeSet.Changes ?? []).map((c: any) => c.ResourceChange ?? {});
  const ids: string[] = changes.map((c: any) => c.LogicalResourceId);
  const expected = [...plan.tasks, ...Object.keys(plan.services)];
  const keepers = ids.filter(id => plan.keepers.includes(id));
  if (keepers.length) problems.push(`it would restart keeper resources: ${keepers.join(', ')}`);
  const outside = changes.filter((c: any) => !expected.includes(c.LogicalResourceId) && !plan.keepers.includes(c.LogicalResourceId));
  if (outside.length) {
    problems.push(`it changes resources outside the API image tasks: ${outside.map((c: any) => `${c.LogicalResourceId} (${c.ResourceType})`).join(', ')}`);
    if (outside.some((c: any) => /LaunchTemplate|AutoScalingGroup/.test(c.ResourceType ?? '')))
      problems.push('a host change usually means a retained SSM AMI parameter resolved to a newer image; pin it as keeper activation did');
  }
  const missing = expected.filter(id => !ids.includes(id));
  if (missing.length) problems.push(`it leaves API image resources unchanged: ${missing.join(', ')}`);
  if (new Set(ids).size !== ids.length) problems.push('it lists a resource more than once');
  for (const c of changes) {
    const id = c.LogicalResourceId;
    if (!expected.includes(id)) continue;
    if (c.Action !== 'Modify') problems.push(`${id}: ${c.Action} instead of Modify`);
    const details: any[] = c.Details ?? [];
    if (plan.tasks.includes(id)) {
      if (c.ResourceType !== 'AWS::ECS::TaskDefinition') problems.push(`${id}: unexpected type ${c.ResourceType}`);
      if (!onlyCausedBy(details, d => d.ChangeSource === 'ParameterReference' && d.CausingEntity === API_DIGEST_PARAMETER))
        problems.push(`${id}: changes for a reason other than apiImageDigest`);
    } else {
      const task = plan.services[id];
      if (c.ResourceType !== 'AWS::ECS::Service') problems.push(`${id}: unexpected type ${c.ResourceType}`);
      if (c.Replacement !== 'False') problems.push(`${id}: the service would be replaced (${c.Replacement})`);
      if (!onlyCausedBy(details, d => ['ResourceReference', 'ResourceAttribute'].includes(d.ChangeSource)
        && (d.CausingEntity === task || String(d.CausingEntity).startsWith(`${task}.`))))
        problems.push(`${id}: changes for a reason other than its new task definition`);
    }
  }
  const next = new Map<string, any>((changeSet.Parameters ?? []).map((p: any) => [p.ParameterKey, p]));
  for (const p of previous) {
    const after = next.get(p.ParameterKey);
    if (!after) problems.push(`parameter ${p.ParameterKey} is missing`);
    else if (p.ParameterKey === API_DIGEST_PARAMETER) {
      if (after.ParameterValue !== plan.apiImageDigest.to) problems.push(`apiImageDigest is ${after.ParameterValue}, not ${plan.apiImageDigest.to}`);
    } else if (!after.UsePreviousValue && after.ParameterValue !== p.ParameterValue)
      problems.push(`parameter ${p.ParameterKey} changes`);
  }
  for (const key of next.keys()) if (!previous.some(p => p.ParameterKey === key)) problems.push(`parameter ${key} is new`);
  if (problems.length) throw new Error(`Do not execute this change set:\n- ${problems.join('\n- ')}`);
}

/** Markdown for a GitHub job summary or a review comment. */
export function renderApiReleaseMarkdown(summary: any): string {
  const short = (digest: string) => `\`${digest.slice(0, 19)}…\``;
  const lines = [
    `### V2 API release for \`${summary.image.commit}\``, '',
    `- **apiImageDigest:** ${short(summary.apiImageDigest.from)} → \`${summary.apiImageDigest.to}\``,
    `- **Rolls:** ${summary.rolling.tasks.length} task definitions and ${summary.rolling.services.length} services (the API and its workers)`,
    `- **Untouched:** ${summary.untouchedKeepers.length} keeper resources, \`indexerCommit\` and every other parameter (UsePreviousValue)`,
    `- **DUSK_PARTNER_ORIGINS:** ${summary.partnerOrigins ? `\`${summary.partnerOrigins}\` (as live)` : 'not set (as live)'}`,
    `- **Template:** live \`Original\` template, sha256 \`${summary.templateSha256}\``,
  ];
  const changeSet = summary.changeSet;
  if (!changeSet) lines.push('', 'Plan only. No change set was created.');
  else {
    lines.push(`- **Change set:** \`${changeSet.name}\` (${changeSet.status})`, '', '| Resource | Type | Action | Replacement |', '| --- | --- | --- | --- |');
    for (const c of changeSet.changes) lines.push(`| ${c.id} | ${c.type} | ${c.action} | ${c.replacement ?? ''} |`);
    lines.push('', !changeSet.reviewed
      ? `**Rejected${changeSet.deleted ? ' and deleted' : '; delete it unexecuted'}. Do not deploy.** ${changeSet.problem}`
      : changeSet.executed ? 'Checked: only the API image tasks and their services change. **Executed by the automatic release.**'
        : changeSet.deleted ? 'Checked, then **deleted unexecuted**: the automatic release refused to start.'
          : `Checked: only the API image tasks and their services change. **Not executed.** Review it in the [CloudFormation console](${changeSet.console}), then execute it there.`);
  }
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Automatic releases after a merge to main.
//
// A merge releases the API on its own only when every file that changed since
// the LIVE API image's commit is either copied into the API image or known not
// to affect it. Anything else (protocol pin, database schema, infrastructure,
// task settings, unknown paths) holds the release for a human, because the API
// would have to ship together with something this workflow does not deploy.

/** Exactly what Dockerfile.dusk-api copies (protocol/ is copied too, but holds: see below). */
export const API_IMAGE_FILES = [/^Dockerfile\.dusk-api$/, /^api\/(package\.json|package-lock\.json|tsconfig\.json)$/, /^api\/(src|public|vendor)\//];
/** Paths that cannot change the API image or what has to ship with it. */
const UNRELATED_FILES = [
  /^api\//, // the rest of api/ (scripts, notes) is not in the image
  /^(indexer|grpc|docs|scripts)\//, // other images and tooling, released by hand
  /^\.github\//,
  /^deploy\/aws\/infra\/(scripts|test)\//,
  /^deploy\/aws\/infra\/(package\.json|package-lock\.json)$/,
  /^Dockerfile\.(indexer|dusk-indexer|grpc)$/,
  /^(Cargo\.toml|Cargo\.lock|rust-toolchain\.toml|rustfmt\.toml|taplo\.toml)$/,
  /^(package\.json|bun\.lock|tsconfig\.json|tsconfig-base\.json|test-[a-z-]+\.js)$/,
  /^railway\.[a-z-]+\.toml$/,
  /(^|\/)[^/]+\.md$/, // .dockerignore keeps every Markdown file out of images
];

/**
 * Why an image built from a commit must not be released: its protocol lock
 * (`git show <commit>:protocol/protocol.lock.json`) is missing, unreadable or
 * not `deployed`. A candidate pin names programs that may not exist yet, and
 * the API refuses to serve one in production anyway. Null when releasable.
 */
export function protocolReleaseProblem(lockText: string | null, live?: Record<string, unknown>): string | null {
  if (lockText === null) return 'The protocol lock of this image commit cannot be read, so its programs cannot be checked. Release it by hand after checking out that commit.';
  let lock: { status?: unknown; revision?: unknown; cluster?: { name?: unknown }; programs?: { name?: unknown; programId?: unknown; idl?: { canonicalSha256?: unknown } }[] };
  try { lock = JSON.parse(lockText); }
  catch { return 'The protocol lock of this image commit is not valid JSON.'; }
  if (!lock || typeof lock !== 'object') return 'Missing protocol identity in the image lock.';
  if (lock.status !== 'deployed')
    return `The image pins protocol ${String(lock.revision)} with status ${String(lock.status)}: its programs are not verified on chain. Promote the pin (api/scripts/pin-dusk-release.mjs promote) and release that commit.`;
  // An API-only release keeps the live identity variables. An image pinning
  // another identity would refuse them: that move is a protocol cutover.
  const dusk = Array.isArray(lock.programs) ? lock.programs.find(program => program?.name === 'dusk') : undefined;
  const pinned = { DUSK_CLUSTER: lock.cluster?.name, DUSK_PROTOCOL_REVISION: lock.revision, DUSK_PROGRAM_ID: dusk?.programId, DUSK_IDL_HASH: dusk?.idl?.canonicalSha256 };
  if (pinned.DUSK_CLUSTER !== 'mainnet-beta' || Object.values(pinned).some(value => typeof value !== 'string' || !value))
    return 'The image lock does not contain a complete mainnet Dusk identity.';
  if (live && Object.entries(pinned).some(([name, value]) => live[name] !== value))
    return `The image and ${V2_API_RELEASE.stack} differ in cluster, protocol revision, program ID or IDL hash. A protocol cutover needs a coordinated release.`;
  return null;
}

/** An HTTP 200 from the frozen hostname or a different program cannot pass the V2 watch. */
export function statusProblem(body: any, live: Record<string, unknown>): string | null {
  const data = body?.data;
  if (body?.success !== true || !data || data.deploymentError !== null)
    return 'V2 API status did not report a healthy deployment';
  if (data.cluster !== live.DUSK_CLUSTER || data.protocolRevision !== live.DUSK_PROTOCOL_REVISION
    || data.programs?.dusk !== live.DUSK_PROGRAM_ID)
    return 'V2 API status disagrees with the service stack identity';
  return null;
}

export type ChangedFiles = { api: string[]; held: string[]; unrelated: string[] };
export function classifyChangedFiles(files: string[]): ChangedFiles {
  const result: ChangedFiles = { api: [], held: [], unrelated: [] };
  for (const file of files) {
    if (API_IMAGE_FILES.some(p => p.test(file))) result.api.push(file);
    else if (UNRELATED_FILES.some(p => p.test(file))) result.unrelated.push(file);
    else result.held.push(file);
  }
  return result;
}

/** How the target commit relates to the live API image's commit in git history. */
export type CommitRelation = 'same' | 'descendant' | 'ancestor' | 'diverged' | 'unknown';
export type AutoDeployDecision = {
  action: 'deploy' | 'skip' | 'hold'; reason: string;
  liveCommit: string | null; targetCommit: string; relation: CommitRelation | null;
  apiFiles: string[]; heldFiles: string[]; unrelatedFiles: number;
};

export function decideApiAutoDeploy(input: {
  liveCommit: string | null; targetCommit: string; relation: CommitRelation | null; files: string[];
  /** `protocolReleaseProblem` of the target commit's lock; null when releasable. */
  protocolProblem?: string | null;
}): AutoDeployDecision {
  const base = { liveCommit: input.liveCommit, targetCommit: input.targetCommit, relation: input.relation, apiFiles: [], heldFiles: [], unrelatedFiles: 0 };
  if (input.protocolProblem) return { ...base, action: 'hold', reason: input.protocolProblem };
  if (!input.liveCommit)
    return { ...base, action: 'hold', reason: 'The live API image has no published commit tag, so its source cannot be compared. Release this one by hand.' };
  if (input.relation === 'same') return { ...base, action: 'skip', reason: 'This commit is already the live API.' };
  if (input.relation === 'ancestor')
    return { ...base, action: 'skip', reason: 'This commit is older than the live API; a newer release already went out.' };
  if (input.relation !== 'descendant')
    return { ...base, action: 'hold', reason: `This commit does not descend from the live API commit ${input.liveCommit} (${input.relation ?? 'unknown'}). Release it by hand.` };
  const files = classifyChangedFiles(input.files);
  const decided = { ...base, apiFiles: files.api, heldFiles: files.held, unrelatedFiles: files.unrelated.length };
  if (!files.api.length) return { ...decided, action: 'skip', reason: 'No file in the API image changed since the live API.' };
  if (files.held.length)
    return { ...decided, action: 'hold', reason: 'Files that must ship with a human release changed since the live API. Release the API by hand once; automatic releases resume after that.' };
  return { ...decided, action: 'deploy', reason: 'Only API image files (and files that cannot affect it) changed since the live API.' };
}

const IDLE_STACK = ['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'];
/** Refuse to execute unless the stack is idle and no other change set is waiting for someone. */
export function assertReadyToExecute(stack: { StackStatus: string }, changeSets: any[], name: string) {
  if (!IDLE_STACK.includes(stack.StackStatus)) throw new Error(`${stack.StackStatus}: the service stack is busy`);
  const waiting = changeSets.filter(c => c.ChangeSetName !== name && c.Status !== 'FAILED'
    && !['OBSOLETE', 'EXECUTE_COMPLETE', 'EXECUTE_FAILED'].includes(c.ExecutionStatus));
  if (waiting.length)
    throw new Error(`Another change set is waiting for review: ${waiting.map(c => c.ChangeSetName).join(', ')}. Execute or delete it first.`);
}

/** Problems with the release gate alarms: missing, or already firing. */
export function alarmProblems(alarms: { AlarmName: string; StateValue: string }[]): string[] {
  const problems: string[] = [];
  for (const name of Object.values(V2_API_RELEASE.alarms)) {
    const alarm = alarms.find(a => a.AlarmName === name);
    if (!alarm) problems.push(`release gate ${name} is missing`);
    else if (alarm.StateValue !== 'OK') problems.push(`${name} is in ${alarm.StateValue}`);
  }
  return problems;
}

export type RolloutExpectation = { taskDefinition: string; containers: string[] };
/**
 * Problems with an ECS rollout: each service must have finished a single
 * deployment of the expected task definition, run its desired count, and every
 * running task must report the expected image digest for the image containers.
 */
export function rolloutProblems(input: {
  expected: Record<string, RolloutExpectation>; services: any[]; tasks: Record<string, any[]>; digest: string;
}): string[] {
  const problems: string[] = [];
  for (const [arn, want] of Object.entries(input.expected)) {
    const name = arn.split('/').pop();
    const service = input.services.find(s => s.serviceArn === arn);
    if (!service) { problems.push(`${name}: not found`); continue; }
    const deployments: any[] = service.deployments ?? [];
    if (deployments.length !== 1) problems.push(`${name}: ${deployments.length} deployments in progress`);
    const primary = deployments.find(d => d.status === 'PRIMARY');
    if (primary?.taskDefinition !== want.taskDefinition) problems.push(`${name}: runs ${primary?.taskDefinition ?? 'nothing'}, not ${want.taskDefinition}`);
    if (primary && primary.rolloutState !== 'COMPLETED') problems.push(`${name}: rollout ${primary.rolloutState}`);
    if (!service.desiredCount || service.runningCount !== service.desiredCount)
      problems.push(`${name}: ${service.runningCount}/${service.desiredCount} tasks running`);
    const tasks = (input.tasks[arn] ?? []).filter(t => t.lastStatus === 'RUNNING');
    if (tasks.length !== service.desiredCount) problems.push(`${name}: ${tasks.length} running tasks, expected ${service.desiredCount}`);
    for (const task of tasks) {
      if (task.taskDefinitionArn !== want.taskDefinition) problems.push(`${name}: task ${task.taskArn} runs ${task.taskDefinitionArn}`);
      for (const container of want.containers) {
        const digest = task.containers?.find((c: any) => c.name === container)?.imageDigest;
        const shown = (d?: string) => d ? d.replace(/^(sha256:[0-9a-f]{12})[0-9a-f]+$/, '$1…') : 'no image';
        if (digest !== input.digest) problems.push(`${name}: container ${container} runs ${shown(digest)}, not ${shown(input.digest)}`);
      }
    }
  }
  return problems;
}

/** Markdown for the automatic release part of a job summary. */
export function renderAutoDeployMarkdown(auto: any): string {
  const d = auto.decision;
  const lines = [`### Automatic API release: ${auto.outcome ?? d.action}`, '', d.reason, ''];
  if (d.liveCommit) lines.push(`- **Live API commit:** \`${d.liveCommit}\``);
  lines.push(`- **This commit:** \`${d.targetCommit}\``);
  if (d.apiFiles.length) lines.push(`- **API image files changed:** ${d.apiFiles.length}`);
  if (d.heldFiles.length) {
    const shown = d.heldFiles.slice(0, 20).map((f: string) => `\`${f}\``).join(', ');
    lines.push(`- **Needs a human release:** ${shown}${d.heldFiles.length > 20 ? ` and ${d.heldFiles.length - 20} more` : ''}`);
  }
  for (const step of auto.steps ?? []) lines.push(`- ${step}`);
  if (auto.problems?.length) lines.push('', '**Problems:**', ...auto.problems.map((p: string) => `- ${p}`));
  return lines.join('\n') + '\n';
}
