variable "name_prefix" {
  type = string
}

variable "region" {
  type    = string
  default = "us-east-1"
}

variable "content_repo" {
  description = "owner/name of the content repo (03 §2.3 D: CONTENT_REPO)."
  type        = string
}

variable "platform_repo" {
  description = "owner/name of the platform repo (03 §2.3 D: PLATFORM_REPO)."
  type        = string
}

variable "task_api_base" {
  description = "https origin of the Task API, reached through CloudFront (https://<canonical hostname>)."
  type        = string
}

variable "lambda_dist_dir" {
  description = "Directory holding <name>.zip for each Lambda (relative to the root module directory)."
  type        = string
}

variable "app_keys" {
  description = "KMS keys for imported GitHub App private keys (RSA_2048, SIGN_VERIFY, no key material in IaC). Add a new entry to rotate (03 §2.3 D step 5)."
  type        = map(object({ app = string }))
  default = {
    "bot-1"          = { app = "bot" }
    "orchestrator-1" = { app = "orchestrator" }
    "queue-1"        = { app = "queue" }
  }
}

variable "active_keys" {
  description = "Which app_keys entry each App's alias points at. Flip this to switch the broker alias during rotation."
  type        = map(string)
  default = {
    bot          = "bot-1"
    orchestrator = "orchestrator-1"
    queue        = "queue-1"
  }
}

variable "bot_app_id" {
  description = "shrincs-review-bot App ID (not secret; known after registration)."
  type        = string
  default     = ""
}

variable "bot_installation_id" {
  description = "Installation ID of shrincs-review-bot on the org (not secret)."
  type        = string
  default     = ""
}

variable "orchestrator_app_id" {
  type    = string
  default = ""
}

variable "orchestrator_installation_id" {
  type    = string
  default = ""
}

variable "queue_app_id" {
  description = "shrincs-review-queue App ID (not secret). Empty keeps the merge-queue broker on the bot App."
  type        = string
  default     = ""
}

variable "queue_installation_id" {
  description = "Installation ID of shrincs-review-queue on the org (not secret)."
  type        = string
  default     = ""
}

variable "reader_apps" {
  description = "Extra read-only GitHub Apps the gate reads with, each with its own hourly limit: name (letters and digits) => App ID and installation ID (not secret). Each gets a KMS key <name>-1 (import the private key, key-rotation runbook) and a broker hygiene-read-<name> with contents and pull requests read."
  type        = map(object({ app_id = string, installation_id = string }))
  default     = {}
}

variable "callers" {
  description = "Caller role ARN for brokers whose caller lives in another module. null when that caller is disabled."
  type = object({
    dispatcher   = optional(string)
    collector    = optional(string)
    orchestrator = optional(string)
    webhost      = optional(string)
    reporter     = optional(string) # API host role (broker-reporter, issues: write)
    deployer     = optional(string)
    train        = optional(string) # merge-train host role (broker-train, ADR 5098)
  })
}

variable "enable_prelaunch_brokers" {
  description = "broker-webhost and broker-deployer exist only pre-launch (C32); deleted at the phase 5b public flip."
  type        = bool
  default     = true
}

variable "enable_deployer_broker" {
  description = "Keeps broker-deployer (contents:read) after the public flip, so the site-deployer reads GitHub with an installation token instead of anonymously (60 calls an hour per IP address, shared with other AWS tenants). Owner decision 2026-12-12."
  type        = bool
  default     = false
}

variable "enable_runner_fleet" {
  description = "Creates broker-dispatcher and broker-collector."
  type        = bool
  default     = false
}

variable "verify_merge_group_ci" {
  description = "ADR 0036: enable merge group CI verification and grant hygiene read access to Actions runs."
  type        = bool
  default     = false
}

variable "enable_hygiene_org_blocking" {
  description = "Opt-in: grant broker-hygiene organization_user_blocking:write so spam-guard can org-block untrusted malware accounts."
  type        = bool
  default     = false
}

variable "enable_merge_train" {
  description = "Creates broker-train for the merge-train host and the train App's KMS key (ADR 5098)."
  type        = bool
  default     = false
}

