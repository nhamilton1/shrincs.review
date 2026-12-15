# Runbook: runner fleet (phase 4) — bake, quarantine, test, go live

Launch checklist step 22. Spec: 03 §2.3 B, §3.1–§3.3, §5 phase 4. Decisions: ADR 5094 (quarantine mode and test
jobs), 5095 (bake and host agent), 5096 (job contract), 5080 (budgets). Interface: `infra/images/runner/CONTRACT.md`.

Everything below runs **from the deploy box** (the admin box), in the repo checkout at the commit being deployed,
with an apply session's AWS credentials (`aws sso login`, us-east-1). Nothing here runs untrusted code on the deploy
box: the bake runs on a temporary VM in the bake subnet, tests run on job VMs in the runner VPC, and result archives
are parsed in memory by the collector's own reader.

Variables used below:

```bash
cd /path/to/shrincs.review            # repo root, at the deployed commit
export AWS_REGION=us-east-1
ENV=infra/envs/prod
```

## 0. Preconditions

- [ ] Production healthy (`https://shrincs.review`, `/api/v1/status`), `enable_runner_fleet = false`,
      `enable_orchestrator` whatever step 21 left it at.
- [ ] `tofu -chdir=$ENV plan` is clean (no pending changes) before you start. If it is not, finish or hold those
      first: this runbook assumes the only diff is the one it causes.
- [ ] `bun install --frozen-lockfile && bun run test` green at this commit; `bun run package` built the Lambda zips
      (`dispatcher`, `result-collector`, `reaper` are new in the plan).

## 1. Bake the runner AMI

```bash
ACCOUNT=097610387654
infra/images/runner/bake.sh --account $ACCOUNT --dry-run   # builds the bundle, prints every AWS call; read it
infra/images/runner/bake.sh --account $ACCOUNT             # ~15–25 min
```

What it does (ADR 5095): resolves the newest Canonical (`099720109477`) Ubuntu 26.04 amd64 image, uploads the bake
bundle to S3 with a one-hour presigned URL, launches a VM **in the bake subnet** with no instance profile and a
temporary security group with no inbound rule, waits for it to provision and power off, reads the hash manifest
from the serial console, creates the AMI and **always** terminates the VM and deletes the group and bundle (trap).

Options: `--subnet` (default: `tofu output bake_subnet_id`, else the one subnet tagged `shrincs:role=bake`; a
runner-VPC subnet is refused), `--base-ami` (must be Canonical-owned), `--bucket` (bundle bucket; default the
artifacts bucket, prefix `bake/`, which CloudFront does not serve), `--timeout-minutes` (60). The bundle is built
from committed files only (`--allow-dirty` is for throw-away bakes, never for the production AMI). Your session must
last at least an hour (the presigned URL dies with the STS credentials that signed it).

Expected end of output (stderr log lines, then the tfvars line on stdout):

```
… AMI ami-0… (shrincs-runner-YYYYMMDD-<sha>) pending
… snapshot snap-0… data size: … (verified < 3 GiB, or UNVERIFIED with rootfs.used_bytes as the check)
… wrote infra/images/runner/manifests/shrincs-runner-YYYYMMDD-<sha>.json
… TOFU values recorded by this bake (promote into pins.json in the infra PR, see README.md):
  base_ami: ami-0…
  apt_keyring: <sha256>
runner_ami_id = "ami-0…"
```

Stop if: the console shows `SHRINCS-BAKE-FAILED <step>` (no AMI is created; the VM is terminated; the step names what failed, most
likely the cgroup delegation check or the 3 GiB size check), or the script exits non-zero. Re-run after fixing.
Check afterwards that nothing is left: `aws ec2 describe-instances --filters Name=tag:shrincs:role,Values=bake
Name=instance-state-name,Values=pending,running,stopping,stopped` is empty.

