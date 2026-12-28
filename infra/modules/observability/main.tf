# observability: alarms, SNS, LLM budget, CloudTrail change alerts.
# 03 §2.3 G (Monitoring, Threat detection), §2.3 H (cost-exhaustion paths), §7.3 mitigation (6).
# Threats T-09, T-10, T-28, T-30, A-10.

terraform {
  required_providers {
    aws = { source = "hashicorp/aws" }
  }
}

locals {
  # ALERT markers emitted by the API host (rust-api/src/api_workers.rs, server.rs, snapshot_service.rs, contentsync.rs, bugreport.rs) -> metric -> alarm.
  # `content-sync-failed` uses a sustained 3-of-6 five-minute window so transient GitHub hiccups do not flap (T-30, #61902).
  api_alerts = {
    "api-worker-failed"        = { metric = "ApiWorkerFailed", evaluation_periods = 1, datapoints_to_alarm = 1 }
    "api-shutdown-failed"      = { metric = "ApiShutdownFailed", evaluation_periods = 1, datapoints_to_alarm = 1 }
    "content-sync-failed"      = { metric = "ContentSyncFailed", evaluation_periods = 6, datapoints_to_alarm = 3 }
    "bug-report-record-failed" = { metric = "BugReportRecordFailed", evaluation_periods = 1, datapoints_to_alarm = 1 }
  }

  # Per-invocation Lambda errors and throttles alarm only when they persist: at least 6 of the last 12 five-minute
  # periods (half an hour). With 1 of 1, single failed items and retried throttles flapped these alarms ALARM/OK up
  # to 100 times in 48 hours, and every flap was an email (2026-12-13..15). A function that keeps failing still alarms
  # within 30 minutes, and stays in ALARM (one email) through short gaps.
  sustained_periods    = 12
  sustained_datapoints = 6

  # Low-frequency scheduled Lambdas cannot produce 6 five-minute error buckets in half an hour: sweeper (hourly),
  # reconciler (15 minutes), broker-sweeper/broker-reconciler (invoked by those) and mirror-sync (15 minutes + 6
  # hours). One failed invocation is a single error bucket, so alarm on the first error bucket over a two-hour
  # window instead of waiting for a sustained pattern that can never occur.
  low_frequency_lambda_suffixes = ["-sweeper", "-reconciler", "-mirror-sync"]
  low_frequency_lambdas = toset([
    for fn in var.lambda_function_names : fn
    if length([for suffix in local.low_frequency_lambda_suffixes : suffix if endswith(fn, suffix)]) > 0
  ])
}

resource "aws_sns_topic" "alerts" {
  name = "${var.name_prefix}-alerts"
}

data "aws_caller_identity" "current" {}

data "aws_region" "current" {}

resource "aws_sns_topic_subscription" "email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

# Optional out-of-band external alert endpoint (outside @shrincs.review / same-account SES) so security
# and outage alerts still arrive if SES quotas or the mail-forwarder path are disrupted (SEC-24).
resource "aws_sns_topic_subscription" "secondary_email" {
  count     = var.secondary_alert_email == null || var.secondary_alert_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.secondary_alert_email
}

resource "aws_sns_topic_policy" "alerts" {
  arn = aws_sns_topic.alerts.arn
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "EventBridge"
        Effect    = "Allow"
        Principal = { Service = "events.amazonaws.com" }
        Action    = "sns:Publish"
        Resource  = aws_sns_topic.alerts.arn
        Condition = {
          StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
        }
      },
      {
        Sid       = "CloudWatch"
        Effect    = "Allow"
        Principal = { Service = "cloudwatch.amazonaws.com" }
        Action    = "sns:Publish"
        Resource  = aws_sns_topic.alerts.arn
        Condition = {
          StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
        }
      },
      {
        Sid       = "BudgetsAlertsOnly"
        Effect    = "Allow"
        Principal = { Service = "budgets.amazonaws.com" }
        Action    = "sns:Publish"
        Resource  = aws_sns_topic.alerts.arn
        Condition = {
          StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
        }
      }
    ]
  })
}

# GuardDuty and IAM Access Analyzer are phase-0 controls in infra/bootstrap (owner decision).

# ---------------------------------------------------------------- Lambda / SQS alarms