variable "merge_train_mode" {
  description = "dry-run: broker-train mints read-only tokens (contents, pull_requests, checks, merge_queues). live: contents and pull_requests write (ADR 5098)."
  type        = string
  default     = "dry-run"
  validation {
    condition     = contains(["dry-run", "live"], var.merge_train_mode)
    error_message = "merge_train_mode is dry-run or live."
  }
}

variable "merge_train_app" {
  description = "Which App broker-train mints from: train (shrincs-review-train) or queue (shrincs-review-queue, for the first run; owner decision 2026-12-14)."
  type        = string
  default     = "train"
  validation {
    condition     = contains(["train", "queue"], var.merge_train_app)
    error_message = "merge_train_app is train or queue."
  }
}

variable "merge_train_handoff" {
  description = "ADR 5098: the merge-queue Lambda leaves record-only PRs to the merge train (HAND_OFF_RECORDS_TO_TRAIN). The owner's cutover step."
  type        = bool
  default     = false
}

variable "train_app_id" {
  description = "Merge-train App ID (not secret). Required while enable_merge_train is true, in dry-run too."
  type        = string
  default     = ""
}

variable "train_installation_id" {
  description = "Installation ID of the merge-train App (not secret)."
  type        = string
  default     = ""
}

variable "enable_orchestrator" {
  description = "Creates broker-orchestrator."
  type        = bool
  default     = false
}

variable "token_cache_seconds" {
  description = "In-memory installation-token cache (03 §2.3 D step 3: 50 minutes)."
  type        = number
  default     = 3000
}

variable "broker_reserved_concurrency" {
  description = "Default dedicated reserved concurrency for each GitHub App token broker not listed in broker_reserved_concurrency_overrides (prevents unreserved-pool deadlock)."
  type        = number
  default     = 2
  validation {
    condition     = var.broker_reserved_concurrency == -1 || var.broker_reserved_concurrency >= 1
    error_message = "broker_reserved_concurrency must be -1 (unreserved) or at least 1."
  }
}

variable "broker_reserved_concurrency_overrides" {
  description = "Per-broker dedicated reserved concurrency overrides for high-throughput or critical callers. hygiene-read applies to each reader App's broker as well."
  type        = map(number)
  default = {
    hygiene         = 10
    merge           = 5
    "hygiene-read"  = 10
    collector       = 5
    reporter        = 3
    train           = 2
    "train-verdict" = 8
  }
  validation {
    condition     = alltrue([for v in values(var.broker_reserved_concurrency_overrides) : v >= 1])
    error_message = "Every broker_reserved_concurrency_overrides value must be at least 1."
  }
}

variable "jobs_queue_arn" {
  type    = string
  default = null
}

variable "jobs_queue_url" {
  type    = string
  default = null
}

variable "train_events_queue_arn" {
  description = "Merge-train events queue (ADR 5098). null = no train: webhook-ingest gets TRAIN_QUEUE_URL = \"disabled\"."
  type        = string
  default     = null
}

variable "train_events_queue_url" {
  description = "URL of the merge-train events queue, or null."
  type        = string
  default     = null
}

variable "orchestrator_events_queue_arn" {
  type    = string
  default = null
}

variable "orchestrator_events_queue_url" {
  type    = string
  default = null
}

variable "webhook_reserved_concurrency" {
  description = "03 §2.3 D webhook flow step 1 (raised from 100 to 110 while preserving >=188 unreserved for hygiene; account limit 400)."
  type        = number
  default     = 110
}

variable "hygiene_reserved_concurrency" {
  description = "Reserved concurrency of the hygiene Lambda, which is also its cap; -1 = unreserved. Capped at 20 on 2026-12-25 for cost: most of hygiene's GB-seconds are 200-400 s base-archive loads at 10 GB, and each extra warm instance adds its own loads. Raised to 50 on 2026-12-27 once warm instances stopped dying of Runtime.OutOfMemory (they now reuse their base for 10-20 runs): at 20 slots hygiene ran 1,100-1,750 times an hour against 2,000-3,000 events, its asynchronous events waited 142-160 minutes on average (AsyncEventAge), 600-1,300 an hour expired at the 6-hour limit, and merge-group gates arrived after GitHub's queue had timed them out. 50 leaves 108 of the account's 400 unreserved, above Lambda's floor of 100. Lower it again once the backlog has drained if cost matters more than gate latency."
  type        = number
  default     = 50
  validation {
    condition     = var.hygiene_reserved_concurrency == -1 || var.hygiene_reserved_concurrency >= 10
    error_message = "hygiene_reserved_concurrency must be -1 (unreserved) or at least 10."
  }
}

