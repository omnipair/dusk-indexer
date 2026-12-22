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

const environment = (container: any): Record<string, any> =>
  Object.fromEntries((container?.Environment ?? []).map((e: any) => [e.Name, e.Value]));
const isKeeper = (resource: any) => (resource.Properties?.ContainerDefinitions ?? [])
  .some((c: any) => environment(c).KEEPER_PROFILE !== undefined);

export interface CutoverImages { api?: string; grpc?: string; indexer?: string; commit?: string }

export function prepareProtocolCutover(source: Template, parameters: StackParameter[], identity: ProtocolIdentity, images: CutoverImages) {
  if (identity.status !== 'deployed')
    throw new Error(`Protocol pin ${identity.revision} is ${identity.status}: cut over only to programs verified on chain`);
  for (const [name, digest] of Object.entries(images))
    if (digest !== undefined && !(name === 'commit' ? COMMIT : DIGEST).test(digest)) throw new Error(`Invalid ${name}`);
  const template = structuredClone(source);
  const pinnedHostImages: { resource: string; imageId: string }[] = [];
  // UsePreviousValue keeps an SSM parameter key, not its resolved AMI: pin the
  // deployed image so a cutover cannot silently replace the hosts.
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
  let previous: Record<string, string> | null = null;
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
    if (previous && !isDeepStrictEqual(previous, before)) throw new Error('Live services run different protocol identities');
    previous = before;
    const next: Record<string, string> = { DUSK_PROTOCOL_REVISION: identity.revision, DUSK_PROGRAM_ID: identity.programId, DUSK_IDL_HASH: identity.idlHash };
    containers[0].Environment = containers[0].Environment.map((e: any) => e.Name in next ? { Name: e.Name, Value: next[e.Name] } : e);
    tasks.push(id);
  }
  if (!tasks.length) throw new Error('No service task definition to cut over');
  if (previous?.DUSK_PROGRAM_ID === identity.programId && previous?.DUSK_PROTOCOL_REVISION === identity.revision)
    throw new Error('The live services already run this protocol identity');
  const services = Object.entries(template.Resources)
    .filter(([, r]) => r.Type === 'AWS::ECS::Service' && tasks.includes(r.Properties?.TaskDefinition?.Ref))
    .map(([id]) => id);
  const names: Record<string, string | undefined> = {
    apiImageDigest: images.api, grpcImageDigest: images.grpc, indexerImageDigest: images.indexer, indexerCommit: images.commit,
  };
  const stackParameters = parameters.map(p => {
    const value = names[p.ParameterKey];
    return value === undefined ? { ParameterKey: p.ParameterKey, UsePreviousValue: true } : { ParameterKey: p.ParameterKey, ParameterValue: value };
  });
  for (const [name, value] of Object.entries(names))
    if (value !== undefined && !parameters.some(p => p.ParameterKey === name)) throw new Error(`This stack has no ${name} parameter`);
  // Keeper task definitions, hosts and everything else stay byte-for-byte as deployed.
  for (const id of Object.keys(source.Resources))
    if (!tasks.includes(id) && !pinnedHostImages.some(p => p.resource === id) && !isDeepStrictEqual(source.Resources[id], template.Resources[id]))
      throw new Error(`Cutover would change ${id}`);
  return { template, parameters: stackParameters, resources: [...tasks, ...services], tasks, services, keepers, pinnedHostImages,
    from: previous!, to: { DUSK_PROTOCOL_REVISION: identity.revision, DUSK_PROGRAM_ID: identity.programId, DUSK_IDL_HASH: identity.idlHash } };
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
