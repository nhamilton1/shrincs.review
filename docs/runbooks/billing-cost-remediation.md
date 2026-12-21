# Runbook: AWS billing cost remediation

Owner-run checklist for AWS billing cost remediation (`us-east-1` and `us-west-2`), pairing merged
platform fixes (Bedrock caps, `hygiene`/`auto-reviewer`, S3 PUTs, CloudFront invalidations,
`train-verdict`, and S3 lifecycles) with operator-only AWS cleanup outside OpenTofu.

## Safety rules (read first)

- **Owner in a dedicated, agent-free terminal** for SSO, privileged AWS mutations, OpenTofu plans
  and release approvals. Never send keystrokes to that terminal, read its scrollback, or collect
  login codes, state, plans or secrets. Keep account settings, SSO profiles, real `launch.tfvars`,
  receipts and artifacts out of Git.
- **Follow [infra/AGENTS.md](../../infra/AGENTS.md) release rules.** Pin one merged platform commit
  with a green `ci.yml` push run on upstream `main`; use a clean detached worktree at that full SHA
  with pinned tools (Bun 1.4.5, OpenTofu 1.13.11, AWS CLI v2, GNU tar, util-linux `flock`) and
  `bun install --frozen-lockfile --ignore-scripts`. Never trigger release builds on PRs or pushes.
- **Routine release vs. infrastructure change.** `release:deploy` supports only in-place Lambda
  **code** updates, the equivalent auto-reviewer invocation grant and host pin changes. Changes to
  roles, environment, memory, timeouts, schedules, event-invoke retries, S3 lifecycle, CloudFront,
  budgets or alarms are **separate owner-reviewed infrastructure migrations/plans**. Never suppress
  plan changes by editing state or narrowing a plan.
- Set private operator environment variables once in your owner shell:
  ```sh
  SSO_PROFILE=<your-aws-sso-profile>
  ACCOUNT_ID=<12-digit-workload-account-id>
  ```
- Read-only checks (`aws ... describe-*`/`list-*`/`get-*`, `--dry-run`) are safe; every mutation
  below is marked **APPLIES CHANGES**.

---

## Phase 1 — Deploy the merged fixes

### 1.1 Pin and prepare (admin box)

```sh
SHA=<full merged platform commit on upstream main with green ci.yml push run>
RUN=<numeric ci.yml push run ID>
LAUNCH=/absolute/private/path/to/infra/envs/prod/launch.tfvars
LAST_INFRA_SHA=<full SHA of the last verified infrastructure apply>
```

Use a clean detached worktree of the existing trusted clone at `$SHA` with enough history, pinned
tools, and `bun install --frozen-lockfile --ignore-scripts`. Run offline checks:

```sh
bun run test scripts/test/release.test.ts
```

### 1.2 Build the Rust API release (WS3 changes `rust-api/`)

Build **only on request**, from the same checkout on a trusted Docker builder:

```sh
bun run package:rust-api             # ARM64 Task API binary; record $BINARY and its $BINARY_SHA256
```

Verify the ARM64 binary SHA-256 against the builder output. Stage the pinned Litestream writer in
`dist/cache/` ([host README](../../infra/host/README.md)). `release:prepare` rebuilds the host
archive for a new API release. Before the API restart, set the explicit review caps on the API host
in `/etc/shrincs/api.env` (added by hand, **not** by cloud-init — changing user data replaces the
instance):

```sh
AUTO_REVIEW_DAILY_CAP_USD=30
AUTO_REVIEW_MONTHLY_CAP_USD=800
```

The merged defaults are already `$30/day` and `$800/month` (under the `$1,000/month` Bedrock
budget); the env lines pin them explicitly. Do not downgrade or omit them.

### 1.3 Prepare the release bundle

```sh
bun run release:prepare --sha "$SHA" --ci-run "$RUN" --launch "$LAUNCH" \
  --infra-base "$LAST_INFRA_SHA" --rust-api "$BINARY" --rust-sha256 "$BINARY_SHA256"
```

Record the printed `dist/release.json` SHA-256 as `$MANIFEST_SHA256`. This bundles `hygiene`,
`webhook-ingest`, `auto-reviewer` (and the orchestrator), `site-deployer`, `merge-queue`,
`mirror-sync` and the rebuilt API host/archive.

### 1.4 One-time broker concurrency migration (#118195)

Before preflight/deploy for the first release that includes `#118195`:

