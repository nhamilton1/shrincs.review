output "state_bucket" {
  value = aws_s3_bucket.state.bucket
}

output "state_kms_key_arn" {
  value = aws_kms_key.state.arn
}

output "trail_bucket" {
  value = aws_s3_bucket.trail.bucket
}

output "bedrock_logs_bucket" {
  value = aws_s3_bucket.bedrock_logs.bucket
}

output "admin_box_phase1_policy_arn" {
  value = aws_iam_policy.admin_box_phase1.arn
}

output "guardduty_detector_id" {
  value = aws_guardduty_detector.this.id
}

output "access_analyzer_arn" {
  value = aws_accessanalyzer_analyzer.account.arn
}
