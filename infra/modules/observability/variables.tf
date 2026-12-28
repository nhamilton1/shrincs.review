variable "name_prefix" {
  type = string
}

variable "alert_email" {
  description = "SNS email subscription; the owner confirms it (03 §5.1 actions 2 and 12)."
  type        = string
}

variable "secondary_alert_email" {
  description = "Optional out-of-band external alert email (outside @shrincs.review / same-account SES) so alerts still arrive if SES or mail-forwarder is disrupted."
  type        = string
  default     = null
}

variable "lambda_function_names" {
  description = "Functions that get an Errors alarm."
  type        = list(string)
}

variable "webhook_function_name" {
  type = string
}

variable "mirror_webhook_function_name" {
  description = "Optional mirror-webhook Lambda function name; when set, gets a 2-of-3 throttle alarm and bad-signature metric alarm."
  type        = string
  default     = null
}

variable "mirror_webhook_log_group_name" {
  description = "Optional mirror-webhook CloudWatch log group name; defaults to /aws/lambda/<mirror_webhook_function_name>."
  type        = string
  default     = null
}

variable "orchestrator_function_name" {
  description = "null when the orchestrator is not deployed."
  type        = string
  default     = null
}

variable "runner_alarms_enabled" {
  type    = bool
  default = false
}

variable "sqs_queue_names" {
  description = "Queues that get an age-of-oldest-message alarm."
  type        = list(string)
}

variable "sqs_dlq_names" {
  description = "Dead-letter queues that alarm immediately on any visible message."
  type        = list(string)
  default     = []
}

variable "health_check_ids" {
  type = map(string)
}

variable "artifacts_distribution_id" {
  type = string
}

variable "site_distribution_id" {
  description = "CloudFront distribution ID for the main site (cost-flood BytesDownloaded alarm)."
  type        = string
  default     = ""
}

variable "site_bytes_downloaded_per_day" {
  type    = number
  default = 536870912000 # 500 GiB/day
}

variable "max_running_vms" {
  type    = number
  default = 4
}

variable "max_vm_age_minutes" {
  description = "Longest job timeout (90 min) plus margin."
  type        = number
  default     = 105
}

variable "max_orchestrator_passes_per_day" {
  type    = number
  default = 48
}

variable "sqs_max_age_seconds" {
  type    = number
  default = 900
}

variable "logs_ingested_bytes_per_day" {
  type    = number
  default = 5368709120 # 5 GiB/day
}

variable "artifacts_bytes_downloaded_per_day" {
  type    = number
  default = 53687091200 # 50 GiB/day
}

variable "llm_monthly_cap_usd" {
  description = "Combined LLM cap, USD/month (Q-K6; root variable llm_monthly_cap_usd). AWS Budgets sees only the Bedrock share. Alerts only."
  type        = number
  default     = 1000
}

variable "site_deployer_function_name" {
  description = "site-deployer Lambda; its `site-deployer.rejected` log lines feed an alarm."
  type        = string
}

variable "api_log_group_name" {
  description = "API host log group (modules/web-host log_group_name); API worker and shutdown ALERT filters read it."
  type        = string
}

variable "hygiene_function_name" {
  description = "Optional hygiene Lambda function name; when set, alarms on sustained average invocation duration over 120 s."
  type        = string
  default     = null
}

variable "hygiene_dlq_name" {
  description = "Optional name of the hygiene async-failure DLQ; when set, alarms on its hourly inflow (NumberOfMessagesSent)."
  type        = string
  default     = null
}

variable "backups_bucket_name" {
  description = "Optional S3 backups bucket name; when set, alerts on CloudTrail S3 data events (DeleteObject, DeleteObjects, PutObjectRetention, PutObjectLegalHold) targeting the bucket."
  type        = string
  default     = null
}

variable "api_instance_id" {
  description = "EC2 instance ID of the API host (CPU and instance status-check alarms)."
  type        = string
  default     = ""
}

variable "api_volume_id" {
  description = "Root EBS volume ID of the API host (queue-length saturation alarm)."
  type        = string
  default     = ""
}

variable "site_503_error_rate_threshold" {
  description = "CloudFront site distribution 503ErrorRate alarm threshold (percent)."
  type        = number
  default     = 1
}

variable "site_504_error_rate_threshold" {
  description = "CloudFront site distribution 504ErrorRate alarm threshold (percent)."
  type        = number
  default     = 1
}

variable "api_cpu_threshold_percent" {
  description = "Sustained API host CPUUtilization alarm threshold (percent)."
  type        = number
  default     = 85
}

variable "ebs_queue_length_threshold" {
  description = "Sustained API root EBS VolumeQueueLength alarm threshold."
  type        = number
  default     = 5
}
