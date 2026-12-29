# Dusk AWS release

**Approved design:** the owner authorized the shared ECS setup and a USD 400/month planning budget on November 15, 2026. All fourteen services, five signing keys and backups are retained. Provisioning and rollout remain subject to the release checks below. No deployment step creates a market.

The [shared ECS estimate](shared-cost-estimate.json) recomputes with `python3 scripts/estimate-shared.py`: USD 383.40/month at the stated usage, or USD 388.40 in the first month with certificate issuance. USD 400 is a planning amount, not a hard cap. Singapore uses a separate t3a.xlarge database and one shared t3a.medium ECS node; the Oregon daemon stays on Fargate.

This CDK project implements the reviewed [Railway parity snapshot](../railway-parity.json): one TimescaleDB, API, gRPC service, ingestion daemon, four projection workers and six native keeper profiles. Singapore hosts the database and twelve tasks; Oregon hosts the ingestion daemon. Vercel and v1 remain on their current infrastructure. Helius is reused.

The layout-19 core mainnet programs and SDK `3.0.1` are deployed. A successful synthesis or CI bootstrap test does not deploy a service update; use the reviewed release steps below. This project does not redeploy the programs or create a market.

The two alert stacks require `AlertEmail1` and `AlertEmail2` parameters at deployment. They are `NoEcho` and must stay out of source/config examples. Supply both owner-approved destinations to both stacks; their SNS subscriptions require recipient confirmation. Singapore also creates the USD400 monthly budget with actual and forecast email warnings. Bootstrap uses `bootstrap-execution-policy.json`, with no external account trust and an explicit denial of KMS signing/key administration for the CloudFormation role.

