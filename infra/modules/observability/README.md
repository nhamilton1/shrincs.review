# modules/observability

Monitoring, all of it alerting to one SNS topic with an owner-confirmed email subscription. GuardDuty and IAM Access Analyzer are phase-0 controls in `infra/bootstrap` (owner decision). Runner and orchestrator alarms exist only when those modules are enabled.
- **Lambda and SQS alarms.**
  - Errors on every function.
  - `webhook-ingest` throttles, and `webhook-ingest` signature failures through a log metric filter (a flood or a leaked URL).
  - Age of the oldest message on each queue.
  - Orchestrator passes per day above 48.
- **Runner alarms** on the reaper-published metrics `Shrincs/Runners`: running job VMs above the cap, and any job VM older than its maximum age.
- **Cost-flood alarms**: CloudWatch Logs ingested bytes per day, and artifacts CloudFront bytes downloaded per day.
- **Health checks.** An alarm on each Route 53 `/healthz` check.
- **API host worker and shutdown alerts.** CloudWatch log metric filters and SNS alarms on the API host log group for `ALERT api-worker-failed` and `ALERT api-shutdown-failed` (namespace `Shrincs/Api`).
- **Control-plane change alerts.** An EventBridge rule (`<prefix>-sensitive-changes`) on CloudTrail management events forwards to SNS every non-`Get*` call to IAM, Route 53, Route 53 Domains, CloudTrail or GuardDuty, and the KMS control-plane calls only: `CreateKey`, `PutKeyPolicy`, `EnableKey`, `DisableKey`, `ScheduleKeyDeletion`, `CancelKeyDeletion`, `ImportKeyMaterial`, `DeleteImportedKeyMaterial`, `EnableKeyRotation`, `DisableKeyRotation`, `RotateKeyOnDemand`, `CreateGrant`, `RevokeGrant`, `CreateAlias`, `DeleteAlias`, `UpdateAlias`, `UpdateKeyDescription`, `ReplicateKey`, `UpdatePrimaryRegion`, `TagResource`, `UntagResource`. KMS data-plane calls (`Decrypt`, `Encrypt`, `Sign`, `GenerateDataKey*`, ...) don't alert: the first version matched them, sent an email per API request, used up the SES sandbox quota (200/day) and so also silenced the real alarms.
  - The pattern is `detail-type` plus `detail.$or` with two branches (non-KMS sources with `anything-but` prefix `Get`; `kms.amazonaws.com` with the event-name list). It has no top-level `source`. The operator narrowed the live rule by hand on 2026-12-10; this module reproduces it under that assumption. Before applying, compare with the live pattern (`aws events describe-rule --name shrincs-review-sensitive-changes --query EventPattern`): `jsonencode` sorts object keys, and the provider compares the JSON semantically, so a difference in key order or whitespace is not a plan change; a different structure (e.g. a top-level `source`) is. `tests/policy/security.test.ts` pins the exact pattern.
- **LLM budget.** An AWS Budget (alerts only) on the Bedrock share of the combined LLM cap, `llm_monthly_cap_usd` (root variable, default $1,000/month). The provider-side hard caps are set by the owner (03 §5.1 action 11).

Implements: 03 §2.3 G (Monitoring, Threat detection), §2.3 H (cost-exhaustion paths), §7.3 mitigation (6). Threats: T-09, T-10, T-28, T-30, A-10.

The account-level monthly budget ($3,000, alerts only, at $500/$1,000/$2,000/$3,000), GuardDuty and Access Analyzer are in `infra/bootstrap`, applied in phase 0. The only Budgets **action** is the runner hard ceiling in `modules/runner-fleet`: it denies `ec2:RunInstances` to the job dispatcher and touches nothing that serves the website (ADR 5080).

The alarm thresholds the spec doesn't give (SQS age, bytes per day, signature-failure count, VM age margin) are design choices; the reaper must publish `Shrincs/Runners` `RunningVMs` and `OldestVmAgeMinutes`, and webhook-ingest must log the outcome `bad-signature`.