variable "hygiene_base_snapshot_mode" {
  description = "Prebuilt base snapshots in hygiene (infra/lambdas/hygiene/base-snapshots.ts): off (default), shadow (sampled restores compared with the stored digest, then dropped; the gate still builds) or enforce (restore instead of building the base). Set only when not off."
  type        = string
  default     = "off"
  validation {
    condition     = contains(["off", "shadow", "enforce"], var.hygiene_base_snapshot_mode)
    error_message = "hygiene_base_snapshot_mode must be off, shadow or enforce."
  }
}

variable "hygiene_base_snapshot_write" {
  description = "Whether hygiene stores snapshots of the bases it builds in full (HYGIENE_BASE_SNAPSHOT_WRITE): a PR run that built one sends hygiene an async request after its gate result is posted, and that dedicated writer invocation builds the base again and stores it. Also grants hygiene lambda:InvokeFunction on itself. Off by default."
  type        = bool
  default     = false
}

variable "hygiene_base_snapshot_shadow_sample" {
  description = "Share of cold or reloading hygiene runs that restore a snapshot in shadow mode (0-1). The Lambda's own default (0.1) applies while this is null."
  type        = number
  default     = null
  validation {
    condition     = var.hygiene_base_snapshot_shadow_sample == null || (var.hygiene_base_snapshot_shadow_sample >= 0 && var.hygiene_base_snapshot_shadow_sample <= 1)
    error_message = "hygiene_base_snapshot_shadow_sample must be between 0 and 1."
  }
}

variable "hygiene_base_snapshot_write_max_rss_mb" {
  description = "RSS limit in MB, after a full collection, for a base snapshot write inside a PR run, used only when hygiene cannot invoke a dedicated writer (the writer has its own limits, WRITER_LIMITS in base-snapshots.ts). The Lambda's own default (5500) applies while this is null; a write costs about 1.0-1.9 GB on real data, so stay at or below 8000 of the 10240 MB."
  type        = number
  default     = null
  validation {
    condition     = var.hygiene_base_snapshot_write_max_rss_mb == null || (var.hygiene_base_snapshot_write_max_rss_mb >= 0 && var.hygiene_base_snapshot_write_max_rss_mb <= 8000 && floor(var.hygiene_base_snapshot_write_max_rss_mb) == var.hygiene_base_snapshot_write_max_rss_mb)
    error_message = "hygiene_base_snapshot_write_max_rss_mb must be a whole number from 0 to 8000."
  }
}

variable "hygiene_malloc_arena_max" {
  description = "Hygiene only: glibc MALLOC_ARENA_MAX (malloc arenas; the default is 8 per CPU). Null (default): not set. On 2027-01-01 a hygiene writer held 10,052 MB RSS with a 6,937 MB JavaScript heap and 5 MB external memory; fewer arenas can return more freed native memory. Whole number from 1 to 64."
  type        = number
  default     = null
  validation {
    condition     = var.hygiene_malloc_arena_max == null || (var.hygiene_malloc_arena_max >= 1 && var.hygiene_malloc_arena_max <= 64 && floor(var.hygiene_malloc_arena_max) == var.hygiene_malloc_arena_max)
    error_message = "hygiene_malloc_arena_max must be a whole number from 1 to 64."
  }
}

variable "hygiene_malloc_trim_threshold_bytes" {
  description = "Hygiene only: glibc MALLOC_TRIM_THRESHOLD_ in bytes (free() returns memory at the top of the heap to the OS above this; setting it also stops glibc raising the mmap threshold). Null (default): not set. Whole number from 0 to 1073741824."
  type        = number
  default     = null
  validation {
    condition     = var.hygiene_malloc_trim_threshold_bytes == null || (var.hygiene_malloc_trim_threshold_bytes >= 0 && var.hygiene_malloc_trim_threshold_bytes <= 1073741824 && floor(var.hygiene_malloc_trim_threshold_bytes) == var.hygiene_malloc_trim_threshold_bytes)
    error_message = "hygiene_malloc_trim_threshold_bytes must be a whole number from 0 to 1073741824."
  }
}

