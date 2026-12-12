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
  }
}

variable "active_keys" {
  description = "Which app_keys entry each App's alias points at. Flip this to switch the broker alias during rotation."
  type        = map(string)
  default = {
    bot          = "bot-1"
    orchestrator = "orchestrator-1"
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

variable "callers" {
  description = "Caller role ARN for brokers whose caller lives in another module. null when that caller is disabled."
  type = object({
    dispatcher   = optional(string)
    collector    = optional(string)
    orchestrator = optional(string)
    webhost      = optional(string)
    reporter     = optional(string) # API host role (broker-reporter, issues: write)
    deployer     = optional(string)
  })
}

variable "enable_prelaunch_brokers" {
  description = "broker-webhost and broker-deployer exist only pre-launch (C32); deleted at the phase 5b public flip."
  type        = bool
  default     = true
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
  description = "-1 = unreserved."
  type        = number
  default     = -1
}

variable "jobs_queue_arn" {
  type    = string
  default = null
}

variable "jobs_queue_url" {
  type    = string
  default = null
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
  description = "03 §2.3 D webhook flow step 1: for example 20 (account limit 400)."
  type        = number
  default     = 20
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
  type    = string
  default = "rate(15 minutes)"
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

variable "site_deployer_function_name" {
  description = "The site-deployer Lambda (modules/web-host) that webhook-ingest invokes on site-relevant pushes."
  type        = string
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
