import { isDeepStrictEqual } from 'node:util';
import type { ProtocolIdentity } from './config.js';

// A protocol cutover moves the live services to a new Dusk deployment: new
// program IDs, IDL and revision, and the images built for them. It patches the
// DEPLOYED template (never a fresh synthesis, which would also touch hosts and
// keepers) and changes only:
//   - the identity variables of every non-keeper task definition,
//   - the image digest parameters named, and indexerCommit.
// Keeper tasks stay exactly as deployed: their own release moves them.

type Template = { Parameters?: Record<string, any>; Resources: Record<string, any>; [key: string]: any };
type StackParameter = { ParameterKey: string; ParameterValue?: string; ResolvedValue?: string };

export const IDENTITY_VARIABLES = ['DUSK_PROTOCOL_REVISION', 'DUSK_PROGRAM_ID', 'DUSK_IDL_HASH'] as const;
const DIGEST = /^sha256:[0-9a-f]{64}$/, COMMIT = /^[0-9a-f]{40}$/;
const DIGEST_PARAMETERS = { apiImageDigest: 'api', grpcImageDigest: 'grpc', indexerImageDigest: 'indexer' } as const;

const environment = (container: any): Record<string, any> =>
  Object.fromEntries((container?.Environment ?? []).map((e: any) => [e.Name, e.Value]));
const isKeeper = (resource: any) => (resource.Properties?.ContainerDefinitions ?? [])
  .some((c: any) => environment(c).KEEPER_PROFILE !== undefined);

export interface CutoverImages { api?: string; grpc?: string; indexer?: string; commit?: string }

/** Every parameter a template fragment reads with Ref. */
export function refs(fragment: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(fragment)) fragment.forEach(item => refs(item, found));
  else if (fragment && typeof fragment === 'object')
    for (const [key, item] of Object.entries(fragment)) {
      if (key === 'Ref' && typeof item === 'string') found.add(item); else refs(item, found);
    }
  return found;
}

/** The fragment with each Ref to a parameter in `values` replaced by that literal value. */
function pinRefs(fragment: any, values: Record<string, string>): any {
  if (Array.isArray(fragment)) return fragment.map(item => pinRefs(item, values));
  if (!fragment || typeof fragment !== 'object') return fragment;
  const keys = Object.keys(fragment);
  if (keys.length === 1 && keys[0] === 'Ref' && typeof fragment.Ref === 'string' && fragment.Ref in values) return values[fragment.Ref];
  return Object.fromEntries(keys.map(key => [key, pinRefs(fragment[key], values)]));
}

