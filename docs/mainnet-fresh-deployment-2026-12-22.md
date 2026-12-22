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
| P1 | Request the certificate (below), add its DNS validation CNAMEs | **[owner]** | hostnames decided | 5 + DNS |
| P2 | Add `freshFleet` to the real `deploy/aws/infra/release.config.json` | **[owner]** | P1 ARN | 2 |
| P3 | Create the empty database `dusk_mainnet_v2` (below) | **[owner]** (SSM on the DB host) | — | 3 |
| P4 | Deploy only the two V2 secrets stacks (below) | **[owner]** | P2 | 4 |
| P5 | `npm run seed:fresh-fleet -- --profile dusk-mainnet --execute` | **[owner]** | P4 | 1 |
| P6 | Merge #139 and #141; #140 is rebased on them | **[owner]** merges | reviews | 5 |
| P7 | Re-pin #140 to the final main commit's release bundle (candidate), push | indexer session | main release-build run | 10 |

```sh
# P1
aws acm request-certificate --profile dusk-mainnet --region ap-southeast-1 --validation-method DNS \
  --domain-name api.v2.dusk.omnipair.fi --subject-alternative-names grpc.v2.dusk.omnipair.fi
```

```json
// P2, release.config.json (beside the existing fields)
"freshFleet": { "apiHostname": "api.v2.dusk.omnipair.fi", "grpcHostname": "grpc.v2.dusk.omnipair.fi",
  "certificateArn": "<P1 ARN>", "browserOrigins": ["https://v2.omnipair.fi"] }
```

```sh
# P3 (SSM session on the database instance; no live effect)
sudo docker exec -i --user postgres dusk-db psql -v ON_ERROR_STOP=1 <<'SQL'
CREATE DATABASE dusk_mainnet_v2;
\c dusk_mainnet_v2
CREATE EXTENSION IF NOT EXISTS timescaledb;
GRANT CONNECT, TEMPORARY, CREATE ON DATABASE dusk_mainnet_v2 TO dusk_app;
GRANT CREATE ON SCHEMA public TO dusk_app;
CREATE SCHEMA dusk_ingestion AUTHORIZATION dusk_app;
SQL
```

```sh
# P4 (creates only the two empty V2 secrets stacks; the candidate flag only
# lets the app synthesize, no service is deployed)
cd deploy/aws/infra
npx cdk deploy --profile dusk-mainnet --exclusively -c services=true -c allowCandidateProtocol=true \
  DuskSecretsSingaporeV2 DuskSecretsOregonV2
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
| L5 | Create the V2 services stacks (below), review, execute | **[owner]** | L4 | 12 |
| L6 | Indexer applies migrations 018–066 to `dusk_mainnet_v2`, replays from the deploy slot | automatic | L5 | 3 |
| L7 | Point the two hostnames at the V2 load balancer (`OriginHostname` output) | **[owner]** DNS | L5 | 2 + TTL |
| L8 | Verify (below) | indexer session | L6, L7 | 5 |

About 50 minutes from T0, dominated by main CI and the image build (L3): the
images carry the promoted pin, so they can only be built after L1.

```sh
# L5 (creates new stacks; DuskRegistry gains the SSM export entries for the new
# Oregon consumer, which is additive). Use --no-execute to review first.
cd deploy/aws/infra
npx cdk deploy --profile dusk-mainnet -c services=true DuskIndexerOregonV2 DuskServicesSingaporeV2 \
  --parameters 'DuskIndexerOregonV2:indexerImageDigest=sha256:<indexer>' \
  --parameters 'DuskIndexerOregonV2:indexerCommit=<dusk-indexer main sha>' \
  --parameters 'DuskServicesSingaporeV2:apiImageDigest=sha256:<api>' \
  --parameters 'DuskServicesSingaporeV2:grpcImageDigest=sha256:<grpc>' \
  --parameters 'DuskServicesSingaporeV2:indexerCommit=<dusk-indexer main sha>'
```

Without `allowCandidateProtocol` this synthesis itself proves the pin is `deployed`.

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
desired count to 0 or delete the V2 services stacks. Secrets, log groups and
the `dusk_mainnet_v2` database are retained. The original fleet is never touched.

## Known gaps (follow-ups)

- V2 has no CloudWatch alert wiring and no automatic API release yet; release
  V2 images with `cdk deploy` of the V2 stacks.
- The nightly logical backup covers `dusk_mainnet` and the keeper database only;
  `dusk_mainnet_v2` is covered by the volume's AWS Backup snapshot.
- Vercel preview origins for V2 need their own webhook registration.
- Two API fleets share one Postgres (`max_connections=100`); #139 caps
  connections per task.
- Keepers for the new program join the V2 fleet with their own release; the
  original keepers stay on the frozen program and must not share signing
  wallets with new ones while both run.