Commit the manifest file in the infra PR. Items marked `tofu-recorded` in it (the base AMI ID, the harness rootfs
sha256) are trust-on-first-use; copy them into `infra/images/runner/pins.json` in the same PR so later bakes
enforce them (see `infra/images/runner/README.md`).

## 2. Plan expectations: `enable_runner_fleet = true` in quarantine

In `launch.tfvars` (or your prod tfvars):

```hcl
enable_runner_fleet = true
runner_fleet_mode   = "quarantine"   # the default; write it anyway
runner_ami_id       = "ami-0…"       # from step 1
```

```bash
tofu -chdir=$ENV plan -var-file=launch.tfvars -out=runner-q.plan
```

Expected (see §9 for the exact address list): **only creates** under `module.runner_fleet[0]` (buckets
staging/results and their policies, runner SG and rules, `shrincs-runner-io` role/profile, launch templates, jobs
queue + DLQ, jobs table, three Lambdas with roles and log groups, EventBridge rules/targets, the hard-ceiling budget
and its action, the FIS spot-interruption test template and its role), plus the observability runner alarms. In
quarantine **no** broker is added, and webhook-ingest does **not** change (it keeps `JOB_QUEUE_URL = disabled`).

Also expected from this session's code, independent of the flag:
- **update in place** `module.network.aws_route53_resolver_firewall_rule.allow_buckets`:
  `firewall_domain_redirection_action = "TRUST_REDIRECTION_DOMAIN"` (S3 names answer with a CNAME; without this the
  `*.` block rule would block the chain and runners could not resolve their buckets). The queried name must still
  be one of the two bucket FQDNs.
- **update in place**, `source_code_hash` only, after `bun run package` (bundle contents compared with `ckpt-16`):
  - `module.github_app_broker.aws_lambda_function.fn["webhook-ingest"]`: it now treats `JOB_QUEUE_URL = disabled`
    as a logged no-op instead of a 502 that made GitHub redeliver;
  - `…fn["reconciler"]`, `…fn["sweeper"]` and `module.web_host.aws_lambda_function.deployer` (site-deployer): only
    the shared S3 adapter gained an unused `getStream` method;
  - `envs/mail`: `mail-forwarder` likewise (apply it whenever convenient; no behaviour change).
  - Unchanged bundles: `broker` (all brokers), `hygiene`, `merge-queue`, `orchestrator`, `edge-not-found`.
  Nothing but `source_code_hash` may change on them.
- new outputs (`bake_subnet_id`, `runner_*`); no resource.

Stop if the plan updates or replaces anything else, or destroys anything. In particular nothing under
`module.web_host`, `module.dns`, `module.egress_proxy`, and nothing in `module.github_app_broker` except the
`source_code_hash` updates above. No broker, no KMS key change in quarantine.

## 3. Quarantine apply

```bash
tofu -chdir=$ENV apply runner-q.plan
```

What "quarantine" means (ADR 5094): no PR event can reach the jobs queue (webhook-ingest is not wired to it), the
dispatcher drops any non-test message, no GitHub token can be minted for the fleet (no dispatcher/collector broker),
and test results never go to GitHub or the public artifacts bucket. Only an operator with `sqs:SendMessage` on the
jobs queue can start a VM, and only with a fixture that the operator uploaded.

Sanity checks:

```bash
aws lambda get-function-configuration --function-name shrincs-review-dispatcher \
  --query 'Environment.Variables.DISPATCH_MODE'                      # "quarantine"
aws lambda get-function-configuration --function-name shrincs-review-webhook-ingest \
  --query 'Environment.Variables.JOB_QUEUE_URL'                      # "disabled"
```

## 4. Test sequence (phase 4 exit tests)

```bash
infra/tests/phase4/make-fixtures.sh --staging <staging>.s3.<region>.amazonaws.com --results <results>.s3.<region>.amazonaws.com
                                               # deterministic fixtures in infra/tests/phase4/fixtures/ (git-ignored); prints name, sha256, bytes;
                                               # the isolation fixture needs both FQDNs
infra/tests/phase4/upload-fixtures.sh          # s3://<staging>/test-fixtures/<sha256>.tar.gz
```