1. Confirm the account can reserve six more concurrent executions before the two reductions land,
   and that train and reporter traffic can tolerate the lower limits.
2. Append `--migration broker-concurrency` to `release_args` **before** preflight/deploy.
3. The full saved production plan must include all three in-place broker updates:
   **reporter 5→3, train 5→2, train-verdict 2→8**. No other changes to those functions are accepted.
4. Review the migration and normal release actions in one session; approve both by typing
   **`MIGRATE BROKERS AND DEPLOY <version>`**.
5. If interrupted, reconcile actual reservations with state first; a partial migration needs
   separate owner review and a fresh plan. Once all three new values are confirmed, omit the flag.

Also complete the isolated train-verdict/broker/IAM migration and train restart requirements from
[infra/AGENTS.md](../../infra/AGENTS.md) and [merge-train.md](merge-train.md) before routine traffic.

### 1.5 One operator session: deploy and verify

```sh
release_args=(--manifest-sha256 "$MANIFEST_SHA256" --launch "$LAUNCH"
  --admin-id "$ADMIN_INSTANCE" --account "$ACCOUNT_ID"
  --config "$SSO_CONFIG" --profile "$SSO_PROFILE")
# add --migration broker-concurrency only for the first #118195 release, per 1.4
bun run release:preflight "${release_args[@]}"
bun run release:deploy "${release_args[@]}"
```

Complete MFA. Review **the actual saved production plan**, its hash, all function changes, host
targets, old/new archive hashes and restart order; reject unexplained changes. Type only the
displayed `DEPLOY <version>` (or migration phrase from 1.4). The deploy verifies running binaries,
installed files, live Lambda hashes, local audit, public API/leasing and the independent site SHA.
Check CLI logout and isolated session cleanup messages even on error. For a later recheck:

```sh
bun run release:verify "${release_args[@]}"
```

