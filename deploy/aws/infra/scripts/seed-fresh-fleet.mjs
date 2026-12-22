// Seeds the fresh fleet's runtime secrets (DuskSecretsSingaporeV2,
// DuskSecretsOregonV2) from the original fleet's, for every service the fresh
// fleet runs (keepers only once freshFleet.kms names their own wallets). Each
// value is copied unchanged except DATABASE_URL, which names the fresh
// database (the fresh keeper journal for a keeper) instead of the original. The original
// secrets are only read. No value is printed, logged or written to disk.
//
//   npm run seed:fresh-fleet -- --profile dusk-mainnet            # plan
//   npm run seed:fresh-fleet -- --profile dusk-mainnet --execute  # write
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { awsClient, stackOutputs } from './aws-cli.mjs';
import { FRESH_DATABASE, FRESH_KEEPER_DATABASE, freshRuntimeSecret } from '../lib/fresh-fleet.ts';

const { values } = parseArgs({ options: {
  profile: { type: 'string', default: 'dusk-mainnet' },
  config: { type: 'string', default: 'release.config.json' },
  execute: { type: 'boolean', default: false },
} });

{
  try {
    const config = JSON.parse(readFileSync(values.config, 'utf8'));
    const parity = JSON.parse(readFileSync(new URL('../../railway-parity.json', import.meta.url), 'utf8'));
    const services = parity.services.filter(s => s.name !== 'timescaledb' && (config.freshFleet?.kms || !s.sourcePublicSettings.KEEPER_PROFILE));
    if (!values.execute) {
      console.log(`Plan: copy ${services.length} runtime secrets (${services.map(s => s.name).join(', ')}) from the original fleet to the fresh fleet, with DATABASE_URL naming ${FRESH_DATABASE} (keepers: ${FRESH_KEEPER_DATABASE}). Use --execute to write.`);
      process.exit(0);
    }
    const aws = awsClient(values.profile);
    const identity = await aws(config.primaryRegion, 'sts', 'get-caller-identity');
    if (identity.Account !== config.account) throw new Error('AWS account differs from the reviewed release configuration');
    const stacks = {
      [config.primaryRegion]: [await stackOutputs(aws, config.primaryRegion, 'DuskSecretsSingapore'), await stackOutputs(aws, config.primaryRegion, 'DuskSecretsSingaporeV2')],
      [config.indexerRegion]: [await stackOutputs(aws, config.indexerRegion, 'DuskSecretsOregon'), await stackOutputs(aws, config.indexerRegion, 'DuskSecretsOregonV2')],
    };
    for (const service of services) {
      const region = service.name === 'dusk-indexer' ? config.indexerRegion : config.primaryRegion;
      const output = service.name.replaceAll('-', '') + 'SecretArn';
      const [original, fresh] = stacks[region].map(outputs => outputs[output]);
      if (!original || !fresh || original === fresh) throw new Error('Runtime secret output is missing');
      const value = await aws(region, 'secretsmanager', 'get-secret-value', { SecretId: original });
      await aws(region, 'secretsmanager', 'put-secret-value', { SecretId: fresh, SecretString: freshRuntimeSecret(value.SecretString, Boolean(service.sourcePublicSettings.KEEPER_PROFILE)) });
      console.log(`Configured ${service.name} for the fresh fleet; values omitted`);
    }
  } catch {
    console.error('Fresh fleet configuration failed. Verify the AWS login, both secrets stacks and the original secrets. No secret values logged.');
    process.exitCode = 1;
  }
}