GitHub publishers pin the verified owner/repository IDs in the immutable OIDC subject and the `main` ref. Both repositories report `use_immutable_subject=true`; legacy name-only subjects cannot authenticate. See [GitHub's immutable subject format](https://docs.github.com/en/actions/reference/security/oidc#immutable-subject-claims). A rename or transfer requires reviewing the new exact subject before changing trust.

## Review and validate

```sh
cd deploy/aws/infra
npm ci
cp release.config.example.json release.config.json
npm run typecheck
npm test
shellcheck assets/database.sh assets/keeper-migrations/initialize.sh test/bootstrap-database.sh
npm run synth -- --no-lookups --quiet
npm run synth -- --no-lookups --quiet -c services=true --output cdk.out.services
```

After the owner creates and verifies a market, optional `hlpRecoveryMarket` supplies that public address only to the hLP recovery profile. It never enables live signing or replaces the frozen-lock gate.

The example contains public account, certificate, KMS ARNs and Solana wallet addresses only. Optional `browserOrigins` lists exact HTTPS origins for production and verified owned previews; REST, Socket.IO and gRPC use the same allowlist. Never allow all Vercel hostnames. Optional `partnerOrigins` maps third-party HTTPS origins to a live-socket budget (1-32 each, 32 for all partners together), e.g. `{ "https://partner.example": 16 }`; the API admits them like `browserOrigins` but caps their sockets so the webapp keeps 96 or more. `release.config.json` is ignored. Keep private material out of it. The account-specific availability-zone lookup is checked in; changing regions or account requires new measured sizing, network review and actual AZ lookup. Review `cdk diff` before every deployment. Never use production hotswap, Express mode or a wildcard service deployment with placeholder image digests.

### Mainnet frontend previews

REST, Socket.IO and gRPC-Web always include `https://v2.omnipair.fi`, even
when a release file predates V2. The remaining origins come from `browserOrigins`,
which defaults to `https://beta.omnipair.fi`.

Owned Dusk previews register automatically through signed Vercel
`deployment.created`, `deployment.succeeded` and `deployment.cleanup` events.
The API validates the raw-body HMAC, fixed project/team/repository identities,
preview target, deployment ID and exact origins. Creation alone grants nothing;
success activates the immutable hostname and its aliases. Duplicate deliveries
are idempotent, out-of-order deliveries retain aliases, and permanent cleanup is
a terminal revocation. Unrelated projects and arbitrary Vercel hostnames remain
denied. No Vercel account token is copied into AWS.

REST and Socket.IO use the same persisted registry. gRPC-Web refreshes the exact
registry over the existing private API address and fails closed on errors or
stale data. Explicit `browserOrigins` remain baseline exceptions, including the
production site. A preview must still use the SDK/program identity compatible
with mainnet; CORS admission does not bypass deployment validation.

For first activation:

1. Run the infrastructure tests and review/deploy `DuskSecretsSingapore`. Its
   new dedicated secret is readable only by the API task; other runtime secrets
   and signing keys are unchanged.
2. Run `node scripts/provision-preview-webhook.mjs` to review the plan, then add
   `--execute`. It scopes the callback to the fixed Dusk project and stores the
   callback secret directly in Secrets Manager, without files or command-line
   secrets. Reruns verify the saved webhook identity.
3. Deploy the passing exact-main images, applying migration
   `062_dusk_browser_preview_origins.sql` through the normal explicit migration
   manifest before the API upgrade. Review the service change set; retain all
   signer modes and protocol pins.
4. Capture existing ready previews with
   `node scripts/capture-ready-previews.mjs --output /private/tmp/dusk-previews.json`.
   In the API container run `node dist/scripts/seedDuskPreviewOrigins.js FILE`.
   The public metadata may be passed through stdin as `FILE=/dev/stdin`. This
   authenticated API bootstrap is recorded separately from webhook deliveries.
5. Verify a newly built owned preview through REST, Socket.IO and gRPC-Web;
   check rejection of a foreign origin, invalid signatures and foreign projects.
   Future preview deployments require no infrastructure deployment or manual
   origin edit. Keep the callback secret out of browser bundles and logs.

The existing `register-preview.mjs --origin URL [--write]` helper remains an
operator fallback for explicit exceptions. It verifies immutable ownership and
preserves existing configuration. Do not replace ownership checks with a
`*.vercel.app` or team-name suffix pattern.

CI synthesizes both phases without AWS credentials, checks IAM/network/parity invariants, and starts the exact pinned PostgreSQL 17.11 / TimescaleDB 2.29.2 image using synthetic AWS responses. It verifies certificate trust and hostname refusal, rejection of non-TLS access, non-superuser roles, idempotent keeper migrations, readable logical backups and certificate reload. CI uses 128 MB shared buffers because its runner is smaller; production keeps the measured 5722 MB setting.

## Provision in order

1. **Cost and quota:** review [the estimate](costs.md), account and `cdk diff`. Singapore uses 6 standard EC2 vCPUs steady and up to 8 while replacing the app host. AWS approved the increase from 5 to 16 in case `179467571500763`. Oregon Fargate uses 0.25 vCPU. The owner approved USD 400/month as the planning budget; monitor actual usage and burst credits.
2. **Foundation:** authenticate using `aws login --profile dusk-mainnet`. Bootstrap CDK in account `009853298730` in both `ap-southeast-1` and `us-west-2`, with no external account trust. Run `npm run diff -- --profile dusk-mainnet --all`, inspect the changes, then deploy foundation stacks using `npm run deploy -- --profile dusk-mainnet --all`. The default app contains no ECS services. Database TLS needs an exportable ACM certificate for `db.dusk.omnipair.fi`: add its DNS-only validation CNAME in Cloudflare while CloudFormation waits. API/gRPC use the already-issued non-exportable certificate. Leave validation records for renewals. Do not publish a database traffic record; its Route 53 private zone is associated with both VPCs.
3. **Database and images:** use SSM Session Manager, not SSH. Check `systemctl status dusk-database` and query the five keeper migration receipts, database versions, TLS and retained volume mount. Run a logical backup and restore both dumps into isolated disposable databases. Inspect the restored ledger and schema; list-only CI validation does not replace this restore drill. Merge the reviewed backend/keeper PRs, wait for exact-main CI, then run `node scripts/configure-publishers.mjs --execute`. This repository publishes automatically once main CI passes (see [API releases](#api-releases)); dispatch the keeper repository's AWS image publication workflow on main. Each publisher requires passing CI for that exact commit and has ECR-only OIDC rights. Record its source SHA, immutable image digests and scan results. It cannot deploy, retrieve runtime secrets or sign.
4. **Runtime and services:** run `node scripts/seed-runtime.mjs --helius-source-dir /absolute/path/to/existing/omnipair-indexer --execute`. The existing Railway-linked `mainnet-indexer` is read only; its Helius endpoint must attest mainnet genesis. Values pass directly to Secrets Manager through the AWS SDK in memory. Nothing is copied from the devnet database. Check every service's public settings and secret-field presence without printing values. Each signer receives only its own KMS key ARN and IAM role; sentinel receives no signer. Run `node scripts/seed-provider-prices.mjs --provider-source-dir /absolute/path/to/existing/omnipair-indexer --execute` before deploying the API and price worker. It copies the existing Jupiter key into only their runtime secrets, preserving all other fields; an existing optional Birdeye fallback is retained. This is independent of keeper route credentials. Keep all keeper modes **shadow**. Review a service-enabled diff, then deploy only the two service stacks with all four `sha256:` image digests and the exact indexer Git commit supplied as CloudFormation parameters. Never substitute tags or ordinary core build output.
5. **Cutover:** verify private peering, API identity and replay coverage from slot `469350144`, native gRPC and browser gRPC-Web, metadata/logos, empty-state behavior, wallet connection and create-market preparation. Add proxied Cloudflare traffic CNAMEs for the new API/gRPC names only after the origins pass; enable gRPC and Full (strict) TLS. Update the Vercel production environment to exact mainnet SDK/program/identity/backend settings and test its preview before promoting. Preserve current devnet and v1. The owner creates the first market through the UI; no deployment script does so.

Deploy `DuskIndexerOregon` first and verify its deployment registration and heartbeat before starting `DuskServicesSingapore`; API health depends on that registration. The commands below show the parameters for both stacks; execute them separately in that order. Replace every placeholder with the reviewed workflow output:

If GitHub has integrated the reviewed PR commit into `main` but failed to enqueue
its push workflow, run `gh workflow run dusk.yml --repo omnipair/dusk-indexer --ref main`.
When all six checks pass on that exact main commit, image publication starts on
its own. The publisher accepts successful push or manual native integration runs
on `main` for its exact source SHA; PR and other-branch checks do not satisfy the
gate. Never retry an interrupted merge until checking the actual main ref
and commit parents; a failed merge response can still have integrated the code.

```sh
npm run deploy -- --profile dusk-mainnet -c services=true \
  DuskServicesSingapore DuskIndexerOregon \
  --parameters 'DuskServicesSingapore:apiImageDigest=sha256:REPLACE_WITH_64_HEX' \
  --parameters 'DuskServicesSingapore:grpcImageDigest=sha256:REPLACE_WITH_64_HEX' \
  --parameters 'DuskServicesSingapore:keeperImageDigest=sha256:REPLACE_WITH_64_HEX' \
  --parameters 'DuskServicesSingapore:indexerCommit=REPLACE_WITH_40_HEX' \
  --parameters 'DuskIndexerOregon:indexerImageDigest=sha256:REPLACE_WITH_64_HEX' \
  --parameters 'DuskIndexerOregon:indexerCommit=REPLACE_WITH_40_HEX'
```

## API releases

Automatic and manual API releases target **`DuskServicesSingaporeV2`**.
The original fleet remains frozen. Use the live CloudFormation template for
each release. A full CDK service deployment can roll hosts and keepers.
An API release preserves `indexerCommit` and therefore `DUSK_BUILD_REVISION`,
which must agree with the Oregon indexer.

### Automatic releases after a merge

`main` is protected: every change needs a pull request with one approval from
someone other than its last pusher, and all six `dusk.yml` checks green on an
up-to-date branch. Admins are included, and force pushes and deletion are off.
So a merge is the only way code reaches `main`, and every merge was reviewed.

1. Merge to `main`. `dusk.yml` runs.
2. When it passes, **Publish reviewed AWS images** re-checks CI for that exact
   commit and pushes the API, indexer and gRPC images with its ECR-only role.
3. With `DUSK_AUTO_DEPLOY_API=true` and [V2 access configured](#one-time-setup-for-the-release-workflows),
   `plan-api-release` uses the V2 preparer role for a read-only decision.
   Without the V2 preparer variable, publishing still runs and reports a hold.
   The deployed lock must match the V2 cluster, revision, program ID and IDL hash.
   The planner compares the commit with the **live** V2 API image's commit.
   - **deploy** when files copied into the API image changed and every other
     changed file cannot affect it (`indexer/`, `grpc/`, docs, workflows, tests);
   - **hold** when anything that has to ship with a human release changed too:
     `protocol/` (the identity the API, indexer and keepers share), `database/`
     (schema the API reads), `deploy/aws/infra` code or settings, `.dockerignore`,
     or any path the rules do not know. The job summary lists the files;
   - **skip** when no API image file changed, or the commit is older than the live API.
4. On **deploy**, `release-api` runs in the `aws-production` environment (main
   only, one release at a time) with the deployer role. It:
   - builds the change set from the live template and checks it exactly as below;
   - refuses while the stack is busy, another change set waits for review, or a
     release gate alarm (`DuskV2ApiReleaseUnhealthyTargets`, `DuskV2ApiRelease5xx`)
     is missing or outside `OK`;
   - executes it, and cancels the update if a gate fires before it finishes;
   - verifies every running task has the expected task definition and digest.
     When the tasks already match but ECS is still finishing the deployment
     or removing an empty old deployment, it polls for up to three minutes.
     It requires one completed deployment per service before continuing. The
     same convergence check applies when restoring the previous digest.
   - watches both gates and `https://api.v2.dusk.omnipair.fi/api/dusk/v1/status` for
     10 minutes. The status response must be healthy and match the V2 cluster,
     revision and program ID. Three consecutive failed probes trigger rollback.
   - on any failure, rolls back to the previous digest through the same checks
     and fails the run.

Keepers, gRPC, the indexer and infrastructure never deploy automatically. After a
**hold**, release the API by hand once (below); automatic releases resume from
there, because the next comparison starts from that commit. Set
`DUSK_AUTO_DEPLOY_API` to anything but `true` to stop automatic releases.

### Releasing by hand

1. Run **Prepare API release change set** on `main` (Actions, Run workflow). Leave
   the digest empty to release the API image of the current main commit, or paste
   a digest from a publish run summary. Without the workflow, an operator can run:

   ```sh
   npm run prepare:api-release -- --profile dusk-mainnet --commit FULL_40_HEX_SHA \
     --output-dir /absolute/path/api-release --create-change-set
   ```

   `--api-digest sha256:...` replaces `--commit`. Without `--create-change-set`
   the script only writes the plan.
2. Open the console link in the job summary (or `summary.json`). Expect five task
   definitions (`dusk-api` and the market-activity, portfolio-snapshots, prices and
   yield-claims workers, which share the API image) to be replaced, and their five
   services modified without replacement. Execute the change set in the console.
3. Watch the five services stabilize and check `https://api.v2.dusk.omnipair.fi/api/dusk/v1/status`.
   The circuit breaker rolls a failing service back.

What `scripts/prepare-api-release.mjs` guarantees, by hand or automatically:

- It starts from `get-template --template-stage Original` and uploads that exact
  template to the CDKToolkit bucket under `api-release-v2/<sha256>.json`. It refuses a
  template change outside the `dusk-api` task definition, and within it keeps
  `DUSK_PARTNER_ORIGINS`, `DUSK_BUILD_REVISION` and the image reference exactly
  as live. Partner origin changes are not API releases.
- Only `apiImageDigest` changes. Every other parameter, including `indexerCommit`,
  all `KeeperMode*` parameters and the keeper and gRPC digests, is `UsePreviousValue`.
- The digest must be in the registry's API repository with a tag written by the
  main publish workflow, so the summary names its source commit. `--commit`
  picks the newest such image for that commit.
- It refuses a template in which a keeper task or any other resource reads
  `apiImageDigest`.
- After AWS computes the change set, it checks every change: only the API image
  task definitions and their services, `Modify` only, no service replacement,
  each change caused by `apiImageDigest` or its new task definition, and no other
  parameter value changed. Otherwise it deletes the change set and fails. A host
  launch template in the rejected list means a retained SSM AMI parameter resolved
  to a newer image; pin it as keeper activation does before releasing.
- Without `--auto-deploy` it never executes a change set. It never updates a stack
  directly or starts a task.

`test/release-workflows.test.ts` fails CI if a workflow change loosens any of this:
unpinned actions, the deploy role or `aws-production` used outside `release-api`,
production overrides of the gates, or a release from anything but the tested commit.

### Rolling out the market query changes

1. Confirm the database migration ledger matches the release. Run the API unit and database suites, including yield boundary equality, cache invalidation and multi-revision empty catalog tests. Check both TimescaleDB versions. For the production sample compare the old and new selects in one read-only snapshot with a statement timeout. Require zero rows from both directions of `EXCEPT ALL` for yield and the same conflict decision for portfolios.
2. Record the live API digest and its commit. Release the reviewed image by hand through the API-only change set above. The automatic planner holds this release only while files that must ship with a human release (such as migration 065 after a live `b129b08`) separate it from the live commit; check its decision in the publish run summary, and if it would deploy, let it finish and verify it before anything else. Verify the API and all four worker digests and check the detailed `/api/dusk/v1/status` before proceeding.
3. The load balancer keeps probing `/api/dusk/v1/status`, which every image serves. Once every API task serves `GET /healthz` with 200 and no rollback to an older image remains possible, move the probe to `/healthz` in a later change. Continue monitoring `/api/dusk/v1/status` for freshness and dependency failures.
4. The API permits 20 PostgreSQL sessions per task and each of the four workers permits four, unless the task sets `DUSK_DB_POOL_MAX` (and `DUSK_DB_POOL_MIN`); gRPC permits ten, two of them its listeners (`DUSK_DB_POOL_MAX` too, at least four), and the indexer five. One fleet's maxima are 52 sessions, and 99 while the API, workers and gRPC overlap two generations: above the 97 ordinary slots, so a rollout under full load can exhaust them. Keepers use their own database and pools on top. Pools open sessions on demand, so this is a ceiling under load, not steady use. The API keeps three listener sessions, every worker one and gRPC two, so each pool's floor is above them. A second fleet on the same server must run smaller pools and a per-database `CONNECTION LIMIT`. During the first rollout the old image still has the higher limits. Check the `db_pool` and `slow_query` logs and watch 429 rates alongside the 5xx and unhealthy-target gates. A ninth concurrent quote or yield transaction returns 429 with a one-second retry hint.
5. This change does not touch `DuskDatabase`; never deploy that stack to ship API changes. Any update of it re-resolves the host's latest-AMI parameter and changes its user data, which stops or replaces the shared PostgreSQL host. Connection metrics, connection and CPU alarms and `pg_stat_statements` ship separately: a change set built from the live template with the host's image and user data pinned to the live values, and the host script installed with SSM in a maintenance window with a verified backup. The API release requires no database restart.

### One-time setup for the release workflows

`DuskReleaseAccessSingaporeV2` holds the two V2 release roles and two release
alarms. It has no service dependencies. Keep the original release access
stack and role variables unchanged. The workflow has no fallback to them.

- The preparer (`DUSK_AWS_API_RELEASE_ROLE_V2`) trusts `main`. It stages
  V2 templates and prepares `api-release-*` change sets. It cannot execute them.
- The deployer (`DUSK_AWS_API_DEPLOY_ROLE_V2`) trusts only the `aws-production`
  environment, whose deployment branch policy admits `main` alone. Can also execute
  and cancel `api-release-*` change sets on the service stack and read its ECS
  services, tasks and the gate alarms. Denied stack create/update/delete,
  `iam:PassRole`, ECS writes and `kms:Sign`; CloudFormation applies the checked
  change set with the stack's own service role.

1. In `deploy/aws/infra`, run `npm ci` and
   `npm run synth -- --no-lookups --quiet DuskReleaseAccessSingaporeV2`
   using the reviewed configuration. Keep `DUSK_AUTO_DEPLOY_API` off during setup.
2. Create the access stack's change set. Verify the V2 cluster, load balancer
   and API target group, then review and execute the change set. Expect two
   roles, two policies and two alarms in addition to CDK metadata.

   ```sh
   aws cloudformation create-change-set --profile dusk-mainnet --region ap-southeast-1 \
     --stack-name DuskReleaseAccessSingaporeV2 --change-set-name release-access --change-set-type CREATE \
     --template-body file://cdk.out/DuskReleaseAccessSingaporeV2.template.json --capabilities CAPABILITY_IAM \
     --parameters ParameterKey=ApiRepositoryName,ParameterValue=REPOSITORY \
       ParameterKey=ServicesClusterName,ParameterValue=CLUSTER \
       ParameterKey=ApiLoadBalancerFullName,ParameterValue=app/NAME/ID \
       ParameterKey=ApiTargetGroupFullName,ParameterValue=targetgroup/NAME/ID
   aws cloudformation update-termination-protection --profile dusk-mainnet --region ap-southeast-1 \
     --stack-name DuskReleaseAccessSingaporeV2 --enable-termination-protection
   ```

   `REPOSITORY` is the `DuskRegistry` `apiRepository` output after the registry
   host. `CLUSTER` is the `DuskServicesSingaporeV2` `ClusterName` output. In that
   stack's resources, `app/NAME/ID` is the `LoadBalancer...` ARN after
   `loadbalancer/`, and `targetgroup/NAME/ID` is the `LoadBalancerHttpsApiGroup...`
   ARN after its last colon. Run the second command after executing the change set.
3. Set the repository variables from the outputs of `DuskReleaseAccessSingaporeV2`.
   Set `DUSK_AWS_API_DEPLOY_ROLE_V2` to `ApiReleaseDeployerRoleArn`, then
   `DUSK_AWS_API_RELEASE_ROLE_V2` to `ApiReleasePreparerRoleArn`. Confirm both
   alarms report `OK` and `aws-production` allows only `main`.
4. Establish the initial baseline with a [reviewed V2 API release](#releasing-by-hand)
   of a published main commit containing this infrastructure change. The planner
   deliberately holds infrastructure changes since the live digest. Check the
   change set for unrelated changes, including an AMI refresh. If it contains
   any, resolve them separately before proceeding.
5. Set `DUSK_AUTO_DEPLOY_API=true`. The next eligible API merge runs without
   a manual execution step. Check the **release-api** job and its summary.
   Publishing alone does not confirm a deployment. Set the switch to `false`
   to pause future automatic releases without interrupting a rollout.

## Custody, operation and recovery

No deployer/program key enters AWS. Five non-exportable Ed25519 KMS keys remain in `us-east-1`, each restricted to its own task role, pure `ED25519_SHA_512` and `RAW` messages. Root/admin login credentials stay local. ECS execution roles read their own runtime secret and ECR images; task roles do not read the database administrator secret. The remote keeper TLS connector validates both the public chain and hostname even though its PostgreSQL URL enum is named `require`; Node/libpq/SQLx use `verify-full`.

Application database URLs explicitly set `sslrootcert=/etc/ssl/certs/ca-certificates.crt`. All runtime images install this bundle. In particular, the ingestion entrypoint's libpq 15 client otherwise looks for a per-user `root.crt` and refuses the verified connection before the daemon starts. Rotate the runtime secret and restart the corresponding tasks when changing connection settings.

The single database preserves source topology and has **no automatic standby/failover**. Network subnets cover two AZs, but the database volume and instance are in one AZ. AWS Backup retains daily EC2/EBS recovery points for 35 days; daily custom-format dumps go to a private, encrypted, versioned S3 bucket. Current dumps expire after 35 days; noncurrent versions can persist another 35. Test recovery before opening traffic. Retained volumes, buckets and secrets and stack termination protection prevent ordinary stack removal from deleting state, but do not replace recovery procedures.

For host failure, fence the old instance before mounting its retained data volume on one replacement in the same AZ. For AZ failure, restore an AWS Backup recovery point to an isolated volume/instance in another AZ, restore/apply the matching public configuration and database secrets, verify checksums/TLS/ledger and then update the private DNS record. A logical restore into the same TimescaleDB version must call `timescaledb_pre_restore()` and `timescaledb_post_restore()` as documented by Timescale. Keep native keepers paused until pending signatures are reconciled against finalized history. Never restart an alternate signer or discard the keeper journal to bypass an unresolved submission.

CloudWatch has per-service CPU/memory alarms, database EC2 status, disk pressure and missing logical-backup metrics. Outage topics in both compute regions send confirmations to the owner-selected recipients through NoEcho CloudFormation parameters. Both recipients must confirm each regional SNS subscription. The USD 400 monthly budget sends actual/forecast warnings directly to those addresses. Verify delivery; creating an alarm alone does not prove notification delivery. Also verify AWS Backup job status and the first successful restore. Standard ECS metrics are enabled; enhanced Container Insights is deliberately absent from the cost baseline. Review memory, CPU, DB connection count, free disk, replay lag and provider errors after launch. The source's 100 database connection limit and existing application pools are preserved; measure contention before increasing traffic or replicas.

Live keepers require the keeper repository's full signed E2E/frozen-lock gate, verified durable recovery, worker funding and explicit market/asset spending policies. Do not count waived scenarios or offline simulations as successful mainnet executions. Initial infrastructure migration remains in shadow mode; live activation is a separate operator action.

### Keeper mainnet activation

`KeeperMode` defaults to `shadow` and accepts `live` only through an explicit
CloudFormation parameter change. The 2026-11-21 owner selection uses available
token inventory without additional token-spending or hLP socialized-loss ceilings.
`lib/keeper-execution.ts` records the exact profile settings. Lending and leverage
use the existing local inventory-settlement policy; auctions purchase revenue
without a resale or profit guarantee. The configured hLP market must match the
owner-selected active deployment. Sentinel remains a monitor with no signer.

SOL fee limits remain 0.0002 SOL per transaction, 0.02 SOL per UTC day and a
0.05 SOL reserve per signing wallet, enforced by the image's reviewed risk policy.
These limits do not supply token inventory. Each profile submits at most one
transaction per scan; deployments stop the old task before starting its replacement.

Before an operator executes a live change set:

1. Verify the exact keeper image's live-release CI, frozen artifact pins and
   on-chain deployment. Keep five distinct KMS identities and their narrow roles.
2. Confirm signing workers are inactive, back up `dusk_keeper_mainnet`, and apply
   the checksum-pinned journal migrations through `0005` using the database
   deployment identity. Preserve all pending generations and fee reservations;
   migration `0005` deliberately refuses duplicate pending positions.
3. In each existing task, run the keeper's `--check-kms-signer` in shadow mode,
   then `--check-execution` with the proposed environment. These diagnostic
   commands never submit a Solana transaction. Retain their results and funding
   observations; missing token inventory still prevents inventory-funded actions.
4. Review a change set restricted to the six keeper task definitions/services,
   their mode parameter, and the stated execution settings. Preserve other apps,
   secret references, wallet identities and immutable image digests.
5. The operator executes the reviewed change set. Verify service health and
   finalized journal receipts; startup checks alone are not a mainnet execution canary.

For an existing database, adding migration assets to CDK does not run them
automatically. Apply them explicitly on the current database host; do not replace
the database instance or its retained volume merely to install journal migrations.

Prepare a narrowly scoped plan from the deployed service template:

```sh
npm run prepare:keepers -- --profile dusk-admin --output-dir /absolute/path/keeper-review
```

After the readiness checks and source review, add `--create-change-set` to upload
the template to the existing CDK asset bucket and create `keepers-mainnet-20261121`.
The script never executes the change set or starts a task. All existing stack
parameters are retained; only the new `KeeperMode` parameter is selected as `live`.
The activation template pins each host launch template to its already-deployed AMI,
because retaining an SSM parameter key otherwise resolves its latest value again.
The script waits for AWS's change-set review and rejects any changes outside the
six keeper task definitions and six services. Review the saved property diff before
activation; no API, worker, host, database or indexer update belongs in this release.