export function prepareProtocolCutover(source: Template, parameters: StackParameter[], identity: ProtocolIdentity, images: CutoverImages) {
  if (identity.status !== 'deployed')
    throw new Error(`Protocol pin ${identity.revision} is ${identity.status}: cut over only to programs verified on chain`);
  for (const [name, value] of Object.entries(images))
    if (value !== undefined && !(name === 'commit' ? COMMIT : DIGEST).test(value)) throw new Error(`Invalid ${name}`);
  if (!images.commit) throw new Error('Name the commit the images were built from (indexerCommit)');
  const template = structuredClone(source);

  // UsePreviousValue keeps an SSM parameter key, not its resolved AMI: pin the
  // deployed image so a cutover cannot silently replace the hosts.
  const pinnedHostImages: { resource: string; imageId: string }[] = [];
  for (const [id, resource] of Object.entries(template.Resources)) {
    if (resource.Type !== 'AWS::EC2::LaunchTemplate') continue;
    const ref = resource.Properties.LaunchTemplateData.ImageId?.Ref;
    if (!ref || template.Parameters?.[ref]?.Type !== 'AWS::SSM::Parameter::Value<AWS::EC2::Image::Id>') continue;
    const imageId = parameters.find(p => p.ParameterKey === ref)?.ResolvedValue;
    if (!imageId || !/^ami-[0-9a-f]+$/.test(imageId)) throw new Error('The deployed host AMI must be resolved before a cutover');
    resource.Properties.LaunchTemplateData.ImageId = imageId;
    pinnedHostImages.push({ resource: id, imageId });
  }

  const tasks: string[] = [], keepers: string[] = [];
  let from: Record<string, string> | null = null;
  const to: Record<string, string> = { DUSK_PROTOCOL_REVISION: identity.revision, DUSK_PROGRAM_ID: identity.programId, DUSK_IDL_HASH: identity.idlHash };
  for (const [id, resource] of Object.entries(template.Resources)) {
    if (resource.Type !== 'AWS::ECS::TaskDefinition') continue;
    if (isKeeper(resource)) { keepers.push(id); continue; }
    const containers = resource.Properties.ContainerDefinitions ?? [];
    if (containers.length !== 1) throw new Error(`Unexpected container count in ${id}`);
    const env = environment(containers[0]);
    if (env.DUSK_CLUSTER !== identity.cluster) throw new Error(`${id} runs another cluster`);
    const before = Object.fromEntries(IDENTITY_VARIABLES.map(name => [name, env[name]]));
    if (IDENTITY_VARIABLES.some(name => typeof before[name] !== 'string')) throw new Error(`${id} has no complete protocol identity`);
    // Every service must leave the same identity: never cut over a split fleet.
    if (from && !isDeepStrictEqual(from, before)) throw new Error('Live services run different protocol identities');
    from = before;
    containers[0].Environment = containers[0].Environment.map((e: any) => e.Name in to ? { Name: e.Name, Value: to[e.Name] } : e);
    // Every image a cut-over task runs must be named: an old image under the
    // new identity refuses to start, and a new one under the old would too.
    for (const name of refs(containers[0].Image))
      if (name in DIGEST_PARAMETERS && !images[DIGEST_PARAMETERS[name as keyof typeof DIGEST_PARAMETERS]])
        throw new Error(`${id} runs ${name}: name its new image`);
    tasks.push(id);
  }
  if (!tasks.length || !from) throw new Error('No service task definition to cut over');
  if (from.DUSK_PROGRAM_ID === identity.programId && from.DUSK_PROTOCOL_REVISION === identity.revision)
    throw new Error('The live services already run this protocol identity');
  const services = Object.entries(template.Resources)
    .filter(([, r]) => r.Type === 'AWS::ECS::Service' && tasks.includes(r.Properties?.TaskDefinition?.Ref))
    .map(([id]) => id);

  const values: Record<string, string | undefined> = {
    apiImageDigest: images.api, grpcImageDigest: images.grpc, indexerImageDigest: images.indexer, indexerCommit: images.commit,
  };
  const deployed: Record<string, string> = {};
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) continue;
    const parameter = parameters.find(p => p.ParameterKey === name);
    if (!parameter) throw new Error(`This stack has no ${name} parameter`);
    if (parameter.ParameterValue === undefined) throw new Error(`The deployed value of ${name} is unknown`);
    deployed[name] = parameter.ParameterValue;
  }
  const stackParameters = parameters.map(p => p.ParameterKey in deployed
    ? { ParameterKey: p.ParameterKey, ParameterValue: values[p.ParameterKey] as string }
    : { ParameterKey: p.ParameterKey, UsePreviousValue: true });

  // A changed parameter must reach nothing else: keeper tasks read
  // indexerCommit (DUSK_BUILD_REVISION) too. Their reads are pinned to the
  // deployed value, as the host AMI is, so their resolved properties stay identical.
  const pinnedParameterReaders: string[] = [];
  for (const [id, resource] of Object.entries(template.Resources)) {
    if (tasks.includes(id) || ![...refs(resource)].some(name => name in deployed)) continue;
    template.Resources[id] = pinRefs(resource, deployed);
    pinnedParameterReaders.push(id);
  }
  // Everything else stays as deployed: byte for byte, or with only deployed
  // values pinned in place of their parameters.
  for (const id of Object.keys(source.Resources)) {
    if (tasks.includes(id) || pinnedHostImages.some(p => p.resource === id)) continue;
    if (!isDeepStrictEqual(pinRefs(source.Resources[id], deployed), template.Resources[id])) throw new Error(`Cutover would change ${id}`);
  }
  return { template, parameters: stackParameters, resources: [...tasks, ...services], tasks, services, keepers, pinnedHostImages,
    pinnedParameterReaders, from, to };
}

/**
 * Refuse a prepared change set whose AWS-computed scope is anything but the
 * cut-over task definitions and their services. A task definition is
 * immutable, so it shows as Modify with replacement; a service as Modify.
 */
export function validateCutoverChangeSet(expected: string[], changeSet: any) {
  if (changeSet.Status !== 'CREATE_COMPLETE' || changeSet.ExecutionStatus !== 'AVAILABLE')
    throw new Error('Cutover change set is not available for review');
  const changes = (changeSet.Changes ?? []).map((c: any) => c.ResourceChange);
  const unexpected = changes.filter((c: any) => !expected.includes(c.LogicalResourceId) || c.Action !== 'Modify'
    || !['AWS::ECS::Service', 'AWS::ECS::TaskDefinition'].includes(c.ResourceType));
  if (unexpected.length || new Set(changes.map((c: any) => c.LogicalResourceId)).size !== changes.length)
    throw new Error(`Unexpected AWS resource changes (${unexpected.map((c: any) => c.LogicalResourceId).join(', ')}); do not execute this change set`);
  return changes.map((c: any) => c.LogicalResourceId as string);
}