The eligibility test spends real quota for the person it names, so the dispatcher only accepts persons on an
allowlist (ADR 5094). In the quarantine tfvars set a test person ID that is **not** a real contributor (not in
`people`), then plan and apply as in §2–§3 (the only change is the dispatcher env `TEST_PERSON_IDS`):

```hcl
runner_test_person_ids = [<id not in people>]   # quarantine only; [] (default) refuses eligibility: not-configured
```

```bash
aws lambda get-function-configuration --function-name shrincs-review-dispatcher \
  --query 'Environment.Variables.TEST_PERSON_IDS'                    # "<id not in people>"
```

Use the same ID as `--author-id` below. Set it back to `[]` after phase 4.

For the eligibility test, first record a maintainer approval for a test PR number and SHA through the admin API
(signed in as a maintainer):

```bash
# PR 999999 does not need to exist; the approval is bound to (pr, head_sha) only.
curl -sS -X POST https://shrincs.review/api/v1/admin/prs/999999/approve-runner \
  -H "authorization: Bearer $MAINTAINER_TOKEN" -H 'content-type: application/json' \
  -d '{"head_sha":"<40 hex A>","reason":"phase-4 SHA-bound ok-to-run test"}'
```

Then run everything:

```bash
infra/tests/phase4/run-phase4.sh all \
  --pr 999999 --approved-sha <A> --other-sha <B> --author-id <id not in people>
```

Each test prints `PASS <test> …` or `FAIL <test> …`; the run ends with `PHASE4 GO` (exit 0) or `PHASE4 NO-GO`
(exit 1) and writes `infra/tests/phase4/evidence/<utc>.txt`. Tests and what each must show:

| Test | What runs | Expected |
|---|---|---|
| `ok` | trivial `run.sh` on Spot | row `DONE`, conclusion `success`, manifest `status: passed`. Proves the IAM key scheme, S3 endpoint, DNS for the buckets and the agent end to end |
| `isolation` | fixture runs `check-isolation.sh --where container`; the agent runs it `--where host` as root | both `SHRINCS-ISOLATION` summaries `"fail":0` (container from `log.txt`, host from `host.txt`) and every id of `check-isolation.sh --list-required host|container` PASS: no egress, DNS only for the two bucket FQDNs, no IMDS from the container, no creds, no route to `10.42.0.0/16` or siblings, container limits in force, DNS rate limit present |
| `single-put` | agent repeats the result PUT | console `SHRINCS-AGENT {"event":"second-put","status":412,"ok":true}` |
| `tarbomb` (size, inodes) | 6 GiB-of-zeros member; 250 000 files | job ends `error` with exit 3 and the log has `shrincs-harness: unpack failed` and no fixture output (a `failed` result means the unpack succeeded), host report (`host.txt`) shows root fs free bytes/inodes essentially unchanged, VM terminated |
| `spot` | Spot job, FIS interrupts it | row 1 `FAILED`, `requeued: true`, `reason: spot-interrupted`; row `…-a2` `market: on-demand` reaches a terminal state |
| `hang` | agent stops after `job.json` (`hang-host`), `deadline_minutes = 5` | reaper terminates the VM; row `TIMED_OUT`, conclusion `timed_out` |
| `eligibility` | dispatcher → real `/internal/quotas/consume` | `--other-sha` → `not-eligible:below-entry-bar`; `--approved-sha` → `eligible:maintainer-approved-sha` |
| `caps` (optional) | `MAX_RUNNING_VMS + 1` sleep jobs | the extra job is deferred, never more than the cap running |

Tests can be run one at a time (`run-phase4.sh isolation`, …). The whole sequence takes about 45–60 minutes
(the `hang` and `spot` tests wait on the reaper). Afterwards: `infra/tests/phase4/cleanup.sh` terminates any VM
tagged `shrincs:test=true` that is still alive (there should be none).