variable "merge_queue_reserved_concurrency" {
  description = "Reserved concurrency for merge-queue webhook enqueueing and scheduled scans (raised from 1 to 10 to prevent webhook throttling)."
  type        = number
  default     = 10
}

variable "webhook_max_body_bytes" {
  description = "Reject bodies over 1 MiB before any other work (03 §2.3 D)."
  type        = number
  default     = 1048576
}

variable "discussion_rate_per_minute" {
  description = "Outbound Discussion creation token bucket (03 §2.3 D step 3)."
  type        = number
  default     = 6
}

variable "discussion_rate_per_hour" {
  type    = number
  default = 350
}

variable "merge_queue_schedule" {
  description = "Backstop scan of open PRs; a passing gate enqueues its PR by webhook (ADR 5034). Keep SCAN_INTERVAL_MS in infra/lambdas/merge-queue/handler.ts equal to it."
  type        = string
  default     = "rate(5 minutes)"
}

variable "reconciler_schedule" {
  type    = string
  default = "rate(15 minutes)"
}

variable "audit_retention_days" {
  description = "Webhook audit payloads kept 1 year (03 §6 Q-I13)."
  type        = number
  default     = 365
}

variable "bot_sender_logins" {
  description = "Self-triggered label events from these senders are dropped early (03 §2.3 D step 2)."
  type        = list(string)
  default     = ["shrincs-review-bot[bot]", "shrincs-review-orchestrator[bot]"]
}

variable "lambda_log_retention_days" {
  type    = number
  default = 30
}

variable "sweeper_schedule" {
  description = "Stale-PR sweeper schedule (03 §3.2)."
  type        = string
  default     = "rate(1 hour)"
}

variable "train_verdict_memory_mb" {
  description = "Memory (MB) of the isolated read-only train-verdict Lambda. 1536 MB covers the observed 406 MB p50 / 880 MB max I/O-bound runtime (down from hygiene's 10240 MB)."
  type        = number
  default     = 1536
  validation {
    condition     = var.train_verdict_memory_mb >= 1024 && var.train_verdict_memory_mb <= 10240
    error_message = "train_verdict_memory_mb must be between 1024 and 10240 MB."
  }
}

variable "train_verdict_reserved_concurrency" {
  description = "Reserved concurrency of the train-verdict Lambda. The train invokes it 4 chunks at a time (VERDICT_CONCURRENCY); without a reservation it shared the account's unreserved pool with hygiene and was throttled while hygiene re-gated a backlog, and a cycle pushed nothing (2026-12-24). -1: unreserved."
  type        = number
  default     = 8
  validation {
    condition     = var.train_verdict_reserved_concurrency == -1 || (var.train_verdict_reserved_concurrency >= 4 && var.train_verdict_reserved_concurrency <= 50)
    error_message = "train_verdict_reserved_concurrency must be -1 or between 4 and 50."
  }
}

variable "site_deployer_function_name" {
  description = "The site-deployer Lambda (modules/web-host) that webhook-ingest invokes on site-relevant pushes."
  type        = string
}

variable "orchestrator_bot_user_id" {
  description = "GitHub user ID of the orchestrator App bot. Empty blocks orchestrator proposals."
  type        = string
  default     = ""
  nullable    = false
  validation {
    condition     = can(regex("^([1-9][0-9]*)?$", var.orchestrator_bot_user_id))
    error_message = "Expected a positive decimal GitHub user ID or an empty string."
  }
}

variable "pr_broker_bot_user_ids" {
  description = "Numeric GitHub user IDs of the bots that open pull requests for contributors (POST /api/v1/pulls). Only their fork PRs are credited to the fork's owner; an empty list credits them to the bot."
  type        = list(string)
  default     = ["367481114"] # shrincs-review-bot[bot]
  validation {
    condition     = alltrue([for id in var.pr_broker_bot_user_ids : can(regex("^[1-9][0-9]*$", id))])
    error_message = "Each entry must be a positive decimal GitHub user ID."
  }
}

variable "bot_sender_ids" {
  description = "Numeric GitHub user IDs of the bot accounts (webhook-ingest BOT_SENDER_IDS); empty leaves it unset."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for i in var.bot_sender_ids : can(regex("^[0-9]+$", i))])
    error_message = "bot_sender_ids must be numeric user IDs."
  }
}
