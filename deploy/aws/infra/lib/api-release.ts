import { isDeepStrictEqual } from 'node:util';

// API-only image releases for the live DuskServicesSingapore stack. The plan
// starts from the deployed template, changes only the apiImageDigest parameter
// and proves that AWS's change set rolls only the tasks built from that image.

type Template = { Parameters?: Record<string, any>; Resources: Record<string, any>; [key: string]: any };
export type StackParameter = { ParameterKey: string; ParameterValue?: string; ResolvedValue?: string };
export type ImageDetail = { imageDigest: string; imageTags?: string[]; imagePushedAt?: string | number };
export type ApiImage = { digest: string; commit: string; tags: string[]; pushedAt: string | null; candidates: number };
export type ApiReleasePlan = ReturnType<typeof prepareApiRelease>;

export const API_DIGEST_PARAMETER = 'apiImageDigest';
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
  const template = structuredClone(source);
  const templateChanges = assertApiOnlyTemplate(source, template, apiTask);
  return {
    template, templateChanges, apiTask, tasks, services,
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
      if (!details.every(d => d.ChangeSource === 'ParameterReference' && d.CausingEntity === API_DIGEST_PARAMETER))
        problems.push(`${id}: changes for a reason other than apiImageDigest`);
    } else {
      const task = plan.services[id];
      if (c.ResourceType !== 'AWS::ECS::Service') problems.push(`${id}: unexpected type ${c.ResourceType}`);
      if (c.Replacement !== 'False') problems.push(`${id}: the service would be replaced (${c.Replacement})`);
      if (!details.every(d => ['ResourceReference', 'ResourceAttribute'].includes(d.ChangeSource)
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
    `### API release for \`${summary.image.commit}\``, '',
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
    lines.push('', changeSet.reviewed
      ? `Checked: only the API image tasks and their services change. **Not executed.** Review it in the [CloudFormation console](${changeSet.console}), then execute it there.`
      : `**Rejected${changeSet.deleted ? ' and deleted' : '; delete it unexecuted'}. Do not deploy.** ${changeSet.problem}`);
  }
  return lines.join('\n') + '\n';
}
