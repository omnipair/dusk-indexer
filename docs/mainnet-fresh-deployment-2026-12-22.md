# Fresh mainnet deployment: launch-day checklist (2026-12-22)

Dusk moves to new program IDs. The old upgrade key is lost, so the old
deployment is frozen. **The new backend runs beside the old one**: the original
fleet (stacks `DuskServicesSingapore`, `DuskIndexerOregon`, database
`dusk_mainnet`, keepers, `api.dusk.omnipair.fi`) keeps serving the old app on
beta, unchanged, until the owner shuts it down. Nothing below changes it.

| | Original fleet (unchanged) | Fresh fleet (new) |
| --- | --- | --- |
| Revision | `mainnet-2026-11-19` | `mainnet-2026-12-22` (layout 25) |
| Dusk / delegate | `DuskWhsw…` / `DeLegABh…` | `Duskgc8p91jVZV5h9BrUitdZmLjqSVFakoWoW4sKTjcr` / `DeLeg2Ls6rAdG8z3tgt8u8XKJh3La96zVFX2GFYaRsim` |
| Stacks | `DuskServicesSingapore`, `DuskIndexerOregon`, `DuskSecrets{Singapore,Oregon}` | `DuskServicesSingaporeV2`, `DuskIndexerOregonV2`, `DuskSecrets{Singapore,Oregon}V2` |
| Database (same Postgres host) | `dusk_mainnet` | `dusk_mainnet_v2` |
| Hosts | `api.dusk.omnipair.fi`, `grpc.dusk.omnipair.fi` | `freshFleet.apiHostname`, `freshFleet.grpcHostname` (proposed `api.v2.dusk.omnipair.fi`, `grpc.v2.dusk.omnipair.fi`) |
| Cloud Map | `dusk-mainnet.internal` | `dusk-v2.internal` |
| Keepers | 6 profiles, `live` | none (they move with dusk-keepers#35) |

Main's CDK synthesizes the original stacks with the frozen identity
(`protocol/archive/mainnet-2026-11-19`), so a deploy from main never repoints
them. Automatic API releases target the original stack and hold for any image
pinning the new identity.

## Gates (why merging before the program deploy is safe)

While `protocol/protocol.lock.json` says `"status": "candidate"`: the daemon
refuses to start (it also refuses if the pinned programs are missing on
chain), the API and workers refuse in production, `cdk synth -c services=true`
refuses the V2 services stacks (CI passes `-c allowCandidateProtocol=true`),
and API release change sets hold. Every image refuses a task identity that
differs from its own pin.

Owner-only steps are marked **[owner]**. Times are estimates.

## Pre-stage (now, before the program deploy)

| # | Step | Who | Waits on | Min |
| --- | --- | --- | --- | --- |
| P1 | Certificate requested (done 2026-12-23): `arn:aws:acm:ap-southeast-1:009853298730:certificate/dd382812-168e-4303-aa02-4d738812b979`. Add its two DNS-only validation CNAMEs in Cloudflare; it must be `ISSUED` before L5 | **[owner]** DNS | — | 2 + DNS |
| P2 | Add the example's `freshFleet` block (with that ARN) to the `release.config.json` you deploy from. **Do not copy the example over it**: the example has no `browserOrigins` or `partnerOrigins`, and a deploy of the original stacks from it would cut the live allowlists (17 REST origins, the partner origins). With only the example, deploy nothing but the V2 stacks and `DuskRegistry` from it | **[owner]** | — | 2 |
| P3 | Empty database `dusk_mainnet_v2` created (done 2026-12-23, SQL below) | done | — | — |
| P4 | Execute the two prepared V2 secrets change sets `dusk-v2-secrets` (below) | **[owner]** | — | 2 |
| P5 | `npm run seed:fresh-fleet -- --profile dusk-mainnet --execute` | **[owner]** | P4 | 1 |
| P5b | Cloudflare edge certificate for both V2 hostnames (Total TLS, or an Advanced Certificate): Universal SSL does not cover names two levels below the zone | **[owner]** | — | 5 |
| P6 | Merge #139 and #141; #140 is rebased on them | **[owner]** merges | reviews | 5 |
| P7 | Re-pin #140 to the final main commit's release bundle (candidate), push | indexer session | main release-build run | 10 |

Cloudflare records (zone `omnipair.fi`):

| Name | Type | Target | Proxy | When |
| --- | --- | --- | --- | --- |
| `_dfb0cb8f168a35f351f2c006a3e89ff6.api.v2.dusk` | CNAME | `_e2ef69d60f5207da278eb4635ede7dd8.wzccmgtwzk.acm-validations.aws` | DNS only | now, keep for renewals |
| `_f08ba4e5810bbf0240336e458ac6ea74.grpc.v2.dusk` | CNAME | `_6c3ce366949f7bc9ebefd39c50515e43.wzccmgtwzk.acm-validations.aws` | DNS only | now, keep for renewals |
| `api.v2.dusk` | CNAME | V2 `OriginHostname` output | Proxied | L7 |
| `grpc.v2.dusk` | CNAME | V2 `OriginHostname` output | Proxied | L7 |

The load balancer admits only Cloudflare addresses, so traffic records must be proxied.

```sh
# P3 (done; SSM on the database instance; no live effect)
sudo docker exec -i --user postgres dusk-db psql -U postgres -v ON_ERROR_STOP=1 <<'SQL'
CREATE DATABASE dusk_mainnet_v2;
\c dusk_mainnet_v2
CREATE EXTENSION IF NOT EXISTS timescaledb;
GRANT CONNECT, TEMPORARY, CREATE ON DATABASE dusk_mainnet_v2 TO dusk_app;
GRANT CREATE ON SCHEMA public TO dusk_app;
CREATE SCHEMA dusk_ingestion AUTHORIZATION dusk_app;
-- Both fleets share max_connections=100 (the original uses about 60): cap the
-- fresh fleet so the original always keeps headroom.
ALTER DATABASE dusk_mainnet_v2 CONNECTION LIMIT 30;
SQL
```

```sh
# P4: the change sets were prepared with
#   cdk deploy --no-execute --exclusively --change-set-name dusk-v2-secrets \
#     -c services=true -c allowCandidateProtocol=true DuskSecretsSingaporeV2 DuskSecretsOregonV2
# They only add Secrets Manager secrets (7 in Singapore, 1 in Oregon). Review, then:
aws cloudformation execute-change-set --profile dusk-mainnet --region ap-southeast-1 \
  --stack-name DuskSecretsSingaporeV2 --change-set-name dusk-v2-secrets
aws cloudformation execute-change-set --profile dusk-mainnet --region us-west-2 \
  --stack-name DuskSecretsOregonV2 --change-set-name dusk-v2-secrets
```

```sh
# P7 (programs still absent: candidate mode records a verified-empty slot)
SHA=<final main sha>; RUN=<its release-build run id>
git -C ~/repos/omnipair-dusk fetch origin && git -C ~/repos/omnipair-dusk worktree add --detach /tmp/dusk-$SHA $SHA
gh run download $RUN --repo omnipair/dusk --name dusk-mainnet-release-$SHA --dir /tmp/bundle-$SHA
(cd /tmp/dusk-$SHA/packages/dusk-sdk && npm install --ignore-scripts && npm install --no-save --ignore-scripts @types/node@20 @coral-xyz/anchor@0.31.1 \
  && node scripts/clean-dist.js && (npx tsc || true) && npm pack --ignore-scripts)
SDK_TGZ=/tmp/dusk-$SHA/packages/dusk-sdk/omnipair-dusk-sdk-4.0.0.tgz   # or the npm tarball once 4.0.0 is published
DUSK_RPC_URL=<mainnet rpc> node api/scripts/pin-dusk-release.mjs candidate /tmp/dusk-$SHA /tmp/bundle-$SHA $SDK_TGZ mainnet-2026-12-22
cp $SDK_TGZ api/vendor/dusk-sdk-4.0.0-${SHA:0:8}.tgz   # point api/package.json at it, npm install, commit, push
```

`artifacts.mjs` in the dusk checkout needs `@solana/web3.js`: link the SDK's
`node_modules` into the checkout root if a root `npm ci` is not possible.

## Launch (T0 = both programs and both IDL accounts finalized)

| # | Step | Who | Waits on | Min |
| --- | --- | --- | --- | --- |
| L1 | `DUSK_RPC_URL=<rpc> node api/scripts/pin-dusk-release.mjs promote /tmp/dusk-$SHA /tmp/bundle-$SHA $SDK_TGZ mainnet-2026-12-22`, commit, push | indexer session | T0 | 5 |
| L2 | Merge #140 (admin merge; local checks already passed) | **[owner]** | L1 | 1 |
| L3 | `Dusk native integration` on main, then `Publish reviewed AWS images` | automatic | L2 | 25 |
| L4 | Read the api, grpc and indexer digests from the publish run summary | indexer session | L3 | 1 |
| L5 | Diff, then create the V2 indexer stack, then the V2 services stack (below) | **[owner]** | L4, certificate `ISSUED` | 12 |
| L6 | Indexer applies migrations 018–066 to `dusk_mainnet_v2`, replays from the deploy slot | automatic | L5 | 3 |
| L7 | Point the two hostnames at the V2 load balancer (`OriginHostname` output) | **[owner]** DNS | L5 | 2 + TTL |
| L8 | Verify (below) | indexer session | L6, L7 | 5 |

About 50 minutes from T0, dominated by main CI and the image build (L3): the
images carry the promoted pin, so they can only be built after L1.

```sh
# L5. Always --exclusively with exactly these stacks: never let cdk select
# DuskDatabase (it re-resolves its host's latest-AMI parameter, which can
# replace the shared database host). The diff must show only DuskRegistry's two
# new export entries and the two new V2 stacks.
cd deploy/aws/infra
npx cdk diff --profile dusk-mainnet -c services=true DuskRegistry DuskIndexerOregonV2 DuskServicesSingaporeV2
# L5a: indexer first; check its deployment registration and heartbeat in its logs.
npx cdk deploy --profile dusk-mainnet --exclusively -c services=true DuskRegistry DuskIndexerOregonV2 \
  --parameters 'DuskIndexerOregonV2:indexerImageDigest=sha256:<indexer>' \
  --parameters 'DuskIndexerOregonV2:indexerCommit=<dusk-indexer main sha>'
# L5b: then the services.
npx cdk deploy --profile dusk-mainnet --exclusively -c services=true DuskServicesSingaporeV2 \
  --parameters 'DuskServicesSingaporeV2:apiImageDigest=sha256:<api>' \
  --parameters 'DuskServicesSingaporeV2:grpcImageDigest=sha256:<grpc>' \
  --parameters 'DuskServicesSingaporeV2:indexerCommit=<dusk-indexer main sha>'
```

Without `allowCandidateProtocol` this synthesis itself proves the pin is
`deployed`. Each image also checks its pin against the task identity before the
indexer migrates anything, so a digest given to the wrong stack never touches
that stack's database.

## Verify (L8)

- `GET https://<api host>/api/dusk/v1/status`: program `Duskgc8p…`, revision
  `mainnet-2026-12-22`, stream caught up, `futarchyAuthority.initialized` and
  its `guardians`.
- V2 indexer logs: no identity or candidate refusal; registered first slot =
  the promotion output's `replayFirstSlot`.
- `https://api.dusk.omnipair.fi/api/dusk/v1/status` still reports the old
  program (the original fleet is untouched).
- After the owner creates the first market in the UI: `/markets` shows it with
  `outflowBreaker`, `depth`, `state.*ParkedPayoutLiability`; a swap reaches
  `/history/quotes/<market>`.

## Roll back

The fresh fleet is additive. Remove its DNS records, then set the V2 services'
desired count to 0, or turn off termination protection and delete the V2
services stacks. Secrets, log groups and
the `dusk_mainnet_v2` database are retained. The original fleet is never touched.

## V2 keepers (after the API launch)

The owner chose fresh wallets: the original keepers keep their wallets and run
unchanged; the V2 keepers sign only with new KMS keys and journal in their own
database. They need the new keeper image (dusk-keepers#35 frozen, merged and
published).

| # | Step | Who | Waits on |
| --- | --- | --- | --- |
| K1 | `provision-mainnet-kms.mjs --fleet v2` (dusk-keepers): five new keys | **[owner]** | — |
| K2 | Add `freshFleet.kms` (five `{ keyArn, publicKey }`) and `freshFleet.hlpRecoveryMarket` (a market of the new deployment) to the deploy config; synthesis refuses any key or wallet of the original fleet | **[owner]** | K1, first market |
| K3 | Create `dusk_keeper_mainnet_v2` (owner `keeper_writer`, `CONNECTION LIMIT 10`) and apply the keeper journal migrations of the new keeper release to it | backend session (SSM) | the release's migration capture |
| K4 | Update the V2 secrets stack (adds six keeper secrets): `cdk deploy --no-execute --exclusively DuskSecretsSingaporeV2`, review, execute; then `npm run seed:fresh-fleet -- --profile dusk-mainnet --execute` (keeper secrets name `dusk_keeper_mainnet_v2`) | **[owner]** executes | K2, K3 |
| K5 | `cdk deploy --exclusively DuskServicesSingaporeV2` with the three image digests plus `keeperImageDigest`: six keepers start in shadow | **[owner]** | K4, image |
| K6 | `dusk-keeper --check-mainnet-deployment`, fund each signer (SOL above the 0.05 floor; lending and leverage settle from inventory, so they need the debt tokens), then switch one profile at a time: `--parameters DuskServicesSingaporeV2:KeeperModeLending=live` (`KeeperModeLeverage`, `KeeperModeHlpRecovery`, `KeeperModeAuctionArbitrage`, `KeeperModeLifecycle`, `KeeperModeSentinel`) | **[owner]** | K5 |

Every V2 services update is `--exclusively`, with the other parameters at
their previous values. It may roll the V2 app host to the latest ECS image; it
never touches the original fleet or the database host.

## Known gaps (follow-ups)

- V2 API releases use [dedicated release gates and roles](../deploy/aws/infra/README.md#one-time-setup-for-the-release-workflows).
  After setup, eligible API merges roll the API and its four shared-image workers.
  Pager wiring remains separate. Release the V2 indexer and gRPC manually as in L5.
- The nightly logical backup covers `dusk_mainnet` and the keeper database only;
  `dusk_mainnet_v2` is covered by the volume's AWS Backup snapshot.
- Vercel preview origins for V2 need their own webhook registration.
- Two API fleets share one Postgres (`max_connections=100`): #139 caps
  connections per task, and `dusk_mainnet_v2` is limited to 30 connections.
  The V2 tasks set `DUSK_DB_POOL_MAX` (API 6, each worker 3, gRPC 4; the
  indexer keeps 5), 27 in all, under that limit. Follow-up: a higher
  `max_connections` in a scheduled database restart.
- Both fleets use the same RPC, Jupiter and Birdeye keys, so they share those
  providers' rate limits (check the Helius plan's concurrent-stream limit).
- Keepers for the new program join the V2 fleet with their own release and
  wallets (see V2 keepers); the original keepers stay on the frozen program.
