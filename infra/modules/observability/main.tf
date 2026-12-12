# observability: alarms, SNS, LLM budget, CloudTrail change alerts.
# 03 §2.3 G (Monitoring, Threat detection), §2.3 H (cost-exhaustion paths), §7.3 mitigation (6).
# Threats T-09, T-10, T-28, T-30, A-10.

terraform {
  required_providers {
    aws = { source = "hashicorp/aws" }
  }
}

resource "aws_sns_topic" "alerts" {
  name = "${var.name_prefix}-alerts"
}

resource "aws_sns_topic_subscription" "email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

resource "aws_sns_topic_policy" "alerts" {
  arn = aws_sns_topic.alerts.arn
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid = "EventBridge", Effect = "Allow", Principal = { Service = "events.amazonaws.com" }, Action = "sns:Publish", Resource = aws_sns_topic.alerts.arn },
      { Sid = "CloudWatch", Effect = "Allow", Principal = { Service = "cloudwatch.amazonaws.com" }, Action = "sns:Publish", Resource = aws_sns_topic.alerts.arn }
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
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "webhook_throttles" {
  alarm_name          = "${var.webhook_function_name}-throttles"
  namespace           = "AWS/Lambda"
  metric_name         = "Throttles"
  dimensions          = { FunctionName = var.webhook_function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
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

# ---------------------------------------------------------------- health checks

resource "aws_cloudwatch_metric_alarm" "health" {
  for_each            = var.health_check_ids
  alarm_name          = "${var.name_prefix}-healthz-${replace(each.key, ".", "-")}"
  namespace           = "AWS/Route53"
  metric_name         = "HealthCheckStatus"
  dimensions          = { HealthCheckId = each.value }
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

# ---------------------------------------------------------------- sensitive control-plane changes (CloudTrail)

# Two branches (`$or`): every non-`Get*` call to IAM, Route 53, Route 53 Domains, CloudTrail and GuardDuty, and only the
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

# ---------------------------------------------------------------- LLM (Bedrock share) budget
# Alerts only (ADR 5080): no Budgets action. The orchestrator enforces the same cap in code (ADR 5040).

resource "aws_budgets_budget" "bedrock" {
  name         = "${var.name_prefix}-bedrock"
  budget_type  = "COST"
  limit_amount = tostring(var.llm_monthly_cap_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  cost_filter {
    # Marketplace bills the configured Opus model under its own service name in Cost Explorer.
    name   = "Service"
    values = ["Amazon Bedrock", "Claude Opus 5.5 (Amazon Bedrock Edition)"]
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
    notification_type         = "FORECASTED"
    subscriber_sns_topic_arns = [aws_sns_topic.alerts.arn]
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
