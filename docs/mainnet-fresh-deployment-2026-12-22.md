# Fresh mainnet deployment — cutover runbook (2026-12-22)

Dusk moves to new program IDs. The old upgrade authority is lost, so the old
deployment is frozen forever but stays live on chain.

| | Frozen deployment | New deployment |
| --- | --- | --- |
| Revision | `mainnet-2026-11-19` (layout 19) | `mainnet-2026-12-22` (layout 25) |
| Dusk | `DuskWhswJYrzABDn8GqQD191X9RobRi5jhgGntXEdnKj` | `Duskgc8p91jVZV5h9BrUitdZmLjqSVFakoWoW4sKTjcr` |
| Leverage delegate | `DeLegABhDLREbDpwwcsbkHvDS5MwqKPAw1CJKoooUXFQ` | `DeLeg2Ls6rAdG8z3tgt8u8XKJh3La96zVFX2GFYaRsim` |
| Upgrade / IDL authority | `EdYBBhu2…` (lost) | `CXuYCbo2g8W2X4bcwmq687u2euqGAzVAQXMdg9YS3Zw3`, later `4JpPs9Mi…` |
| SDK | `@omnipair/dusk-sdk@3.0.1` | `@omnipair/dusk-sdk@4.0.0` |
| Database | `dusk_mainnet` renamed to `dusk_mainnet_20261119`, kept | fresh `dusk_mainnet` |

## Why merging this before the program deploy is safe

The pin in `protocol/protocol.lock.json` says `"status": "candidate"` until the
promotion below rewrites it as `"deployed"` from on-chain reads. While it is a
candidate:

1. The daemon refuses to start (before any RPC or database work).
2. The API and its workers refuse to start or serve with `NODE_ENV=production`.
3. `cdk synth/deploy -c services=true` refuses the services stacks (CI passes
   `-c allowCandidateProtocol=true` to synthesize only).
4. `prepare-api-release` holds an automatic release and refuses a manual change
   set for an image whose commit pins a candidate. A protocol change also holds
   automatic releases by itself, and the indexer and gRPC never auto-deploy.
5. `prepare-protocol-cutover` refuses a candidate.

`DUSK_ALLOW_CANDIDATE_PROTOCOL=1` admits a candidate for a deliberate rehearsal
on a disposable database. Never set it in production, and never point a
rehearsal at the production database: a revision registers its deployment
boundary once, so a rehearsal would block the real one.

## What the deploy owner sends

- the final `main` commit SHA of omnipair/dusk (the deployed release);
- its `release-build` run id on the `main` push (artifact
  `dusk-mainnet-release-<sha>`), or the PR run if main's has not finished;
- the deploy slot window (when both programs and IDL accounts are finalized);
- whether `@omnipair/dusk-sdk@4.0.0` is published from that commit.

## 1. Re-pin to the final commit (before or right after the deploy)

Skip if the final commit's IDLs and binary equal the vendored candidate.
Paths below are examples; use absolute paths.

```sh
SHA=<final main sha>; RUN=<release-build run id>
git -C ~/repos/omnipair-dusk fetch origin && git -C ~/repos/omnipair-dusk worktree add --detach /tmp/dusk-$SHA $SHA
gh run download $RUN --repo omnipair/dusk --name dusk-mainnet-release-$SHA --dir /tmp/bundle-$SHA
(cd /tmp/dusk-$SHA/packages/dusk-sdk && npm install --ignore-scripts --no-save @types/node@20 @coral-xyz/anchor@0.31.1 \
  && node scripts/clean-dist.js && npx tsc; npm pack --ignore-scripts)   # SDK_TGZ=/tmp/dusk-$SHA/packages/dusk-sdk/omnipair-dusk-sdk-4.0.0.tgz
(cd /tmp/dusk-$SHA && npm ci --ignore-scripts)                          # artifacts.mjs needs @solana/web3.js
DUSK_RPC_URL=<mainnet rpc> node api/scripts/pin-dusk-release.mjs candidate /tmp/dusk-$SHA /tmp/bundle-$SHA $SDK_TGZ mainnet-2026-12-22
cp $SDK_TGZ api/vendor/dusk-sdk-4.0.0-${SHA:0:8}.tgz   # then point api/package.json at it and `npm install` in api/
```