Debugging a failed test: `infra/tests/phase4/console.sh <instance-id>` prints the agent's console lines;
`bun infra/tests/phase4/read-result.ts <file>` prints a result's manifest and sanitized log.

## 5. Go / no-go

Go only if **all** of these hold; otherwise stay in quarantine (or roll back, §7) and record the failure:

- [ ] `run-phase4.sh all` printed `PHASE4 GO`, and the evidence file is attached to the infra PR.
- [ ] The bake manifest is committed and its TOFU items reviewed.
- [ ] No isolation property was relaxed to get there (03 §2.3 B, §3.3). A failing check is a finding, never a
      reason to edit the check.
- [ ] `aws budgets describe-budget-actions-for-account --account-id <id>` shows exactly one action
      (`shrincs-review-hard-ceiling`, `APPLY_IAM_POLICY`, target the dispatcher role only).
- [ ] Owner sign-off on ADRs 5094–5096 (or explicit acceptance of them as PROPOSED).

## 6. Turning on real work

```hcl
runner_fleet_mode = "live"
```

```bash
tofu -chdir=$ENV plan -var-file=launch.tfvars -out=runner-live.plan
```

Expected plan (exact list in §9): **create** the two brokers `broker-dispatcher` and `broker-collector` (role,
log group, policy, function, caller permission) and their error alarms; **update in place** the bot KMS key
policy (`aws_kms_external_key.app["bot-1"]`: the two brokers become signers — check that nothing else in the
policy moves), webhook-ingest (`JOB_QUEUE_URL` becomes the jobs queue) and its role policy (`sqs:SendMessage` on
it), the dispatcher (`DISPATCH_MODE = live`) and its role policy (the `test-fixtures/*` read goes away), the six
launch templates (user data `mode = live`, new default version); **destroy** the FIS template, its role and policy.
Nothing else. Upload the two broker zips first if `bun run package` did not already produce them. Apply, then
canary:

1. A maintainer opens a PR that adds `findings/FND-<n>/evidence/run.sh` (`echo ok`), from a T1+ account.
2. Within ~3 min (2-min debounce + boot) a `shrincs-job/harness-untrusted` check run appears `in_progress`, and
   completes `success` with a log link on `artifacts.shrincs.review/logs/…`.
3. Push a new commit: the old job is cancelled (`superseded`), one new check run follows.

## 7. Rollback

Fastest stop (seconds, no plan): the dispatcher is the only thing that launches VMs.

```bash
aws lambda put-function-concurrency --function-name shrincs-review-dispatcher --reserved-concurrent-executions 0
infra/tests/phase4/cleanup.sh            # quarantine VMs; for live VMs:
aws ec2 describe-instances --filters Name=tag:shrincs:role,Values=job Name=instance-state-name,Values=pending,running \
  --query 'Reservations[].Instances[].InstanceId' --output text | xargs -r aws ec2 terminate-instances --instance-ids
```

Queued messages stay in SQS (and expire after a day). To resume: set the reserved concurrency back to 1 (or apply,
which restores it).

Back to quarantine: `runner_fleet_mode = "quarantine"`, plan (the reverse of §6), apply.

Remove the fleet: `enable_runner_fleet = false`, plan: destroys everything under `module.runner_fleet[0]` and the
runner alarms (and the brokers if live). The staging and results buckets must be empty for the destroy to succeed:
`aws s3 rm s3://<staging> --recursive`, `aws s3 rm s3://<results> --recursive` first (both hold only transient job
data). The website is unaffected either way.

## 8. Cost notes