Follow [API release monitoring](../../infra/docs/runbooks/api-release.md#watch-after-a-release)
including content sync, restore drill, train progress and the next export. Confirm live `hygiene`
and `auto-reviewer` bundles include the merged fixes (new `LastModified`/code SHA vs. the prior
deploy).

### 1.6 OpenTofu production apply (WS6; separate owner-reviewed plan)

From the same clean detached worktree at `$SHA` (pinned OpenTofu 1.13.11, private `$LAUNCH` and an
**absolute** private path for `$PLAN_FILE`, because `-chdir` changes the working directory):

```sh
PLAN_FILE=/absolute/private/tmpfs/path/prod-cost-fixes.tfplan
tofu -chdir=infra/envs/prod init -lockfile=readonly
tofu -chdir=infra/envs/prod plan -var-file="$LAUNCH" -out="$PLAN_FILE"
# Review full saved plan, then APPLIES CHANGES:
tofu -chdir=infra/envs/prod apply "$PLAN_FILE"
```

Review the full saved plan before applying. Expected changes:

- `github-app-broker`: `train_verdict` memory `10240 → 1536` MB with 2048 MB ephemeral storage;
  `sweeper` memory `8192 → 5120` MB and `RESWEEP_INTERVAL_MINUTES 45 → 180` (schedule stays
  `rate(1 hour)`; `hygiene` stays 10240 MB / 600 s / reserved `-1`); async event-invoke config
  `maximum_retry_attempts = 0` for `hygiene`, `merge-queue`, `sweeper`; `webhook-ingest` env
  `VERIFY_MERGE_GROUP_CI`.
- S3 lifecycle: `audit` gains `cleanup-expired-delete-markers` (existing `dedup-retention` stays);
  `site_noncurrent_retention_days` `14 → 2` plus expired-delete-marker rule; `artifacts` gains
  noncurrent cleanup (7 days) and expired-delete-marker rules.
- `web-host`: `deployer` memory `10240 → 4096` MB and `deployer_schedule` `rate(5 minutes) →
  rate(15 minutes)`; CloudFront `api_large`/`api_public` keep gzip-only
  (`enable_accept_encoding_brotli = false`, matching the pre-gzipped Rust API origin and CloudFront's
  10 MB compression cap); edge log group retention remains 30 days in `us-east-1`.
- `mirror-bridge`: reconcile schedule `rate(15 minutes) → rate(1 hour)` (`sync_reserved_concurrency`
  remains `2`, matching the SQS event-source-mapping `maximum_concurrency = 2` minimum).
- `observability`: Bedrock budget adds 50% ACTUAL and 100% ACTUAL SNS notifications (no budget
  actions per ADR 5080); Cost Anomaly Detection service monitor + daily anomaly subscription
  (threshold `$50`, email); `hygiene` duration alarm (Average > 120000 ms, 6 of 12 periods, no
  `ok_actions`/`insufficient_data_actions`). No alarm may gain `ok_actions` or
  `insufficient_data_actions`.

If the plan differs beyond these items, stop and review; never suppress or narrow it.

---

## Phase 2 — Edge log retention and orphan cleanup

Script default is read-only dry-run; mutations require explicit `--apply`. Pass `--account` so the
script refuses to run against the wrong AWS account.

```sh
scripts/ops/fix-edge-log-retention.sh --dry-run --profile "$SSO_PROFILE" --account "$ACCOUNT_ID"
# Review output, then APPLIES CHANGES:
scripts/ops/fix-edge-log-retention.sh --apply --profile "$SSO_PROFILE" --account "$ACCOUNT_ID" --retention-days 30
```

What it does:

- Checks all 14 commercial edge log regions (`us-east-1`, `us-east-2`, `us-west-1`, `us-west-2`,
  `eu-west-1`, `eu-west-2`, `eu-central-1`, `ap-south-1`, `ap-northeast-1`, `ap-northeast-2`,
  `ap-southeast-1`, `ap-southeast-2`, `ca-central-1`, `sa-east-1`) for
  `/aws/lambda/us-east-1.shrincs-review-edge-not-found`; sets `put-retention-policy
  --retention-in-days 30` only where retention is unset.
- In `us-east-1`, verifies no Lambda function named `shrincs-review-broker-mirror` exists, then
  deletes the orphan `/aws/lambda/shrincs-review-broker-mirror` log group under `--apply`. If the
  function exists or verification fails, it refuses to delete.
- Note: if Lambda@Edge later serves traffic in a newly active region, re-run this script (or convert
  to a periodic sweep) to cap the newly created log group.

Verify after apply:

```sh
for r in us-east-1 us-east-2 us-west-1 us-west-2 eu-west-1 eu-west-2 eu-central-1 \
  ap-south-1 ap-northeast-1 ap-northeast-2 ap-southeast-1 ap-southeast-2 ca-central-1 sa-east-1; do
  printf '%s: ' "$r"
  aws --profile "$SSO_PROFILE" --region "$r" logs describe-log-groups \
    --log-group-name-prefix /aws/lambda/us-east-1.shrincs-review-edge-not-found \
    --query "logGroups[?logGroupName=='/aws/lambda/us-east-1.shrincs-review-edge-not-found'].retentionInDays" \
    --output text
done
aws --profile "$SSO_PROFILE" --region us-east-1 logs describe-log-groups \
  --log-group-name-prefix /aws/lambda/shrincs-review-broker-mirror \
  --query 'logGroups[].logGroupName' --output text
```

Expect `30` in every existing edge region and no exact `/aws/lambda/shrincs-review-broker-mirror`
(only `-sync`/`-translator` remain).

---

## Phase 3 — Out-of-IaC EC2 right-sizing and cleanup (operator, **APPLIES CHANGES**)

Read state first, confirm no active workload or SSM dependency, then act. These resources are not
managed by OpenTofu. Keep real instance, volume, and security-group IDs in private operator notes,
not in Git.

### 3.1 Release admin host (`us-east-1`, `$ADMIN_INSTANCE`)

**WARNING — RELEASE ADMIN BOX:** The release admin host holds private `launch.tfvars`,
`~/.local/state/shrincs-releases/` receipts, trusted worktrees, and pinned release tools.
**Run Phase 3.1 ONLY AFTER Phase 1 is completely deployed and verified**, confirm no
`pending-install.json` marker exists, and back up private `launch.tfvars` / receipts before
stopping or modifying the host.

```sh
aws --profile "$SSO_PROFILE" --region us-east-1 ec2 describe-instances \
  --instance-ids "$ADMIN_INSTANCE" \
  --query 'Reservations[].Instances[].{Type:InstanceType,Arch:Architecture,RootDevice:RootDeviceName,State:State.Name,Tags:Tags}'
```

- Stop when idle, or downsize to a smaller **architecture-compatible** instance type (match the
  instance's `Arch` — e.g. `m7i.large` or `t3.large` for `x86_64`; do **not** mix `x86_64` and
  `arm64` / `t4g.*` AMIs). Stop first, run `modify-instance-attribute --instance-type`, start, and
  verify SSM and release tooling.
- Audit attached IAM policies and root EBS volume encryption on the admin host as part of routine
  maintenance, keeping least-privilege SSM/session access intact and backing up private release
  files before any root-volume swap.

### 3.2 Out-of-IaC production hosts (`us-west-2` / secondary regions)

Verify live traffic and dependencies before modifying any host outside OpenTofu (**do not stop or
terminate active production hosts**):

```sh
aws --profile "$SSO_PROFILE" --region "$REGION" ec2 describe-instances --instance-ids "$INSTANCE_ID"
aws --profile "$SSO_PROFILE" --region "$REGION" ec2 describe-volumes \
  --filters "Name=attachment.instance-id,Values=$INSTANCE_ID"
aws --profile "$SSO_PROFILE" --region "$REGION" ec2 describe-addresses
```

- Tag the instance, attached EBS volumes, EIP allocations, and security groups with `project` and
  `shrincs:role` for cost attribution.
- Confirm default EBS encryption is enabled in every active region:

```sh
aws --profile "$SSO_PROFILE" --region "$REGION" ec2 get-ebs-encryption-by-default
aws --profile "$SSO_PROFILE" --region "$REGION" ec2 enable-ebs-encryption-by-default
```

- Review security-group ingress rules (authorize any replacement CIDR and verify connectivity
  before revoking broader rules) and evaluate CloudFront caching in front of high-egress endpoints.

### 3.3 Stopped instances billing EBS

Inspect stopped instances and their attached volumes before terminating:

```sh
aws --profile "$SSO_PROFILE" --region us-east-1 ec2 describe-instances \
  --filters Name=instance-state-name,Values=stopped \
  --query 'Reservations[].Instances[].{Id:InstanceId,Name:Tags[?Key==`Name`].Value|[0],State:State.Name,Bdm:BlockDeviceMappings}'
```

Confirm each stopped host is no longer needed (for example, any standby SSM deploy or build host).
If confirmed unused: take a final EBS snapshot first if recovery might ever be needed, check
`DeleteOnTermination`, terminate the instance, and verify with `describe-volumes` that no
unattached volumes remain.

---

## Phase 4 — Mirror sync, payer cost tags, verification

### 4.1 Mirror base sync

Sync any mirror fork whose base branch lags behind its pinned commit (once broken/uninstalled
mirrors are disabled in `config/mirrors.yaml`), then verify:

```sh
bun scripts/ops/mirror-sync.ts --sync --only <target-id>
```

### 4.2 Payer Cost Allocation Tags (requires owner exception under ADR 0012)

Per [ADR 0012](../../docs/adr/0012-management-account-off-limits.md), the AWS Organizations
management/payer account is off-limits for routine platform operations. Activating the `project`
and `shrincs:role` cost allocation tags requires **the owner explicitly choosing an ADR 0012
exception / update** and logging into the payer Billing console directly (propagation takes up to
24 hours). Do not touch the management account from workload credentials or paste console/account
details into tickets or logs.

### 4.3 Verification checklist

- **Bedrock / auto-reviewer:** daily spend held under `$30/day` and monthly under `$800/month`
  (under the `$1,000/month` Bedrock budget); 50%/100% ACTUAL budget notifications and daily Cost
  Anomaly Detection subscription active; no single-turn Ergo 30m cache-write surcharge spike; 429s
  retry without escalating to Kimi.
- **Webhooks / S3 / CloudFront:** S3 Tier-1 PUTs drop sharply; S3 version growth and storage
  flatten; CloudFront cache hit rate recovers; no `/*` invalidations; `deployer` schedule 15
  minutes and memory 4096 MB.
- **Hygiene / train / mirrors:** hygiene invocation volume, duration and error rate drop sharply;
  `train-verdict` runs at 1536 MB; `broker-mirror-sync` alarm clears; `mirror-sync` reuses warm
  ETag slices instead of re-downloading unchanged tarballs.
- **Logs:** Phase 2 verify loop shows `30` in every existing edge region and no orphan
  `/aws/lambda/shrincs-review-broker-mirror`.
- **Ops cleanup:** out-of-IaC hosts right-sized/tagged after Phase 1 and confirmed-unused stopped
  EBS volumes removed.
- **Release health:** `release:verify` passed, public health/audit green, content sync advancing,
  restore drill passed, train progressing, and SSO logout + isolated session cleanup confirmed on
  the admin box (even on failure).

Report any unverified item as open; do not claim savings or deployment success without live
evidence.