resource "aws_cloudwatch_metric_alarm" "lambda_errors" {
  for_each            = toset(var.lambda_function_names)
  alarm_name          = "${each.value}-errors"
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = each.value }
  statistic           = "Sum"
  period              = contains(local.low_frequency_lambdas, each.value) ? 3600 : 300
  evaluation_periods  = contains(local.low_frequency_lambdas, each.value) ? 2 : local.sustained_periods
  datapoints_to_alarm = contains(local.low_frequency_lambdas, each.value) ? 1 : local.sustained_datapoints
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "lambda_throttles" {
  for_each            = toset([for fn in var.lambda_function_names : fn if fn != var.webhook_function_name && fn != var.mirror_webhook_function_name])
  alarm_name          = "${each.value}-throttles"
  namespace           = "AWS/Lambda"
  metric_name         = "Throttles"
  dimensions          = { FunctionName = each.value }
  statistic           = "Sum"
  period              = contains(local.low_frequency_lambdas, each.value) ? 3600 : 300
  evaluation_periods  = contains(local.low_frequency_lambdas, each.value) ? 2 : local.sustained_periods
  datapoints_to_alarm = contains(local.low_frequency_lambdas, each.value) ? 1 : local.sustained_datapoints
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

# Webhook throttling drops GitHub deliveries (GitHub does not auto-redeliver, T-09), so alert faster
# than general Lambda errors: 2 of the last 3 five-minute periods instead of 6 of 12 (SEC-24).
resource "aws_cloudwatch_metric_alarm" "webhook_throttles" {
  alarm_name          = "${var.webhook_function_name}-throttles"
  namespace           = "AWS/Lambda"
  metric_name         = "Throttles"
  dimensions          = { FunctionName = var.webhook_function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 3
  datapoints_to_alarm = 2
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

# Signature failures: a flood or a leaked URL (T-09).
resource "aws_cloudwatch_log_metric_filter" "webhook_bad_signature" {
  name           = "${var.name_prefix}-webhook-bad-signature"
  log_group_name = "/aws/lambda/${var.webhook_function_name}"
  pattern        = "\"bad-signature\"" # outcome string logged by webhook-ingest
  metric_transformation {
    name      = "WebhookBadSignature"
    namespace = "Shrincs/Webhook"
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "webhook_bad_signature" {
  alarm_name          = "${var.name_prefix}-webhook-bad-signature"
  namespace           = "Shrincs/Webhook"
  metric_name         = "WebhookBadSignature"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 10
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

# Mirror webhook throttling drops GitHub deliveries (2-of-3 five-minute periods, matching webhook_throttles).
resource "aws_cloudwatch_metric_alarm" "mirror_webhook_throttles" {
  count               = var.mirror_webhook_function_name == null ? 0 : 1
  alarm_name          = "${var.mirror_webhook_function_name}-throttles"
  namespace           = "AWS/Lambda"
  metric_name         = "Throttles"
  dimensions          = { FunctionName = var.mirror_webhook_function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 3
  datapoints_to_alarm = 2
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_log_metric_filter" "mirror_webhook_bad_signature" {
  count          = var.mirror_webhook_function_name == null ? 0 : 1
  name           = "${var.name_prefix}-mirror-webhook-bad-signature"
  log_group_name = var.mirror_webhook_log_group_name != null ? var.mirror_webhook_log_group_name : "/aws/lambda/${var.mirror_webhook_function_name}"
  pattern        = "\"bad-signature\"" # outcome string logged by mirror-webhook
  metric_transformation {
    name      = "MirrorWebhookBadSignature"
    namespace = "Shrincs/Webhook"
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "mirror_webhook_bad_signature" {
  count               = var.mirror_webhook_function_name == null ? 0 : 1
  alarm_name          = "${var.name_prefix}-mirror-webhook-bad-signature"
  namespace           = "Shrincs/Webhook"
  metric_name         = "MirrorWebhookBadSignature"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 10
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "sqs_age" {
  for_each            = toset(var.sqs_queue_names)
  alarm_name          = "${each.value}-oldest-message-age"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateAgeOfOldestMessage"
  dimensions          = { QueueName = each.value }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = var.sqs_max_age_seconds
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "sqs_dlq" {
  for_each            = toset(var.sqs_dlq_names)
  alarm_name          = "${each.value}-visible-messages"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = each.value }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "orchestrator_passes" {
  count               = var.orchestrator_function_name == null ? 0 : 1
  alarm_name          = "${var.name_prefix}-orchestrator-passes-per-day"
  namespace           = "AWS/Lambda"
  metric_name         = "Invocations"
  dimensions          = { FunctionName = var.orchestrator_function_name }
  statistic           = "Sum"
  period              = 86400
  evaluation_periods  = 1
  threshold           = var.max_orchestrator_passes_per_day
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

# ---------------------------------------------------------------- runner caps (metrics published by the reaper)

resource "aws_cloudwatch_metric_alarm" "running_vms_over_cap" {
  count               = var.runner_alarms_enabled ? 1 : 0
  alarm_name          = "${var.name_prefix}-job-vms-over-cap"
  namespace           = "Shrincs/Runners"
  metric_name         = "RunningVMs" # published by the reaper (interface: Shrincs/Runners RunningVMs)
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 1
  threshold           = var.max_running_vms
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "oldest_vm" {
  count               = var.runner_alarms_enabled ? 1 : 0
  alarm_name          = "${var.name_prefix}-job-vm-too-old"
  namespace           = "Shrincs/Runners"
  metric_name         = "OldestVmAgeMinutes" # published by the reaper
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = var.max_vm_age_minutes
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

# ---------------------------------------------------------------- cost floods without compute (T-30)

resource "aws_cloudwatch_metric_alarm" "logs_ingested" {
  alarm_name          = "${var.name_prefix}-logs-ingested-bytes-per-day"
  namespace           = "AWS/Logs"
  metric_name         = "IncomingBytes"
  statistic           = "Sum"
  period              = 86400
  evaluation_periods  = 1
  threshold           = var.logs_ingested_bytes_per_day
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "artifacts_bytes_out" {
  alarm_name          = "${var.name_prefix}-artifacts-bytes-downloaded-per-day"
  namespace           = "AWS/CloudFront"
  metric_name         = "BytesDownloaded"
  dimensions          = { DistributionId = var.artifacts_distribution_id, Region = "Global" }
  statistic           = "Sum"
  period              = 86400
  evaluation_periods  = 1
  threshold           = var.artifacts_bytes_downloaded_per_day
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "site_bytes_out" {
  count               = var.site_distribution_id == "" ? 0 : 1
  alarm_name          = "${var.name_prefix}-site-bytes-downloaded-per-day"
  namespace           = "AWS/CloudFront"
  metric_name         = "BytesDownloaded"
  dimensions          = { DistributionId = var.site_distribution_id, Region = "Global" }
  statistic           = "Sum"
  period              = 86400
  evaluation_periods  = 1
  threshold           = var.site_bytes_downloaded_per_day
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

# ---------------------------------------------------------------- edge origin 5xx and API host saturation

resource "aws_cloudwatch_metric_alarm" "site_503_error_rate" {
  count               = var.site_distribution_id == "" ? 0 : 1
  alarm_name          = "${var.name_prefix}-site-503-error-rate"
  alarm_description   = "CloudFront site distribution 503ErrorRate > ${var.site_503_error_rate_threshold}% for 3 of 5 minutes."
  namespace           = "AWS/CloudFront"
  metric_name         = "503ErrorRate"
  dimensions          = { DistributionId = var.site_distribution_id, Region = "Global" }
  statistic           = "Average"
  period              = 60
  evaluation_periods  = 5
  datapoints_to_alarm = 3
  threshold           = var.site_503_error_rate_threshold
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "site_504_error_rate" {
  count               = var.site_distribution_id == "" ? 0 : 1
  alarm_name          = "${var.name_prefix}-site-504-error-rate"
  alarm_description   = "CloudFront site distribution 504ErrorRate > ${var.site_504_error_rate_threshold}% for 3 of 5 minutes."
  namespace           = "AWS/CloudFront"
  metric_name         = "504ErrorRate"
  dimensions          = { DistributionId = var.site_distribution_id, Region = "Global" }
  statistic           = "Average"
  period              = 60
  evaluation_periods  = 5
  datapoints_to_alarm = 3
  threshold           = var.site_504_error_rate_threshold
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "api_cpu_high" {
  count               = var.api_instance_id == "" ? 0 : 1
  alarm_name          = "${var.name_prefix}-api-host-cpu-high"
  alarm_description   = "API host EC2 CPUUtilization > ${var.api_cpu_threshold_percent}% for 15 minutes."
  namespace           = "AWS/EC2"
  metric_name         = "CPUUtilization"
  dimensions          = { InstanceId = var.api_instance_id }
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  threshold           = var.api_cpu_threshold_percent
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "api_status_check_instance" {
  count               = var.api_instance_id == "" ? 0 : 1
  alarm_name          = "${var.name_prefix}-api-host-status-check-instance"
  alarm_description   = "API host EC2 StatusCheckFailed_Instance >= 1 for 2 consecutive minutes."
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed_Instance"
  dimensions          = { InstanceId = var.api_instance_id }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "api_ebs_queue_length" {
  count               = var.api_volume_id == "" ? 0 : 1
  alarm_name          = "${var.name_prefix}-api-host-ebs-queue-length"
  alarm_description   = "API host root EBS VolumeQueueLength > ${var.ebs_queue_length_threshold} for 15 minutes."
  namespace           = "AWS/EBS"
  metric_name         = "VolumeQueueLength"
  dimensions          = { VolumeId = var.api_volume_id }
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  threshold           = var.ebs_queue_length_threshold
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

# ---------------------------------------------------------------- health checks

resource "aws_cloudwatch_metric_alarm" "health" {
  for_each            = var.health_check_ids
  alarm_name          = "${var.name_prefix}-healthz-${replace(each.key, ".", "-")}"
  namespace           = "AWS/Route53"
  metric_name         = "HealthCheckStatus"
  dimensions          = { HealthCheckId = each.value }
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 5
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  # ALARM only: an outage of 5 minutes or more. Short failed checks (deploys, restarts) flapped this alarm 31 times in
  # 48 hours, and the OK action doubled the mail. Recovery shows on the alarm itself.
  alarm_actions = [aws_sns_topic.alerts.arn]
}

# ---------------------------------------------------------------- sensitive control-plane changes (CloudTrail)

# Two branches (`$or`): every mutating (`readOnly: false`) non-`Get*` call to IAM, Route 53, Route 53 Domains, CloudTrail and GuardDuty, and only the
# KMS control-plane calls below. KMS data-plane calls (Decrypt, Sign, GenerateDataKey, Encrypt, ...) are not alerts:
# they run on every API request and emailed ops on each one, which used up the SES sandbox quota (200/day) and so
# also stopped real alarms. This matches the rule the operator narrowed by hand on 2026-12-10 (README).
resource "aws_cloudwatch_event_rule" "sensitive_changes" {
  name        = "${var.name_prefix}-sensitive-changes"
  description = "IAM, KMS key policy, Route 53, Route 53 Domains, CloudTrail and GuardDuty changes (03 §2.3 G)"
  event_pattern = jsonencode({
    "detail-type" = ["AWS API Call via CloudTrail"]
    detail = {
      "$or" = [
        {
          eventSource = [
            "iam.amazonaws.com",
            "route53.amazonaws.com",
            "route53domains.amazonaws.com",
            "cloudtrail.amazonaws.com",
            "guardduty.amazonaws.com",
          ]
          eventName = [
            { "anything-but" = { prefix = "Get" } },
          ]
          # Changes only. Read-only calls such as cloudtrail:LookupEvents and iam:List* also reach EventBridge; every
          # CloudTrail search an operator ran was an email per page (856 of 1,481 alert mails, 2026-12-13..15).
          readOnly = [false]
        },
        {
          eventSource = ["kms.amazonaws.com"]
          eventName = [
            "CreateKey",
            "PutKeyPolicy",
            "EnableKey",
            "DisableKey",
            "ScheduleKeyDeletion",
            "CancelKeyDeletion",
            "ImportKeyMaterial",
            "DeleteImportedKeyMaterial",
            "EnableKeyRotation",
            "DisableKeyRotation",
            "RotateKeyOnDemand",
            "CreateGrant",
            "RevokeGrant",
            "CreateAlias",
            "DeleteAlias",
            "UpdateAlias",
            "UpdateKeyDescription",
            "ReplicateKey",
            "UpdatePrimaryRegion",
            "TagResource",
            "UntagResource",
          ]
        },
      ]
    }
  })
}

resource "aws_cloudwatch_event_target" "sensitive_changes" {
  rule = aws_cloudwatch_event_rule.sensitive_changes.name
  arn  = aws_sns_topic.alerts.arn
}

# Threat detection feeds (GuardDuty & Access Analyzer live in bootstrap, alerts route here).
resource "aws_cloudwatch_event_rule" "guardduty_findings" {
  name        = "${var.name_prefix}-guardduty-findings"
  description = "GuardDuty findings of medium severity or higher (>= 4.0)"
  event_pattern = jsonencode({
    source        = ["aws.guardduty"]
    "detail-type" = ["GuardDuty Finding"]
    detail = {
      severity = [{ numeric = [">=", 4] }]
    }
  })
}

resource "aws_cloudwatch_event_target" "guardduty_findings" {
  rule = aws_cloudwatch_event_rule.guardduty_findings.name
  arn  = aws_sns_topic.alerts.arn
}

resource "aws_cloudwatch_event_rule" "access_analyzer_findings" {
  name        = "${var.name_prefix}-access-analyzer-findings"
  description = "Active IAM Access Analyzer external-access findings"
  event_pattern = jsonencode({
    source        = ["aws.access-analyzer"]
    "detail-type" = ["Access Analyzer Finding"]
    detail = {
      status = ["ACTIVE"]
    }
  })
}

resource "aws_cloudwatch_event_target" "access_analyzer_findings" {
  rule = aws_cloudwatch_event_rule.access_analyzer_findings.name
  arn  = aws_sns_topic.alerts.arn
}

# Alert immediately on any read or mutation of the custodial protocol-signing keys in Parameter Store,
# including plural GetParameters (`names`), GetParameterHistory, DeleteParameters, and recursive
# GetParametersByPath from ancestor paths ("/", "/shrincs", "/shrincs/") (SEC-14).
resource "aws_cloudwatch_event_rule" "protocol_signing_access" {
  name        = "${var.name_prefix}-protocol-signing-access"
  description = "Any SSM GetParameter*/PutParameter/DeleteParameter* call touching /shrincs/protocol-signing/* or ancestor paths"
  event_pattern = jsonencode({
    "detail-type" = ["AWS API Call via CloudTrail"]
    detail = {
      eventSource = ["ssm.amazonaws.com"]
      eventName = [
        "GetParameter",
        "GetParameters",
        "GetParametersByPath",
        "GetParameterHistory",
        "PutParameter",
        "DeleteParameter",
        "DeleteParameters",
      ]
      requestParameters = {
        "$or" = [
          { name = [{ prefix = "/shrincs/protocol-signing/" }] },
          { name = ["/shrincs/protocol-signing"] },
          { name = [{ prefix = "arn:aws:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/shrincs/protocol-signing" }] },
          { names = [{ prefix = "/shrincs/protocol-signing/" }] },
          { names = ["/shrincs/protocol-signing"] },
          { names = [{ prefix = "arn:aws:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/shrincs/protocol-signing" }] },
          { path = [{ prefix = "/shrincs/protocol-signing" }] },
          { path = ["/", "/shrincs", "/shrincs/"] },
        ]
      }
    }
  })
}

resource "aws_cloudwatch_event_target" "protocol_signing_access" {
  rule = aws_cloudwatch_event_rule.protocol_signing_access.name
  arn  = aws_sns_topic.alerts.arn
}

# Root account activity and mutating control-plane changes to S3 policies, EventBridge, SNS and Secrets Manager.
resource "aws_cloudwatch_event_rule" "root_and_storage_changes" {
  name        = "${var.name_prefix}-root-and-storage-changes"
  description = "Root identity activity and mutating S3/EventBridge/SNS/SecretsManager security changes"
  event_pattern = jsonencode({
    "detail-type" = ["AWS API Call via CloudTrail", "AWS Console Sign In via CloudTrail"]
    detail = {
      "$or" = [
        {
          userIdentity = { type = ["Root"] }
        },
        {
          eventSource = ["s3.amazonaws.com"]
          readOnly    = [false]
          eventName = [
            "PutBucketPolicy",
            "DeleteBucketPolicy",
            "PutBucketPublicAccessBlock",
            "DeleteBucketPublicAccessBlock",
            "PutAccountPublicAccessBlock",
            "DeleteAccountPublicAccessBlock",
            "PutBucketLifecycle",
            "DeleteBucketLifecycle",
            "PutObjectLockConfiguration",
            "PutBucketVersioning",
            "PutBucketAcl",
            "PutBucketOwnershipControls",
            "DeleteBucket",
          ]
        },
        {
          eventSource = ["events.amazonaws.com"]
          readOnly    = [false]
          eventName   = ["PutRule", "DeleteRule", "DisableRule", "PutTargets", "RemoveTargets", "PutPermission", "DeletePermission"]
        },
        {
          eventSource = ["sns.amazonaws.com"]
          readOnly    = [false]
          eventName   = ["SetTopicAttributes", "SetSubscriptionAttributes", "Subscribe", "Unsubscribe", "DeleteTopic", "AddPermission", "RemovePermission"]
        },
        {
          eventSource = ["secretsmanager.amazonaws.com"]
          readOnly    = [false]
          eventName   = ["PutSecretValue", "UpdateSecret", "DeleteSecret", "PutResourcePolicy", "DeleteResourcePolicy"]
        },
      ]
    }
  })
}

resource "aws_cloudwatch_event_target" "root_and_storage_changes" {
  rule = aws_cloudwatch_event_rule.root_and_storage_changes.name
  arn  = aws_sns_topic.alerts.arn
}

# Mutating control-plane changes on compute exposure, edge, WAF, and interactive host access (SEC-24).
# High-volume operational calls (ssm:SendCommand, lambda:UpdateFunctionCode/Configuration) remain in immutable
# CloudTrail S3 logs but are excluded from per-event SNS email so routine ops/deploys cannot exhaust the
# 200/day SES sandbox quota and silence outage or security alerts.
resource "aws_cloudwatch_event_rule" "compute_edge_changes" {
  name        = "${var.name_prefix}-compute-edge-changes"
  description = "High-signal Lambda exposure, CloudFront, WAFv2, EC2 SG/launch-template, and SSM StartSession calls"
  event_pattern = jsonencode({
    "detail-type" = ["AWS API Call via CloudTrail"]
    detail = {
      "$or" = [
        {
          eventSource = ["lambda.amazonaws.com"]
          readOnly    = [false]
          eventName = [
            "AddPermission",
            "AddPermission20150331v2",
            "CreateFunctionUrlConfig",
            "UpdateFunctionUrlConfig",
          ]
        },
        {
          eventSource = ["cloudfront.amazonaws.com"]
          readOnly    = [false]
          eventName = [
            "UpdateDistribution",
            "UpdateDistribution2020_05_31",
            "UpdateDistributionWithStagingConfig",
            "UpdateFunction",
            "PublishFunction",
            "UpdateResponseHeadersPolicy",
          ]
        },
        {
          eventSource = ["wafv2.amazonaws.com"]
          readOnly    = [false]
          eventName = [
            "UpdateWebACL",
            "DisassociateWebACL",
            "DeleteWebACL",
          ]
        },
        {
          eventSource = ["ec2.amazonaws.com"]
          readOnly    = [false]
          eventName = [
            "AuthorizeSecurityGroupIngress",
            "AuthorizeSecurityGroupEgress",
            "ModifySecurityGroupRules",
            "CreateLaunchTemplateVersion",
            "ModifyLaunchTemplate",
            "ModifyInstanceAttribute",
            "ModifyInstanceMetadataOptions",
            "AssociateIamInstanceProfile",
            "ReplaceIamInstanceProfileAssociation",
            "ModifyVpcEndpoint",
            "CreateRoute",
            "AttachInternetGateway",
            "CreateVpcPeeringConnection",
          ]
        },
        {
          eventSource = ["ssm.amazonaws.com"]
          readOnly    = [false]
          eventName = [
            "StartSession",
          ]
        },
      ]
    }
  })
}

resource "aws_cloudwatch_event_target" "compute_edge_changes" {
  rule = aws_cloudwatch_event_rule.compute_edge_changes.name
  arn  = aws_sns_topic.alerts.arn
}

# Alert-tampering, telemetry-silencing, and DNS-firewall weakening control-plane changes.
# Split into its own EventBridge rule so every rule pattern stays well below EventBridge's 2048-byte limit.
# Excludes PutMetricAlarm/PutCompositeAlarm/PutRetentionPolicy (which fire for every alarm/log-group during
# normal tofu apply runs) while alerting immediately on alarm/log deletion or disabling.
resource "aws_cloudwatch_event_rule" "alert_tampering_changes" {
  name        = "${var.name_prefix}-alert-tampering-changes"
  description = "Destructive CloudWatch alarm/log tampering, Access Analyzer, Budgets, SES receipt rules, and Route 53 DNS Firewall calls"
  event_pattern = jsonencode({
    "detail-type" = ["AWS API Call via CloudTrail"]
    detail = {
      "$or" = [
        {
          eventSource = ["monitoring.amazonaws.com"]
          readOnly    = [false]
          eventName = [
            "DisableAlarmActions",
            "DeleteAlarms",
            "SetAlarmState",
          ]
        },
        {
          eventSource = ["logs.amazonaws.com"]
          readOnly    = [false]
          eventName = [
            "DeleteMetricFilter",
            "PutMetricFilter",
            "DeleteLogGroup",
            "DeleteSubscriptionFilter",
          ]
        },
        {
          eventSource = ["access-analyzer.amazonaws.com"]
          readOnly    = [false]
          eventName = [
            "DeleteAnalyzer",
            "CreateArchiveRule",
            "UpdateArchiveRule",
          ]
        },
        {
          eventSource = ["budgets.amazonaws.com"]
          readOnly    = [false]
          eventName = [
            "DeleteBudget",
            "DeleteBudgetAction",
            "UpdateBudgetAction",
          ]
        },
        {
          eventSource = ["ses.amazonaws.com", "sesv2.amazonaws.com"]
          readOnly    = [false]
          eventName = [
            "CreateReceiptRule",
            "DeleteReceiptRule",
            "DeleteReceiptRuleSet",
            "UpdateReceiptRule",
            "SetActiveReceiptRuleSet",
          ]
        },
        {
          eventSource = ["route53resolver.amazonaws.com"]
          readOnly    = [false]
          eventName = [
            "CreateFirewallRule",
            "DisassociateFirewallRuleGroup",
            "DeleteFirewallRule",
            "UpdateFirewallRule",
            "UpdateFirewallConfig",
            "UpdateFirewallDomains",
            "DeleteFirewallRuleGroup",
          ]
        },
      ]
    }
  })
}

resource "aws_cloudwatch_event_target" "alert_tampering_changes" {
  rule = aws_cloudwatch_event_rule.alert_tampering_changes.name
  arn  = aws_sns_topic.alerts.arn
}

# Alert specifically when PutMetricAlarm or PutCompositeAlarm disables alarm actions (actionsEnabled = false),
# catching silent alarm neutralization without firing on routine deploy-time alarm updates.
resource "aws_cloudwatch_event_rule" "alarm_silencing_changes" {
  name        = "${var.name_prefix}-alarm-silencing-changes"
  description = "CloudWatch PutMetricAlarm/PutCompositeAlarm calls that disable alarm actions"
  event_pattern = jsonencode({
    "detail-type" = ["AWS API Call via CloudTrail"]
    detail = {
      eventSource = ["monitoring.amazonaws.com"]
      readOnly    = [false]
      eventName   = ["PutMetricAlarm", "PutCompositeAlarm"]
      requestParameters = {
        actionsEnabled = [false]
      }
    }
  })
}

resource "aws_cloudwatch_event_target" "alarm_silencing_changes" {
  rule = aws_cloudwatch_event_rule.alarm_silencing_changes.name
  arn  = aws_sns_topic.alerts.arn
}

# CloudTrail S3 data-event alerting for tampering with the backups bucket (object deletion or Object Lock edits).
resource "aws_cloudwatch_event_rule" "backups_object_tampering" {
  count       = var.backups_bucket_name == null || var.backups_bucket_name == "" ? 0 : 1
  name        = "${var.name_prefix}-backups-object-tampering"
  description = "CloudTrail S3 data events deleting objects or modifying Object Lock retention/legal hold on the backups bucket"
  event_pattern = jsonencode({
    source        = ["aws.s3"]
    "detail-type" = ["AWS API Call via CloudTrail"]
    detail = {
      eventSource = ["s3.amazonaws.com"]
      eventName = [
        "DeleteObject",
        "DeleteObjects",
        "PutObjectRetention",
        "PutObjectLegalHold",
      ]
      requestParameters = {
        bucketName = [var.backups_bucket_name]
      }
    }
  })
}

resource "aws_cloudwatch_event_target" "backups_object_tampering" {
  count = var.backups_bucket_name == null || var.backups_bucket_name == "" ? 0 : 1
  rule  = aws_cloudwatch_event_rule.backups_object_tampering[0].name
  arn   = aws_sns_topic.alerts.arn
}

# ---------------------------------------------------------------- LLM (Bedrock share) budget
# Alerts only (ADR 5080): no Budgets action. The orchestrator enforces the same cap in code (ADR 5040).

resource "aws_budgets_budget" "bedrock" {
  name         = "${var.name_prefix}-bedrock"
  budget_type  = "COST"
  limit_amount = tostring(var.llm_monthly_cap_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  cost_filter {
    # Bedrock and Marketplace model SKUs bill under their own service names in Cost Explorer. Keep every Bedrock
    # service string seen in the account (2026-12-01..17 Cost Explorer): the $1,469.28 actual spend spans
    # "Amazon Bedrock", "Amazon Bedrock Service", "Claude Opus 5.5 (Amazon Bedrock Edition)" and
    # "Claude Sonnet 5.5 (Amazon Bedrock Edition)"; lower-volume model SKUs are included so new models are tracked
    # without another budget edit.
    name = "Service"
    values = [
      "Amazon Bedrock",
      "Amazon Bedrock Service",
      "Claude Haiku 5.5 (Amazon Bedrock Edition)",
      "Claude Opus 5.5 (Amazon Bedrock Edition)",
      "Claude Sonnet 5 (Amazon Bedrock Edition)",
      "Claude Sonnet 5.5 (Amazon Bedrock Edition)",
      "OpenAI GPT-6 Luna (Amazon Bedrock Edition)",
      "OpenAI GPT-6.1 Terra (Amazon Bedrock Edition)",
      "OpenAI GPT-6.2 Astra (Amazon Bedrock Edition)",
      "OpenAI GPT-6.2 Sol (Amazon Bedrock Edition)",
      "OpenAI GPT-6.3 Astra (Amazon Bedrock Edition)",
    ]
  }

  notification {
    comparison_operator       = "GREATER_THAN"
    threshold                 = 50
    threshold_type            = "PERCENTAGE"
    notification_type         = "ACTUAL"
    subscriber_sns_topic_arns = [aws_sns_topic.alerts.arn]
  }

  notification {
    comparison_operator       = "GREATER_THAN"
    threshold                 = 80
    threshold_type            = "PERCENTAGE"
    notification_type         = "ACTUAL"
    subscriber_sns_topic_arns = [aws_sns_topic.alerts.arn]
  }

  notification {
    comparison_operator       = "GREATER_THAN"
    threshold                 = 100
    threshold_type            = "PERCENTAGE"
    notification_type         = "ACTUAL"
    subscriber_sns_topic_arns = [aws_sns_topic.alerts.arn]
  }

  notification {
    comparison_operator       = "GREATER_THAN"
    threshold                 = 100
    threshold_type            = "PERCENTAGE"
    notification_type         = "FORECASTED"
    subscriber_sns_topic_arns = [aws_sns_topic.alerts.arn]
  }
}

# AWS Cost Anomaly Detection: daily alerts when any service jumps by $50 or more against its own baseline.
# Uses an EMAIL subscriber directly so the SNS topic policy needs no Cost Anomaly Detection principal.
resource "aws_ce_anomaly_monitor" "services" {
  name              = "${var.name_prefix}-services"
  monitor_type      = "DIMENSIONAL"
  monitor_dimension = "SERVICE"
}

resource "aws_ce_anomaly_subscription" "daily" {
  name             = "${var.name_prefix}-daily-anomalies"
  frequency        = "DAILY"
  monitor_arn_list = [aws_ce_anomaly_monitor.services.arn]

  subscriber {
    type    = "EMAIL"
    address = var.alert_email
  }

  threshold_expression {
    dimension {
      key           = "ANOMALY_TOTAL_IMPACT_ABSOLUTE"
      match_options = ["GREATER_THAN_OR_EQUAL"]
      values        = ["50"]
    }
  }
}

# A rejected site release (attestation, progression or unpack failure) more than 3 times in an hour.
resource "aws_cloudwatch_log_metric_filter" "site_deployer_rejected" {
  name           = "${var.name_prefix}-site-deployer-rejected"
  log_group_name = "/aws/lambda/${var.site_deployer_function_name}"
  pattern        = "{ $.msg = \"site-deployer.rejected\" }" # exactly one line per rejection
  metric_transformation {
    name      = "SiteDeployerRejected"
    namespace = "Shrincs/Site"
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "site_deployer_rejected" {
  alarm_name          = "${var.name_prefix}-site-deployer-rejected"
  namespace           = "Shrincs/Site"
  metric_name         = "SiteDeployerRejected"
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 1
  threshold           = 3
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

# ---------------------------------------------------------------- API host worker / shutdown alerts

resource "aws_cloudwatch_log_metric_filter" "api_alert" {
  for_each       = local.api_alerts
  name           = "${var.name_prefix}-${each.key}"
  log_group_name = var.api_log_group_name
  pattern        = "\"ALERT ${each.key}\""
  metric_transformation {
    name      = each.value.metric
    namespace = "Shrincs/Api"
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "api_alert" {
  for_each            = local.api_alerts
  alarm_name          = "${var.name_prefix}-${each.key}"
  alarm_description   = "ALERT ${each.key} logged by the API host."
  namespace           = "Shrincs/Api"
  metric_name         = each.value.metric
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = each.value.evaluation_periods
  datapoints_to_alarm = each.value.datapoints_to_alarm
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

# Hygiene is the most expensive Lambda (10 GB x long runtimes): alert when its average invocation duration
# stays above 120 s for 6 of the last 12 five-minute periods, catching performance regressions early.
resource "aws_cloudwatch_metric_alarm" "hygiene_duration" {
  count               = var.hygiene_function_name == null || var.hygiene_function_name == "" ? 0 : 1
  alarm_name          = "${var.name_prefix}-hygiene-duration"
  alarm_description   = "hygiene average Duration > 120 s over 6 of 12 five-minute periods."
  namespace           = "AWS/Lambda"
  metric_name         = "Duration"
  dimensions          = { FunctionName = var.hygiene_function_name }
  statistic           = "Average"
  period              = 300
  evaluation_periods  = local.sustained_periods
  datapoints_to_alarm = local.sustained_datapoints
  threshold           = 120000
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

# Hygiene is invoked asynchronously: Lambda queues the event and drops it after 6 h. A growing queue (the 12-26
# spiral) shows up first as AsyncEventAge. Normal maximum is <= 263 s, so 10 min for two straight five-minute
# periods means the backlog is building, hours before events start to drop.
resource "aws_cloudwatch_metric_alarm" "hygiene_async_event_age" {
  count               = var.hygiene_function_name == null || var.hygiene_function_name == "" ? 0 : 1
  alarm_name          = "${var.name_prefix}-hygiene-async-event-age"
  alarm_description   = "hygiene maximum AsyncEventAge >= 10 min for 2 of 2 five-minute periods: async backlog is building (events drop at 6 h)."
  namespace           = "AWS/Lambda"
  metric_name         = "AsyncEventAge"
  dimensions          = { FunctionName = var.hygiene_function_name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 2
  datapoints_to_alarm = 2
  threshold           = 600000
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

# The visible-messages DLQ alarm (sqs_dlq, >= 1) stays in ALARM once anything lands and the queue isn't drained,
# so it can't signal new drops. Alarm on the hourly inflow instead: about 10/h is the steady trickle; the 12-26
# spiral peaked at 1,679/h.
resource "aws_cloudwatch_metric_alarm" "hygiene_dlq_inflow" {
  count               = var.hygiene_dlq_name == null || var.hygiene_dlq_name == "" ? 0 : 1
  alarm_name          = "${var.name_prefix}-hygiene-dlq-inflow"
  alarm_description   = "hygiene async-failure DLQ received >= 60 messages in an hour (steady trickle is about 10/h)."
  namespace           = "AWS/SQS"
  metric_name         = "NumberOfMessagesSent"
  dimensions          = { QueueName = var.hygiene_dlq_name }
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 1
  threshold           = 60
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}
