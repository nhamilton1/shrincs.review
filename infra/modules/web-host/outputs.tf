output "instance_id" {
  value = aws_instance.api.id
}

output "root_volume_id" {
  description = "EBS volume ID of the API host root volume (used by observability EBS alarms)."
  value       = aws_instance.api.root_block_device[0].volume_id
}

output "private_ip" {
  value = aws_instance.api.private_ip
}

output "security_group_id" {
  value = aws_security_group.api.id
}

output "role_arn" {
  description = "API host role: the only caller of broker-webhost."
  value       = aws_iam_role.api.arn
}

output "role_name" {
  description = "API host role name (modules/auto-reviewer attaches its invoke policy to it)."
  value       = aws_iam_role.api.name
}

output "deployer_role_arn" {
  description = "site-deployer role: the only caller of broker-deployer."
  value       = aws_iam_role.deployer.arn
}

output "deployer_function_name" {
  value = aws_lambda_function.deployer.function_name
}

output "distribution_domain" {
  value = aws_cloudfront_distribution.site.domain_name
}

output "distribution_id" {
  value = aws_cloudfront_distribution.site.id
}

output "artifacts_distribution_domain" {
  value = aws_cloudfront_distribution.artifacts.domain_name
}

output "artifacts_distribution_id" {
  value = aws_cloudfront_distribution.artifacts.id
}

output "cloudfront_zone_id" {
  description = "Hosted zone ID for CloudFront alias records (a fixed AWS value)."
  value       = aws_cloudfront_distribution.site.hosted_zone_id
}

output "vpc_origin_id" {
  value = aws_cloudfront_vpc_origin.api.id
}

output "site_bucket" {
  value = aws_s3_bucket.site.bucket
}

output "artifacts_bucket" {
  value = aws_s3_bucket.artifacts.bucket
}

output "artifacts_bucket_arn" {
  value = aws_s3_bucket.artifacts.arn
}

output "backups_bucket" {
  value = aws_s3_bucket.backups.bucket
}

output "log_group_name" {
  value = aws_cloudwatch_log_group.api.name
}

output "host_secret_arns" {
  description = "Empty secret containers; fill with `aws secretsmanager put-secret-value` from the admin box."
  value       = { for k, s in aws_secretsmanager_secret.host : k => s.arn }
}

output "api_env" {
  description = "Rendered /etc/shrincs/api.env (non-secret)."
  value       = local.api_env
}
