# modules/github-app-broker

GitHub App credentials and the Lambdas that talk to GitHub as `shrincs-review-bot` or `shrincs-review-orchestrator`.

- **Key policies**: the account root gets administration (including `GetParametersForImport`/`ImportKeyMaterial`) but not `kms:Sign`/`Verify`; `kms:Sign` is allowed only for that App's broker roles, and an explicit Deny refuses it to any other `aws:PrincipalArn`.
- **KMS keys** (`aws_kms_external_key`, `RSA_2048`, `SIGN_VERIFY`) created **without key material**. The owner imports each App's private key from `/dev/shm` on the admin box ([`docs/runbooks/key-rotation.md`](../../docs/runbooks/key-rotation.md)). One alias per App; `KMS_KEY_ID` is the alias, so rotation flips `active_keys`. Only that App's broker roles get `kms:Sign`.
- **One broker per caller**: the single `broker.zip` deployed once per caller with a fixed scope in its environment, never taken from the caller's event. Each resource policy allows exactly one caller role.

  | Broker | Caller | Scope | Exists when |
  |---|---|---|---|
  | `broker-hygiene` | hygiene | contents read; checks, issues, pull_requests, discussions write | always |
  | `broker-merge` | merge-queue | `contents:write`, `pull_requests:write` | always |
  | `broker-reconciler` | reconciler | `BROKER_MODE=reconciler`: calls `/app/hook/deliveries` itself, never returns the App JWT | always |
  | `broker-sweeper` | sweeper | `pull_requests`, `issues`, `discussions` write; `checks`, `contents` read | always |
  | `broker-dispatcher` | dispatcher | `contents:read` | `enable_runner_fleet` |
  | `broker-collector` | result-collector | `checks:write` | `enable_runner_fleet` |
  | `broker-webhost` | API host role | `contents:read` | `enable_prelaunch_brokers` (default true) |
  | `broker-deployer` | site-deployer | `contents:read` | `enable_prelaunch_brokers` (default true) |
  | `broker-orchestrator` | orchestrator (orchestrator App) | contents, pull_requests, issues, discussions write | `enable_orchestrator` |

  `broker-backup` is disabled (owner decision). Broker env: `BROKER_NAME`, `BROKER_MODE` (`installation-token` or `reconciler`), `BROKER_SCOPE` (JSON permissions; omitted for the reconciler), `BROKER_APP` (`bot`/`orchestrator`), `KMS_KEY_ID`, `GITHUB_APP_ID`, `GITHUB_INSTALLATION_ID`, `CONTENT_REPO`, `TOKEN_CACHE_SECONDS` (3000). A precondition stops the apply while an enabled broker's App ID or installation ID is empty.
- **Secret containers** (no value): the webhook secret (webhook-ingest only) and the **shared internal HMAC key** `shrincs-review/internal-hmac` (`checker/src/internal-hmac.ts`), read by the API host (as `INTERNAL_HMAC_KEY` in `SECRET_ARNS`), webhook-ingest, hygiene, merge-queue, reconciler, sweeper, the dispatcher and the orchestrator.
- **`webhook-ingest`**: env `WEBHOOK_SECRET_ARN`, `AUDIT_BUCKET`, `JOB_QUEUE_URL` and `ORCHESTRATOR_QUEUE_URL` (`disabled` while the fleet or the orchestrator is off; that route is then a logged no-op, `webhook.route-disabled` at info, and every other route still runs), `HYGIENE_FUNCTION_NAME`, `MERGE_QUEUE_FUNCTION_NAME`, `SITE_DEPLOYER_FUNCTION_NAME`; it may put `audit/*` (write-once, no delete; the bucket is versioned), get/put/delete `dedup/*` markers and list with prefix `dedup/` (ADR 5026), send to both queues and invoke hygiene, merge-queue and site-deployer. Function URL (`NONE` auth, with the `InvokeFunctionUrl` permission and an `InvokeFunction` permission limited to function-URL invocations), reserved concurrency 20, 1 MiB body cap, dedup markers under `dedup/` kept as long as `audit/` (1 year), so a captured body cannot be replayed after expiry. Optional `BOT_SENDER_IDS` from `bot_sender_ids`. The URL is **not** an output.
- **`hygiene`**: `shrincs-gate`, Discussion creation through an SQS token bucket (`DISCUSSION_QUEUE_URL`, 6/min, 350/hour).
- **`merge-queue`** and **`reconciler`**: reserved concurrency 1, their own broker only. The reconciler runs every 15 minutes. merge-queue enqueues a PR when the webhook for its passing gate arrives, and scans all open PRs every 5 minutes as the backstop (`merge_queue_schedule`): one GraphQL listing per 50 open PRs, then the per-PR checks only for PRs that listing does not rule out, at most 120 calls per scan (ADR 5034). The scan also asks `hygiene` again (`HYGIENE_FUNCTION_NAME`, `GroupGateViaHygiene`) for the gate of a merge group at the head of the queue that has none after three minutes. The reconciler re-drives missed deliveries through hygiene and keeps `reconciler/checkpoint.json` in the audit bucket (`CHECKPOINT_BUCKET`).
- **`sweeper`** (stale PRs, base deploy): reserved concurrency 1, hourly, `broker-sweeper`, checkpoint `sweeper/state.json` in the audit bucket.
- Env is exactly each function's `REQUIRED_ENV` (`tests/policy/lambda-env.test.ts`); `AWS_REGION` is set by Lambda. Common env: `CONTENT_REPO`, `PLATFORM_REPO`, `TASK_API_BASE` (`https://<canonical hostname>`), `INTERNAL_HMAC_SECRET_ARN`, and `BROKER_FUNCTION_NAME` where a broker exists.

Implements: 03 §2.3 D (Apps, "Where private keys live" steps 1–5, "Webhook flow" steps 1–6), §2.3 E, §3.2 (webhook-ingest, hygiene, merge-queue and brokers rows). Requirements: REQ-751, REQ-1306, REQ-1308, REQ-1309, REQ-577. Threats: T-08, T-09, T-14, T-15, T-31, A-05.

App IDs and installation IDs are not secret; they are root variables (`bot_app_id`, `bot_installation_id`, `orchestrator_*`) filled after the owner registers the Apps.

**Webhook recovery:** the reconciler uses the broker's `next_cursor` to resume truncated listings.
  Each 15-minute run checks new arrivals with a minute of overlap, then resumes the 24-hour backfill.
  `MAX_PAGES` defaults to 160 GitHub pages of 100 deliveries (five pages per broker call). The checkpoint
  retains pending failures across the 50-attempt limit. Watch `deliveries_scanned`, `delivery_scan_truncated`
  and `pending_redeliveries` in `reconciler.done`; persistent truncation can indicate that arrivals outpace scanning.