Then run the checks in step 4.

## 2. Promote after the deploy (the one command that switches the pin)

When both programs **and** both IDL accounts are finalized:

If `@omnipair/dusk-sdk@4.0.0` is published, use the registry tarball itself as `SDK_TGZ`
(`npm pack @omnipair/dusk-sdk@4.0.0` downloads it): promote compares its npm integrity.

```sh
DUSK_RPC_URL=<mainnet rpc> node api/scripts/pin-dusk-release.mjs promote /tmp/dusk-$SHA /tmp/bundle-$SHA $SDK_TGZ mainnet-2026-12-22
```

It reads both programs, their ProgramData and IDL accounts at finalized
commitment, requires the release bundle's exact bytes and IDLs and the
deployer (or later Ledger) authority, refuses a program upgraded after its
first deployment (history would start too late), and writes `status: deployed`, the real
deploy slots, the on-chain payload as the quote runtime, the Rust constants and
the price references. If the SDK is not on npm yet it refuses unless
`DUSK_ALLOW_UNPUBLISHED_SDK=1`; then the vendored tarball stays. Once 4.0.0 is
published, switch `api/package.json` to `"@omnipair/dusk-sdk": "4.0.0"`, delete
the vendored tarball and the Dockerfile's `COPY api/vendor` lines.

Recapture the SBF-executing API fixtures for the deployed binary (they skip
while the binary does not match the pin):

```sh
(cd api && npm run build && node scripts/generate-mainnet-preview-fixtures.mjs <keeper SBF bank fixture from the dusk smoke harness>)
```

## 3. Merge (owner's go only)

Push the promotion commit to this PR. CI must be green on the final head, and
the final head must have passed a Nemesis audit. Merge. `Publish reviewed AWS
images` publishes the api, indexer and grpc images; the API does not release
itself (protocol changed). Record the three digests from that run's summary.

## 4. Pre-cutover checks (no production change)

```sh
cargo test --locked -p dusk-indexer-foundation -p dusk-indexer-daemon
(cd api && npm run test:unit)
(cd deploy/aws/infra && npm test && DUSK_AWS_CONFIG=release.config.example.json npm run synth -- --no-lookups --quiet -c services=true)
```

The last synth must pass **without** `allowCandidateProtocol`: it proves the pin
is `deployed`.

## 5. Cutover (production; owner's explicit go for each step)

Expected downtime: 15–30 minutes for the API and stream; the indexer replays
from the new deploy slot, which is a few minutes of chain.

1. **Prepare both change sets** (nothing executes):

   ```sh
   cd deploy/aws/infra
   npm run prepare:protocol-cutover -- --stack DuskIndexerOregon --indexer-digest sha256:<indexer> \
     --commit <dusk-indexer main sha> --output-dir /abs/cutover-oregon --create-change-set
   npm run prepare:protocol-cutover -- --stack DuskServicesSingapore --api-digest sha256:<api> --grpc-digest sha256:<grpc> \
     --commit <dusk-indexer main sha> --output-dir /abs/cutover-singapore --create-change-set
   ```

   Each refuses unless AWS's computed scope is only the non-keeper task
   definitions and their services. Keepers keep their image and the frozen
   identity: they move with dusk-keepers#35 (their reads of `indexerCommit`
   are pinned to the deployed value). The preparer requires every image the
   services run, checks each digest was published for `--commit`, and that
   commit's lock is this deployed pin; a change set AWS scopes wider is
   deleted. Review `cutover-plan.json` (`from`/`to`) and `reviewed-change-set.json`.
   The API and the daemon also refuse a task identity that differs from their
   own lock, and an API-only release of an image pinning another identity is
   refused: this cutover is the only way to move identities.

2. **Final backup of the frozen database** (SSM session on the database host):

   ```sh
   sudo /usr/local/sbin/dusk-database backup
   ```

