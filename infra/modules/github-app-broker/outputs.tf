output "broker_function_names" {
  description = "Deterministic broker name per possible caller (the function exists only when its caller is enabled)."
  value = { for k in ["hygiene", "merge", "reconciler", "sweeper", "dispatcher", "collector", "webhost", "deployer", "reporter", "orchestrator", "train"] :
    k => "${var.name_prefix}-broker-${k}"
  }
}

output "brokers" {
  description = "Deployed brokers: name => fixed scope."
  value       = { for k, b in local.brokers : aws_lambda_function.broker[k].function_name => b.permissions }
}

output "app_key_aliases" {
  value = { for k, a in aws_kms_alias.app : k => a.name }
}

output "app_key_ids" {
  description = "Key IDs for `aws kms get-parameters-for-import` during the key import (runbook key-rotation.md)."
  value       = { for k, key in aws_kms_external_key.app : k => key.id }
}

output "webhook_secret_arn" {
  value = aws_secretsmanager_secret.webhook.arn
}

output "internal_hmac_secret_arn" {
  value = aws_secretsmanager_secret.internal_hmac.arn
}

output "internal_hmac_llm_secret_arn" {
  value = aws_secretsmanager_secret.internal_hmac_llm.arn
}

output "internal_hmac_mirror_secret_arn" {
  value = aws_secretsmanager_secret.internal_hmac_mirror.arn
}

output "function_names" {
  value = { for k, f in aws_lambda_function.fn : k => f.function_name }
}

output "all_function_names" {
  description = "Every Lambda in this module (for the error alarms)."
  value = concat(
    [for f in aws_lambda_function.fn : f.function_name],
    [for f in aws_lambda_function.train_verdict : f.function_name],
    [for f in aws_lambda_function.broker : f.function_name],
  )
}

output "dlq_names" {
  description = "Async on-failure queues for hygiene and merge-queue (alarmed by observability on any visible message)."
  value       = [for q in aws_sqs_queue.async_failures : q.name]
}

output "audit_bucket" {
  value = aws_s3_bucket.audit.bucket
}

# The webhook-ingest function URL is intentionally not an output (03 §2.3 D step 1).