| Item | Figure | Mark |
|---|---|---|
| Job VM `c7a.2xlarge` (8 vCPU, 16 GiB) | Spot ≈ $0.164/h (03 §2.3 H); on-demand ≈ $0.41/h | V / I |
| Per-job wall clock | 15 min container timeout (`harness-untrusted`) + up to 10 min boot/staging grace before the reaper kills it | design |
| Worst case per job | ≈ 25 min: Spot ≈ $0.07, on-demand ≈ $0.17 (+ 40 GiB gp3 for that time, negligible) | I |
| Fleet caps | 4 VMs at once, 40 job-hours/day, 5 jobs/person/day | design |
| Worst case per month at the caps | 40 job-h/day × 30 ≈ 1 200 job-h: Spot ≈ $200, on-demand ≈ $500 | I |
| Phase 4 test run | ≈ 8–10 VMs × ≤ 30 min ≈ $2–4; FIS ≈ $0.10/action-minute | I |
| Fixed fleet cost | DynamoDB on-demand, SQS, Lambda, EventBridge: cents; S3 transient | I |

**Budget ceiling.** `budget_hard_ceiling_usd = 3000` (actual account spend per month). At 100 % the only
Budgets action in the repo attaches `shrincs-review-budget-deny-run-instances` (Deny `ec2:RunInstances`) to the
**dispatcher role only** (ADR 5080). Effect: no new job VMs; running jobs finish; the reaper still terminates;
webhook-ingest, hygiene, the merge queue, the API host, CloudFront, S3 and DNS are untouched. **The website never
goes down for budget reasons.** Budgets data lags by hours, so the dispatcher's job-hour cap is the real circuit
breaker. To resume after the month rolls over or the ceiling is raised:

```bash
aws budgets describe-budget-actions-for-budget --account-id <id> --budget-name shrincs-review-hard-ceiling
aws budgets execute-budget-action --account-id <id> --budget-name shrincs-review-hard-ceiling \
  --action-id <id> --execution-type REVERSE_BUDGET_ACTION
```

## 9. Exact resource lists

From the module and `tofu validate` (provider hashicorp/aws 6.75.0) in session 6; not from a real plan. Verify
against yours and stop on any difference.

### 9.1 `enable_runner_fleet = true`, `runner_fleet_mode = "quarantine"` — creates

`module.runner_fleet[0]`:
- S3: `aws_s3_bucket.staging`, `aws_s3_bucket.results`, `aws_s3_bucket_public_access_block.{staging,results}`,
  `aws_s3_bucket_server_side_encryption_configuration.runner["staging"|"results"]`,
  `aws_s3_bucket_ownership_controls.runner["staging"|"results"]`, `aws_s3_bucket_lifecycle_configuration.{staging,results}`,
  `aws_s3_bucket_policy.results`, `aws_s3_bucket_notification.results`
- network: `aws_security_group.runner`, `aws_vpc_security_group_egress_rule.{runner_s3,runner_dns_udp,runner_dns_tcp}`
  (no ingress rule exists)
- identity: `aws_iam_role.runner_io`, `aws_iam_role_policy.runner_io`, `aws_iam_instance_profile.runner_io`
- `aws_launch_template.job["harness-untrusted"|"crosstest"|"lean-build"|"rocq-build"|"lean-check"|"rocq-check"]`
  (only `harness-untrusted` is ever used: `ENABLED_JOB_TYPES` defaults to it)
- `aws_sqs_queue.jobs`, `aws_sqs_queue.jobs_dlq`, `aws_dynamodb_table.jobs`
- per Lambda (`dispatcher`, `result-collector`, `reaper`): `aws_iam_role.fn[…]`, `aws_cloudwatch_log_group.fn[…]`,
  `aws_iam_role_policy.logs[…]`, `aws_lambda_function.fn[…]`; plus `aws_iam_role_policy.{dispatcher,collector,reaper}`,
  `aws_lambda_event_source_mapping.dispatcher`, `aws_lambda_permission.collector_s3`