3. **Stop the services that use `dusk_mainnet`** (API, gRPC, workers, indexer;
   not keepers):

   ```sh
   for s in <service names from cutover-plan.json services>; do aws ecs update-service --cluster <cluster> --service $s --desired-count 0; done
   ```

   The change sets restore `DesiredCount: 1` when executed.

4. **Fresh database** (SSM session on the database host):

   ```sh
   sudo docker exec -i --user postgres dusk-db psql -v ON_ERROR_STOP=1 <<'SQL'
   SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='dusk_mainnet' AND pid<>pg_backend_pid();
   ALTER DATABASE dusk_mainnet RENAME TO dusk_mainnet_20261119;
   CREATE DATABASE dusk_mainnet;
   \c dusk_mainnet
   CREATE EXTENSION IF NOT EXISTS timescaledb;
   GRANT CONNECT, TEMPORARY, CREATE ON DATABASE dusk_mainnet TO dusk_app;
   GRANT CREATE ON SCHEMA public TO dusk_app;
   CREATE SCHEMA dusk_ingestion AUTHORIZATION dusk_app;
   SQL
   ```

   `DATABASE_URL` in every runtime secret keeps naming `dusk_mainnet`, now the
   fresh one, and the nightly backup covers it. The frozen database stays on
   the same volume, untouched.

5. **Execute the Oregon change set, then the Singapore one**, in the console.
   The indexer applies migrations 018–066 to the empty database on start,
   registers the deployment boundary (first slot = max deploy slot + 1) and
   replays from it.

6. **Snapshot the frozen deployment once** (read-only; any host with the API
   image and the runtime secret):

   ```sh
   aws ecs run-task --cluster <Singapore cluster> --task-definition <dusk-api task definition> \
     --overrides '{"containerOverrides":[{"name":"dusk-api","command":["node","dist/scripts/duskFrozenDeploymentSnapshot.js"]}]}'
   ```

   It stores every account both frozen programs own at finalized commitment.
   Run it again (for example daily for the first weeks): the frozen programs
   stay live, and each run adds only accounts created since. Stored rows never
   change.

## 6. Verify

- `GET https://api.dusk.omnipair.fi/api/dusk/v1/status`: `deployment.programId`
  is `Duskgc8p…`, revision `mainnet-2026-12-22`, the stream is caught up,
  `futarchyAuthority.initialized` is true and `guardians` lists the configured keys.
- Indexer logs: no identity or candidate refusal; the registered first slot
  equals the promotion output's `replayFirstSlot`.
- `GET /api/dusk/v1/frozen-deployment`: the 3 frozen markets, each with
  `live.closed=false`. `GET /api/dusk/v1/frozen-deployment/owners/<owner>` for
  a known leverage or borrow owner lists their positions.
- After the owner creates the first market in the UI: `/markets` shows it with
  `outflowBreaker`, `depth` and `state.*ParkedPayoutLiability`; a swap appears
  in `/history/quotes/<market>` and `/history/events`.
- `GET /owners/<owner>/parked-payouts` returns `positions: []` for a wallet
  without parked payouts.

## 7. Roll back

Before any user relies on the new deployment's API (no data is lost either way:
the chain is the source):

1. `aws ecs update-service ... --desired-count 0` for the same services.
2. On the database host:

   ```sh
   sudo docker exec -i --user postgres dusk-db psql -v ON_ERROR_STOP=1 <<'SQL'
   SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='dusk_mainnet' AND pid<>pg_backend_pid();
   ALTER DATABASE dusk_mainnet RENAME TO dusk_mainnet_20261222_failed;
   ALTER DATABASE dusk_mainnet_20261119 RENAME TO dusk_mainnet;
   SQL
   ```

3. In each stack, create a change set back to the previous template and
   parameters (`template-before.json`, `stack-before.json` saved by step 5.1)
   and execute it, Singapore first, then Oregon. The old images serve the frozen
   deployment exactly as before.

Rolling forward again later reuses the `dusk_mainnet_20261222_failed` database
only if its registered boundary matches the promoted pin; otherwise drop it and
repeat step 5.4.