- reaper triggers: `aws_cloudwatch_event_rule.{reaper_schedule,spot_interruption,instance_state}`,
  `aws_cloudwatch_event_target.reaper["schedule"|"spot"|"state"]`, `aws_lambda_permission.reaper_events[same keys]`
- budget: `aws_iam_policy.deny_run_instances`, `aws_iam_role.budgets_action`, `aws_iam_role_policy.budgets_action`,
  `aws_budgets_budget.hard_ceiling`, `aws_budgets_budget_action.deny_dispatcher`
- quarantine only: `aws_iam_role.fis_spot_test[0]`, `aws_iam_role_policy.fis_spot_test[0]`,
  `aws_fis_experiment_template.spot_requeue[0]`

`module.observability`: `aws_cloudwatch_metric_alarm.lambda_errors["shrincs-review-dispatcher"|"…-result-collector"|"…-reaper"]`,
`…sqs_age["shrincs-review-jobs"|"shrincs-review-jobs-dlq"]`, `…running_vms_over_cap[0]`, `…oldest_vm[0]`.

`module.github_app_broker`: nothing created in quarantine.

### 9.2 `runner_fleet_mode = "quarantine"` → `"live"`

- create, for `dispatcher` and `collector`: `module.github_app_broker.aws_iam_role.broker[…]`,
  `aws_cloudwatch_log_group.broker[…]`, `aws_iam_role_policy.broker[…]`, `aws_lambda_function.broker[…]`,
  `aws_lambda_permission.broker_caller[…]`; `module.observability` `lambda_errors` alarms for the two brokers
- update in place: `module.github_app_broker.aws_kms_external_key.app["bot-1"]` (key policy signers),
  `module.github_app_broker.aws_lambda_function.fn["webhook-ingest"]` (`JOB_QUEUE_URL`),
  `module.github_app_broker.aws_iam_role_policy.webhook_ingest` (SendMessage on the jobs queue),
  `module.runner_fleet[0].aws_lambda_function.fn["dispatcher"]` (`DISPATCH_MODE`),
  `module.runner_fleet[0].aws_iam_role_policy.dispatcher` (fixture read removed),
  `module.runner_fleet[0].aws_launch_template.job[*]` ×6 (user data `mode`)
- destroy: `module.runner_fleet[0].aws_fis_experiment_template.spot_requeue[0]`, `aws_iam_role.fis_spot_test[0]`,
  `aws_iam_role_policy.fis_spot_test[0]`

## 10. Job-row recovery fields and outcomes

Fields and outcomes added so a failed side effect is retried instead of leaving a row RUNNING or a check run
`in_progress` (ADRs 5031–5033). Each one points to the step that is still pending:

| Field / outcome | Where | Meaning |
|---|---|---|
| `requeue_sent_at` absent on a `FAILED` + `requeued` attempt-1 row | reaper | Spot re-run message not confirmed sent; re-sent every sweep for 6 h (`requeue-resent:<job>`) |
| `requeue-resend-failed:<job>`, log `reaper: requeue resend failed` | reaper | re-send failed; the sweep still enforces the cap and the metric, then errors (alarm) |
| `timeout_terminated_at` | reaper | the reaper terminated the VM for its deadline; the job is reported `timed_out` even if the first collector call failed |
| `check_completed_at` absent with `conclusion` set | collector | check run not yet completed; the next duplicate delivery completes it (`duplicate:check-completed`) |
| `CANCELLED` + `instance_id`, no `collected_at` | dispatcher | cancellation not yet closed; a redelivery within 2 h repeats terminate and the collector call |
| log `dispatcher: staging compensation failed` | dispatcher | terminate or the failure report failed after a staging error; the reaper's orphan sweep / no-result rule closes it |
| `latest#<pr>.updated_at` | dispatcher | the PR's `updated_at` of the newest push; an older late delivery is dropped as `superseded` |

A row stuck past these windows (for example a `requeued` parent older than 6 h without `requeue_sent_at`) is not
retried automatically; close its check run by hand or re-push the PR.
