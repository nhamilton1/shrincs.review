# web-host: component A. CloudFront + ACM + S3 edge, the private API host behind a CloudFront VPC origin,
# and the site-deployer Lambda.
# 03 §2.3 A, §2.3 G, §3.2 (web host row). REQ-1306, REQ-1321, REQ-1303. Threats T-02..T-07, T-25, T-28.
# The host holds no AWS power and no GitHub write power (03 §2.1 principle 2). ADR 5001.

terraform {
  required_providers {
    aws = { source = "hashicorp/aws" }
  }
}

data "aws_caller_identity" "current" {}

locals {
  account_id = data.aws_caller_identity.current.account_id
  buckets    = var.bucket_names
  canonical  = var.site_hostnames[0]
  # 03 §2.3 A: dynamic routes go to the API host. /findings/FND-* is a fallback (origin group, below).
  # Exact unauthenticated public GET routes that return `Cache-Control: public, max-age=...` with no query/auth
  # variance are edge-cached by CloudFront to collapse concurrent fetches.
  public_cached_api_paths = [
    "/api/v1/snapshot",
    "/api/v1/snapshot/site",
    "/api/v1/status",
    "/api/v1/queue",
    "/api/v1/board",
    "/api/v1/leaderboards",
    "/api/v1/leaderboards/*",
    "/api/v1/designations",
    "/api/v1/guardrails",
  ]
  # Large payloads: /api/v1/snapshot (~20 MB gzipped, ~213 MB raw), /api/v1/snapshot/site (compact site view),
  # /api/v1/board (~8 MB raw) and /api/v1/designations (~10 MB raw). Pinned to a 60s edge TTL so the origin's 30s
  # stale-rebuild floor and the 15s in-process cache for board/designations do not pull them from the API every few seconds.
  public_large_api_paths = [
    "/api/v1/snapshot",
    "/api/v1/snapshot/site",
    "/api/v1/board",
    "/api/v1/designations",
  ]
  api_paths = ["/api/*", "/auth/*", "/internal/*", "/healthz"]
  # 03 §2.3 A: content security policy for the site. The browser fetches same-origin data only.
  site_csp           = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  permissions_policy = "camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()"

  lambda_arn          = "arn:aws:lambda:${var.region}:${local.account_id}:function"
  deployer_fn         = "${var.name_prefix}-site-deployer"
  deployer_zip        = "${var.lambda_dist_dir}/site-deployer.zip"
  broker_webhost_arn  = var.enable_prelaunch_brokers ? "${local.lambda_arn}:${var.broker_webhost_function_name}" : null
  broker_deployer_arn = var.enable_prelaunch_brokers || var.enable_deployer_broker ? "${local.lambda_arn}:${var.broker_deployer_function_name}" : null
  broker_reporter_arn = "${local.lambda_arn}:${var.broker_reporter_function_name}"

  # NO_PROXY must contain IMDS and the S3 gateway endpoint names (infra/host/install.sh checks it).
  # The global S3 names too: Litestream 0.3 (SDK Go v1) may address s3.amazonaws.com; with
  # AWS_S3_US_EAST_1_REGIONAL_ENDPOINT=regional it uses the regional name served by the gateway endpoint.
  no_proxy = join(",", ["169.254.169.254", "169.254.169.123", "localhost", "127.0.0.1", ".s3.${var.region}.amazonaws.com", "s3.${var.region}.amazonaws.com", "s3.amazonaws.com", ".s3.amazonaws.com", "dynamodb.${var.region}.amazonaws.com"])

  # The API host's own secrets (empty containers). The core INTERNAL_HMAC_KEY (plus optional LLM/Mirror tier
  # HMAC keys) come from modules/github-app-broker.
  host_secrets = {
    github-client-secret = "Client secret of the shrincs-review-login GitHub App (identity only)."
    address-hash-key     = "Keyed-hash key for sign-in source addresses (01 REQ-1318)."
    bot-request-key      = "Key for bot-originated requests to the Task API."
  }
  extra_hmac_secret_arns = [
    for a in [var.internal_hmac_llm_secret_arn, var.internal_hmac_mirror_secret_arn] : a
    if a != null && a != ""
  ]
  secret_arns = merge(
    {
      GITHUB_CLIENT_SECRET = aws_secretsmanager_secret.host["github-client-secret"].arn
      INTERNAL_HMAC_KEY    = var.internal_hmac_secret_arn
      ADDRESS_HASH_KEY     = aws_secretsmanager_secret.host["address-hash-key"].arn
      BOT_REQUEST_KEY      = aws_secretsmanager_secret.host["bot-request-key"].arn
    },
    var.enable_tiered_internal_hmac && var.internal_hmac_llm_secret_arn != null && var.internal_hmac_llm_secret_arn != "" ? {
      INTERNAL_HMAC_KEY_LLM = var.internal_hmac_llm_secret_arn
    } : {},
    var.enable_tiered_internal_hmac && var.internal_hmac_mirror_secret_arn != null && var.internal_hmac_mirror_secret_arn != "" ? {
      INTERNAL_HMAC_KEY_MIRROR = var.internal_hmac_mirror_secret_arn
    } : {},
  )
  secret_arn_order = [
    for k in ["GITHUB_CLIENT_SECRET", "INTERNAL_HMAC_KEY", "INTERNAL_HMAC_KEY_LLM", "INTERNAL_HMAC_KEY_MIRROR", "ADDRESS_HASH_KEY", "BOT_REQUEST_KEY"] : k
    if contains(keys(local.secret_arns), k)
  ]

  # Exactly the /etc/shrincs/api.env contract of infra/host/README.md: non-secret KEY=VALUE lines only.
  # The secret names themselves never appear as keys (install.sh refuses them); SECRET_ARNS carries ARNs.
  api_env_map = {
    API_PORT          = tostring(var.api_port)
    SITE_ORIGIN       = "https://${local.canonical}"
    API_BASE          = "https://${local.canonical}/api/v1"
    CONTENT_REPO      = var.content_repo
    PLATFORM_REPO     = var.platform_repo
    AWS_REGION        = var.region
    HTTPS_PROXY       = var.proxy_url
    NO_PROXY          = local.no_proxy
    BACKUP_BUCKET     = aws_s3_bucket.backups.bucket
    SITE_BUCKET       = aws_s3_bucket.site.bucket
    SECRET_ARNS       = join(",", [for k in local.secret_arn_order : "${k}=${local.secret_arns[k]}"])
    DB_PATH           = "/var/lib/shrincs/api.sqlite"
    GITHUB_CLIENT_ID  = var.github_login_client_id
    JOB_QUOTA_PER_DAY = tostring(var.job_quota_per_day)
    # Bug reports file through broker-reporter (issues: write); ISSUE_FILER set to 0 turns it off.
    BROKER_REPORTER_FUNCTION_NAME = var.broker_reporter_function_name
    CONTENT_SYNC_MIN_GAP_SECONDS  = "300"
    SNAPSHOT_LOCK_DAYS            = tostring(var.snapshot_lock_days)
    # Read by the AWS SDK for Go v1 (Litestream 0.3): use s3.us-east-1.amazonaws.com, not the global endpoint.
    AWS_S3_US_EAST_1_REGIONAL_ENDPOINT = "regional"
  }
  api_env = join("", [for k in sort(keys(local.api_env_map)) : "${k}=${local.api_env_map[k]}\n"])

  install_script = templatefile("${path.module}/install-release.sh.tftpl", {
    region         = var.region
    bucket         = aws_s3_bucket.artifacts.bucket
    release_prefix = "releases/api-host/"
  })

  # First-boot readiness (ADR 5070): every host the boot needs must give a real, allowed answer through the
  # proxy (apt mirror: 2xx/3xx; CONNECT hosts: tunnel 200 + origin 1xx-4xx) or directly (S3 gateway endpoint).
  egress_targets = [
    "proxy:http://ports.ubuntu.com/ubuntu-ports/dists/noble-updates/InRelease",
    "proxy:http://ports.ubuntu.com/ubuntu-ports/dists/noble-security/InRelease",
    "proxy:https://secretsmanager.${var.region}.amazonaws.com/",
    "proxy:https://ssm.${var.region}.amazonaws.com/",
    "direct:https://${aws_s3_bucket.artifacts.bucket}.s3.${var.region}.amazonaws.com/",
  ]
  boot_conf = join("", concat(
    ["proxy=${var.proxy_url}\n"],
    [for t in local.egress_targets : "target=${t}\n"],
    [for name in sort(keys(var.api_apt_packages)) : "package=${name}=${var.api_apt_packages[name]}\n"],
  ))

  user_data = templatefile("${path.module}/cloud-init.yaml.tftpl", {
    region                 = var.region
    log_group_name         = aws_cloudwatch_log_group.api.name
    proxy_url              = var.proxy_url
    no_proxy               = local.no_proxy
    packages               = var.api_apt_packages
    api_env                = local.api_env
    install_script         = local.install_script
    release_version        = var.api_release_version
    release_sha256         = var.api_release_sha256
    egress_targets         = local.egress_targets
    boot_conf              = local.boot_conf
    wait_egress_script     = file("${path.module}/boot/wait-egress.sh")
    ensure_packages_script = file("${path.module}/boot/ensure-packages.sh")
    first_boot_script      = file("${path.module}/boot/first-boot.sh")
    check_no_ssh_script    = file("${path.module}/boot/check-no-ssh.sh")
  })
}

# ---------------------------------------------------------------- S3 (site/ + data/, artifacts, backups)

resource "aws_s3_bucket" "site" {
  bucket = local.buckets.site
  tags   = { "shrincs:role" = "web" }
}

# logs/ is public through the artifacts distribution; releases/ is private (API host role only).
resource "aws_s3_bucket" "artifacts" {
  bucket = local.buckets.artifacts
  tags   = { "shrincs:role" = "artifacts" }
}

resource "aws_s3_bucket" "backups" {
  bucket              = local.buckets.backups
  object_lock_enabled = true
  tags                = { "shrincs:role" = "backup" }
}

resource "aws_s3_bucket_public_access_block" "site" {
  bucket                  = aws_s3_bucket.site.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_public_access_block" "artifacts" {
  bucket                  = aws_s3_bucket.artifacts.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_public_access_block" "backups" {
  bucket                  = aws_s3_bucket.backups.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "all" {
  for_each = { site = aws_s3_bucket.site.id, artifacts = aws_s3_bucket.artifacts.id, backups = aws_s3_bucket.backups.id }
  bucket   = each.value
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "all" {
  for_each = { site = aws_s3_bucket.site.id, artifacts = aws_s3_bucket.artifacts.id, backups = aws_s3_bucket.backups.id }
  bucket   = each.value
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_versioning" "site" {
  bucket = aws_s3_bucket.site.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_versioning" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_versioning" "backups" {
  bucket = aws_s3_bucket.backups.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "site" {
  bucket     = aws_s3_bucket.site.id
  depends_on = [aws_s3_bucket_versioning.site]
  rule {
    id     = "site-noncurrent-cleanup"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = var.site_noncurrent_retention_days
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
  rule {
    id     = "site-expired-delete-markers"
    status = "Enabled"
    filter {}
    expiration {
      expired_object_delete_marker = true
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "backups" {
  bucket = aws_s3_bucket.backups.id
  rule {
    id     = "web-wal-7d"
    status = "Enabled"
    filter {
      prefix = "backups/web-wal/"
    }
    expiration {
      days = var.wal_retention_days
    }
    noncurrent_version_expiration {
      noncurrent_days = var.wal_retention_days
    }
  }
  # Snapshots are kept as long as their Governance lock: expire on the day the lock ends, then remove the old version.
  # Lifecycle skips a version that is still locked and deletes it on a later run.
  rule {
    id     = "web-snapshots-lock-days"
    status = "Enabled"
    filter {
      prefix = "backups/web-snapshots/"
    }
    expiration {
      days = var.snapshot_lock_days
    }
    noncurrent_version_expiration {
      noncurrent_days = 1
    }
  }
  rule {
    id     = "abort-incomplete-mpu"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  rule {
    id     = "job-logs"
    status = "Enabled"
    filter {
      prefix = "logs/"
    }
    expiration {
      days = var.artifact_log_retention_days
    }
    noncurrent_version_expiration {
      noncurrent_days = 7
    }
  }
  rule {
    id     = "artifacts-noncurrent-cleanup"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = 7
    }
  }
  rule {
    id     = "artifacts-expired-delete-markers"
    status = "Enabled"
    filter {}
    expiration {
      expired_object_delete_marker = true
    }
  }
  rule {
    id     = "abort-incomplete-mpu"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

# Snapshot prefix must be written with a Governance lock (03 §2.3 G); WAL prefix is not locked.
resource "aws_s3_bucket_policy" "backups" {
  bucket = aws_s3_bucket.backups.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "TlsOnly"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.backups.arn, "${aws_s3_bucket.backups.arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
      {
        Sid       = "SnapshotsMustBeGovernanceLocked"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.backups.arn}/backups/web-snapshots/*"
        Condition = {
          StringNotEquals = { "s3:object-lock-mode" = "GOVERNANCE" }
        }
      },
      {
        Sid       = "SnapshotsMinRetention"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.backups.arn}/backups/web-snapshots/*"
        Condition = {
          NumericLessThan = { "s3:object-lock-remaining-retention-days" = tostring(var.snapshot_lock_days) }
        }
      },
      {
        Sid       = "SnapshotsMaxRetention"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["s3:PutObject", "s3:PutObjectRetention"]
        Resource  = "${aws_s3_bucket.backups.arn}/backups/web-snapshots/*"
        Condition = {
          NumericGreaterThan = { "s3:object-lock-remaining-retention-days" = tostring(var.snapshot_lock_days + 5) }
        }
      },
      {
        # Write-once enforcement: deny overwriting an existing snapshot key without exact `If-None-Match: *`.
        Sid       = "SnapshotsMustBeConditional"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.backups.arn}/backups/web-snapshots/*"
        Condition = {
          StringNotEquals = { "s3:if-none-match" = "*" }
        }
      }
    ]
  })
}

# ---------------------------------------------------------------- ACM (DNS validation in the existing zone, us-east-1)
# Certificates come only from ACM (owner decision). The certificate covers exactly the active names.

resource "aws_acm_certificate" "edge" {
  domain_name               = local.canonical
  subject_alternative_names = [for a in distinct(concat(var.site_aliases, [var.artifacts_hostname])) : a if a != local.canonical]
  validation_method         = "DNS"
  key_algorithm             = "RSA_2048"
  lifecycle {
    create_before_destroy = true
  }
  tags = { "shrincs:role" = "web" }
}

resource "aws_route53_record" "acm_validation" {
  for_each = {
    for o in aws_acm_certificate.edge.domain_validation_options : o.domain_name => {
      name   = o.resource_record_name
      type   = o.resource_record_type
      record = o.resource_record_value
    }
  }
  zone_id         = var.zone_id
  name            = each.value.name
  type            = each.value.type
  ttl             = 300
  records         = [each.value.record]
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "edge" {
  certificate_arn         = aws_acm_certificate.edge.arn
  validation_record_fqdns = [for r in aws_route53_record.acm_validation : r.fqdn]
}

# ---------------------------------------------------------------- CloudFront

data "aws_cloudfront_cache_policy" "optimized" {
  name = "Managed-CachingOptimized"
}

data "aws_cloudfront_cache_policy" "disabled" {
  name = "Managed-CachingDisabled"
}

# Like Managed-AllViewerExceptHostHeader, plus CloudFront-Viewer-Address. CloudFront sets CloudFront-Viewer-Address
# itself and overwrites a viewer-supplied one (operator test on staging, 2026-12-10). The API still keys rate limits
# on the last X-Forwarded-For hop (CloudFront appends the real viewer address there): defence in depth, not a fix.
resource "aws_cloudfront_origin_request_policy" "api" {
  name    = "${var.name_prefix}-api-all-viewer-and-address"
  comment = "All viewer headers except Host, plus CloudFront-Viewer-Address"
  cookies_config {
    cookie_behavior = "all"
  }
  query_strings_config {
    query_string_behavior = "all"
  }
  headers_config {
    header_behavior = "allViewerAndWhitelistCloudFront"
    headers {
      items = ["CloudFront-Viewer-Address"]
    }
  }
}

# Public read-only API endpoints (e.g. /api/v1/status, /api/v1/queue) emit
# `Cache-Control: public, max-age=...` and are identical for every caller. Caching them at CloudFront
# collapses concurrent swarm/site-build fetches to one origin read per edge POP per TTL. Keep Brotli
# disabled because the Rust API origin serves pre-gzipped responses (CloudFront does not re-compress
# origin-encoded payloads and enabling br would only split cache keys).
resource "aws_cloudfront_cache_policy" "api_public" {
  name        = "${var.name_prefix}-api-public-60s"
  comment     = "Honor origin Cache-Control (up to 60s) with gzip for public read-only API endpoints"
  min_ttl     = 0
  default_ttl = 0
  max_ttl     = 60
  parameters_in_cache_key_and_forwarded_to_origin {
    enable_accept_encoding_brotli = false
    enable_accept_encoding_gzip   = true
    cookies_config {
      cookie_behavior = "none"
    }
    headers_config {
      header_behavior = "none"
    }
    query_strings_config {
      query_string_behavior = "none"
    }
  }
}

# Large public reads can be 10-200 MB per fetch and cannot afford the origin's short changing max-age
# (snapshot drops to 30s while its worker rebuilds; board/designations emit 15s). Pin min_ttl = max_ttl
# = 60s so every POP coalesces to at most one origin fetch per minute (4xx/5xx responses use CloudFront's
# separate error-caching TTL, default 10s). ETag and Vary: Accept-Encoding pass through unchanged.
# Keep Brotli disabled: CloudFront only compresses objects up to 10 MB and never re-compresses origin gzip.
resource "aws_cloudfront_cache_policy" "api_large" {
  name        = "${var.name_prefix}-api-large-60s"
  comment     = "Pin large public reads (snapshot, board, designations) to 60s edge TTL with gzip"
  min_ttl     = 60
  default_ttl = 60
  max_ttl     = 60
  parameters_in_cache_key_and_forwarded_to_origin {
    enable_accept_encoding_brotli = false
    enable_accept_encoding_gzip   = true
    cookies_config {
      cookie_behavior = "none"
    }
    headers_config {
      header_behavior = "none"
    }
    query_strings_config {
      query_string_behavior = "none"
    }
  }
}

resource "aws_cloudfront_origin_request_policy" "api_public" {
  name    = "${var.name_prefix}-api-public-origin"
  comment = "Forward CloudFront-Viewer-Address only for public cached API origin fetches"
  cookies_config {
    cookie_behavior = "none"
  }
  query_strings_config {
    query_string_behavior = "none"
  }
  headers_config {
    header_behavior = "whitelist"
    headers {
      items = ["CloudFront-Viewer-Address"]
    }
  }
}

# Intake pages are server-rendered and 60s-cached (03 §2.3 A, "Intake pages").
resource "aws_cloudfront_cache_policy" "findings" {
  name        = "${var.name_prefix}-findings-60s"
  min_ttl     = 0
  default_ttl = 60
  max_ttl     = 300
  parameters_in_cache_key_and_forwarded_to_origin {
    enable_accept_encoding_brotli = true
    enable_accept_encoding_gzip   = true
    cookies_config {
      cookie_behavior = "none"
    }
    headers_config {
      header_behavior = "none"
    }
    query_strings_config {
      query_string_behavior = "none"
    }
  }
}

# Server-rendered /node/* detail pages from the Rust API (ADR 0050). Default 5m edge TTL, up to 7d max TTL
# so CloudFront honors stale-while-revalidate and 72h stale-if-error across origin outages (ADR 5097).
resource "aws_cloudfront_cache_policy" "node_ssr" {
  name        = "${var.name_prefix}-node-ssr-7d"
  comment     = "Cache SSR /node/* HTML pages (default 5m, max 7d) with gzip and brotli"
  min_ttl     = 0
  default_ttl = 300
  max_ttl     = 604800
  parameters_in_cache_key_and_forwarded_to_origin {
    enable_accept_encoding_brotli = true
    enable_accept_encoding_gzip   = true
    cookies_config {
      cookie_behavior = "none"
    }
    headers_config {
      header_behavior = "none"
    }
    query_strings_config {
      query_string_behavior = "none"
    }
  }
}

resource "aws_cloudfront_origin_access_control" "s3" {
  name                              = "${var.name_prefix}-s3"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_cloudfront_response_headers_policy" "site" {
  name = "${var.name_prefix}-site-headers"
  security_headers_config {
    content_security_policy {
      content_security_policy = local.site_csp
      override                = true
    }
    content_type_options {
      override = true
    }
    strict_transport_security {
      access_control_max_age_sec = var.hsts_max_age_seconds
      include_subdomains         = var.hsts_include_subdomains
      preload                    = false
      override                   = true
    }
    frame_options {
      frame_option = "DENY"
      override     = true
    }
    referrer_policy {
      referrer_policy = "strict-origin-when-cross-origin"
      override        = true
    }
  }
  custom_headers_config {
    items {
      header   = "Permissions-Policy"
      value    = local.permissions_policy
      override = true
    }
  }
}

# Dedicated policy for /api/* and /auth/* behaviors so CloudFront preserves `no-referrer`
# (instead of downgrading to strict-origin-when-cross-origin, SEC-22).
resource "aws_cloudfront_response_headers_policy" "api" {
  name = "${var.name_prefix}-api-headers"
  security_headers_config {
    content_security_policy {
      content_security_policy = local.site_csp
      override                = true
    }
    content_type_options {
      override = true
    }
    strict_transport_security {
      access_control_max_age_sec = var.hsts_max_age_seconds
      include_subdomains         = var.hsts_include_subdomains
      preload                    = false
      override                   = true
    }
    frame_options {
      frame_option = "DENY"
      override     = true
    }
    referrer_policy {
      referrer_policy = "no-referrer"
      override        = true
    }
  }
  custom_headers_config {
    items {
      header   = "Permissions-Policy"
      value    = local.permissions_policy
      override = true
    }
  }
}

resource "aws_cloudfront_response_headers_policy" "artifacts" {
  name = "${var.name_prefix}-artifacts-headers"
  security_headers_config {
    content_security_policy {
      content_security_policy = "sandbox; frame-ancestors 'none'"
      override                = true
    }
    content_type_options {
      override = true
    }
    frame_options {
      frame_option = "DENY"
      override     = true
    }
    referrer_policy {
      referrer_policy = "no-referrer"
      override        = true
    }
    strict_transport_security {
      access_control_max_age_sec = var.hsts_max_age_seconds
      include_subdomains         = var.hsts_include_subdomains
      preload                    = false
      override                   = true
    }
  }
  custom_headers_config {
    items {
      header   = "Permissions-Policy"
      value    = local.permissions_policy
      override = true
    }
  }
}

# Dedicated sandboxed response headers for /data/api/* and /data/api-manifest.json so S3-backed
# JSON exports cannot execute scripts or render as same-origin HTML.
resource "aws_cloudfront_response_headers_policy" "data_json" {
  name = "${var.name_prefix}-data-json-headers"
  security_headers_config {
    content_security_policy {
      content_security_policy = "default-src 'none'; sandbox; frame-ancestors 'none'"
      override                = true
    }
    content_type_options {
      override = true
    }
    frame_options {
      frame_option = "DENY"
      override     = true
    }
    referrer_policy {
      referrer_policy = "no-referrer"
      override        = true
    }
    strict_transport_security {
      access_control_max_age_sec = var.hsts_max_age_seconds
      include_subdomains         = var.hsts_include_subdomains
      preload                    = false
      override                   = true
    }
  }
  custom_headers_config {
    items {
      header   = "Permissions-Policy"
      value    = local.permissions_policy
      override = true
    }
  }
}

# Viewer request: www -> apex redirect (only when the redirect hosts are active, i.e. launch) and
# directory-style URIs -> index.html for the S3 origin (Astro `build.format = "directory"`).
resource "aws_cloudfront_function" "viewer_request" {
  name    = "${var.name_prefix}-viewer-request"
  runtime = "cloudfront-js-2.0"
  publish = true
  comment = "redirect hosts to the canonical name; map directory URIs to index.html"
  code = templatefile("${path.module}/viewer-request.js.tftpl", {
    canonical      = local.canonical
    redirect_hosts = var.redirect_hostnames
  })
}

# Viewer request for /node/* (ADR 0050): edge 404 on malformed IDs and edge 308 redirect for missing trailing slash.
resource "aws_cloudfront_function" "node_viewer_request" {
  name    = "${var.name_prefix}-node-viewer-request"
  runtime = "cloudfront-js-2.0"
  publish = true
  comment = "validate /node/<id>/ paths at the edge (404 invalid, 308 missing slash)"
  code = templatefile("${path.module}/node-viewer-request.js.tftpl", {
    canonical      = local.canonical
    redirect_hosts = var.redirect_hostnames
  })
}

# HTTP inside the VPC from CloudFront's VPC-origin ENIs to the API port. No public path to the host exists.
resource "aws_cloudfront_vpc_origin" "api" {
  vpc_origin_endpoint_config {
    name                   = "${var.name_prefix}-api"
    arn                    = aws_instance.api.arn
    http_port              = var.api_port
    https_port             = 443
    origin_protocol_policy = "http-only"
    origin_ssl_protocols {
      items    = ["TLSv1.2"]
      quantity = 1
    }
  }
  tags = { "shrincs:role" = "web" }
}

resource "aws_wafv2_web_acl" "site" {
  count       = var.enable_waf ? 1 : 0
  name        = "${var.name_prefix}-site-waf"
  description = "CloudFront WAF for ${local.canonical}: managed rules plus /api and /auth rate limits"
  scope       = "CLOUDFRONT"

  default_action {
    allow {}
  }

  rule {
    name     = "aws-ip-reputation"
    priority = 10
    override_action {
      none {}
    }
    statement {
      managed_rule_group_statement {
        vendor_name = "AWS"
        name        = "AWSManagedRulesAmazonIpReputationList"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name_prefix}-waf-ip-reputation"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "aws-known-bad-inputs"
    priority = 20
    override_action {
      none {}
    }
    statement {
      managed_rule_group_statement {
        vendor_name = "AWS"
        name        = "AWSManagedRulesKnownBadInputsRuleSet"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name_prefix}-waf-bad-inputs"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "aws-common-rules"
    priority = 30
    override_action {
      none {}
    }
    statement {
      managed_rule_group_statement {
        vendor_name = "AWS"
        name        = "AWSManagedRulesCommonRuleSet"
        # API JSON bodies (e.g., bug reports, MCP calls) can exceed the 8 KiB default check.
        rule_action_override {
          name = "SizeRestrictions_BODY"
          action_to_use {
            count {}
          }
        }
        # Markdown drafts in MCP validate_draft and bug-report JSON bodies legitimately quote `../` include paths (#102577);
        # count here so `block-generic-lfi-body-non-markdown` (priority 35) blocks everywhere else.
        rule_action_override {
          name = "GenericLFI_BODY"
          action_to_use {
            count {}
          }
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name_prefix}-waf-common"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "block-generic-lfi-body-non-markdown"
    priority = 35
    action {
      block {}
    }
    statement {
      and_statement {
        statement {
          label_match_statement {
            scope = "LABEL"
            key   = "awswaf:managed:aws:core-rule-set:GenericLFI_Body"
          }
        }
        statement {
          not_statement {
            statement {
              and_statement {
                statement {
                  byte_match_statement {
                    search_string         = "POST"
                    positional_constraint = "EXACTLY"
                    field_to_match {
                      method {}
                    }
                    text_transformation {
                      priority = 0
                      type     = "NONE"
                    }
                  }
                }
                statement {
                  regex_match_statement {
                    regex_string = "^/api/v1/(?:mcp|reports/[a-z-]+)$"
                    field_to_match {
                      uri_path {}
                    }
                    text_transformation {
                      priority = 0
                      type     = "NONE"
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name_prefix}-waf-generic-lfi-body"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "rate-limit-auth"
    priority = 40
    action {
      block {}
    }
    statement {
      rate_based_statement {
        limit              = 300
        aggregate_key_type = "IP"
        scope_down_statement {
          byte_match_statement {
            search_string         = "/auth/"
            positional_constraint = "STARTS_WITH"
            field_to_match {
              uri_path {}
            }
            text_transformation {
              priority = 0
              type     = "URL_DECODE"
            }
            text_transformation {
              priority = 1
              type     = "LOWERCASE"
            }
          }
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name_prefix}-waf-rate-auth"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "rate-limit-api"
    priority = 50
    action {
      block {}
    }
    statement {
      rate_based_statement {
        limit              = 2000
        aggregate_key_type = "IP"
        scope_down_statement {
          byte_match_statement {
            search_string         = "/api/"
            positional_constraint = "STARTS_WITH"
            field_to_match {
              uri_path {}
            }
            text_transformation {
              priority = 0
              type     = "URL_DECODE"
            }
            text_transformation {
              priority = 1
              type     = "LOWERCASE"
            }
          }
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name_prefix}-waf-rate-api"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "rate-limit-internal"
    priority = 60
    action {
      block {}
    }
    statement {
      rate_based_statement {
        limit              = 300
        aggregate_key_type = "IP"
        scope_down_statement {
          byte_match_statement {
            search_string         = "/internal/"
            positional_constraint = "STARTS_WITH"
            field_to_match {
              uri_path {}
            }
            text_transformation {
              priority = 0
              type     = "URL_DECODE"
            }
            text_transformation {
              priority = 1
              type     = "LOWERCASE"
            }
          }
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name_prefix}-waf-rate-internal"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "rate-limit-findings"
    priority = 70
    action {
      block {}
    }
    statement {
      rate_based_statement {
        limit              = 1000
        aggregate_key_type = "IP"
        scope_down_statement {
          byte_match_statement {
            search_string         = "/findings/"
            positional_constraint = "STARTS_WITH"
            field_to_match {
              uri_path {}
            }
            text_transformation {
              priority = 0
              type     = "URL_DECODE"
            }
            text_transformation {
              priority = 1
              type     = "LOWERCASE"
            }
          }
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name_prefix}-waf-rate-findings"
      sampled_requests_enabled   = true
    }
  }

  # Per-IP rate limit covering SSR /node/* detail pages (ADR 0050).
  rule {
    name     = "rate-limit-node"
    priority = 75
    action {
      block {}
    }
    statement {
      rate_based_statement {
        limit              = 300
        aggregate_key_type = "IP"
        scope_down_statement {
          byte_match_statement {
            search_string         = "/node/"
            positional_constraint = "STARTS_WITH"
            field_to_match {
              uri_path {}
            }
            text_transformation {
              priority = 0
              type     = "URL_DECODE"
            }
            text_transformation {
              priority = 1
              type     = "LOWERCASE"
            }
          }
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name_prefix}-waf-rate-node"
      sampled_requests_enabled   = true
    }
  }

  # Catch-all per-IP rate limit covering default /* paths to cap cache-busting 404 floods
  # hitting edge-not-found Lambda@Edge (SEC-21).
  rule {
    name     = "rate-limit-default"
    priority = 80
    action {
      block {}
    }
    statement {
      rate_based_statement {
        limit              = 3000
        aggregate_key_type = "IP"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name_prefix}-waf-rate-default"
      sampled_requests_enabled   = true
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "${var.name_prefix}-site-waf"
    sampled_requests_enabled   = true
  }

  tags = { "shrincs:role" = "web" }

  lifecycle {
    precondition {
      condition     = var.region == "us-east-1"
      error_message = "CloudFront WAFv2 WebACLs must be created in us-east-1."
    }
  }
}

# Per-IP rate-limiting WAFv2 WebACL for the untrusted artifacts host (T-30 / SEC-21).
resource "aws_wafv2_web_acl" "artifacts" {
  count       = var.enable_artifacts_waf ? 1 : 0
  name        = "${var.name_prefix}-artifacts-waf"
  description = "CloudFront WAF for ${var.artifacts_hostname}: per-IP download rate limit - T-30"
  scope       = "CLOUDFRONT"

  default_action {
    allow {}
  }

  rule {
    name     = "rate-limit-artifacts"
    priority = 10
    action {
      block {}
    }
    statement {
      rate_based_statement {
        limit              = 1000
        aggregate_key_type = "IP"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name_prefix}-waf-rate-artifacts"
      sampled_requests_enabled   = true
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "${var.name_prefix}-artifacts-waf"
    sampled_requests_enabled   = true
  }

  tags = { "shrincs:role" = "artifacts" }

  lifecycle {
    precondition {
      condition     = var.region == "us-east-1"
      error_message = "CloudFront WAFv2 WebACLs must be created in us-east-1."
    }
  }
}

resource "aws_cloudfront_distribution" "site" {
  enabled             = true
  is_ipv6_enabled     = true
  aliases             = var.site_aliases
  price_class         = var.price_class
  default_root_object = "index.html"
  comment             = "${var.name_prefix} site (${local.canonical})"
  web_acl_id          = var.enable_waf ? aws_wafv2_web_acl.site[0].arn : null

  origin {
    origin_id                = "site"
    domain_name              = aws_s3_bucket.site.bucket_regional_domain_name
    origin_path              = "/site"
    origin_access_control_id = aws_cloudfront_origin_access_control.s3.id
  }

  # Routing contract: the default S3 origin serves site/ (including site/data/content*). The API host's
  # 15-minute exports live at the bucket key prefix data/api/ (no origin path), so site deploys never clobber them.
  origin {
    origin_id                = "data"
    domain_name              = aws_s3_bucket.site.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.s3.id
  }

  origin {
    origin_id   = "api"
    domain_name = aws_instance.api.private_dns
    vpc_origin_config {
      vpc_origin_id            = aws_cloudfront_vpc_origin.api.id
      origin_keepalive_timeout = 5
      origin_read_timeout      = 60
    }
  }

  # /findings/FND-*: the static page when the finding is merged, else the API host's intake page.
  origin_group {
    origin_id = "findings"
    failover_criteria {
      status_codes = [403, 404]
    }
    member {
      origin_id = "site"
    }
    member {
      origin_id = "api"
    }
  }

  default_cache_behavior {
    target_origin_id           = "site"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    cache_policy_id            = data.aws_cloudfront_cache_policy.optimized.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.site.id
    compress                   = true
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.viewer_request.arn
    }
    # Unknown site paths: the site's 404 page with status 404 (ADR 5072). Default behaviour only.
    lambda_function_association {
      event_type   = "origin-response"
      lambda_arn   = aws_lambda_function.edge_not_found.qualified_arn
      include_body = false
    }
  }

  ordered_cache_behavior {
    path_pattern               = "/data/api/*"
    target_origin_id           = "data"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    cache_policy_id            = data.aws_cloudfront_cache_policy.optimized.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.data_json.id
    compress                   = true
  }

  # The export manifest is rewritten every 15 minutes, so it gets the short (60 s) findings cache policy.
  ordered_cache_behavior {
    path_pattern               = "/data/api-manifest.json"
    target_origin_id           = "data"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    cache_policy_id            = aws_cloudfront_cache_policy.findings.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.data_json.id
    compress                   = true
  }

  ordered_cache_behavior {
    path_pattern               = "/findings/FND-*"
    target_origin_id           = "findings"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    cache_policy_id            = aws_cloudfront_cache_policy.findings.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.site.id
    compress                   = true
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.viewer_request.arn
    }
  }

  # CloudFront-cached SSR /node/* record pages from the private API VPC origin (ADR 0050).
  ordered_cache_behavior {
    path_pattern               = "/node/*"
    target_origin_id           = "api"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    cache_policy_id            = aws_cloudfront_cache_policy.node_ssr.id
    origin_request_policy_id   = aws_cloudfront_origin_request_policy.api_public.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.site.id
    compress                   = true
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.node_viewer_request.arn
    }
  }

  dynamic "ordered_cache_behavior" {
    for_each = local.public_cached_api_paths
    content {
      path_pattern               = ordered_cache_behavior.value
      target_origin_id           = "api"
      viewer_protocol_policy     = "https-only"
      allowed_methods            = ["GET", "HEAD"]
      cached_methods             = ["GET", "HEAD"]
      cache_policy_id            = contains(local.public_large_api_paths, ordered_cache_behavior.value) ? aws_cloudfront_cache_policy.api_large.id : aws_cloudfront_cache_policy.api_public.id
      origin_request_policy_id   = aws_cloudfront_origin_request_policy.api_public.id
      response_headers_policy_id = aws_cloudfront_response_headers_policy.api.id
      compress                   = true
    }
  }

  dynamic "ordered_cache_behavior" {
    for_each = local.api_paths
    content {
      path_pattern               = ordered_cache_behavior.value
      target_origin_id           = "api"
      viewer_protocol_policy     = "https-only"
      allowed_methods            = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
      cached_methods             = ["GET", "HEAD"]
      cache_policy_id            = data.aws_cloudfront_cache_policy.disabled.id
      origin_request_policy_id   = aws_cloudfront_origin_request_policy.api.id
      response_headers_policy_id = aws_cloudfront_response_headers_policy.api.id
      compress                   = true
    }
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.edge.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }

  tags = { "shrincs:role" = "web" }
}

# Publish CloudFront additional metrics to CloudWatch: OriginLatency, CacheHitRate and the
# 502/503/504ErrorRate breakdown (standard metrics do not expose these).
resource "aws_cloudfront_monitoring_subscription" "site" {
  distribution_id = aws_cloudfront_distribution.site.id
  monitoring_subscription {
    realtime_metrics_subscription_config {
      realtime_metrics_subscription_status = "Enabled"
    }
  }
}

# Untrusted job logs, cookie-less. origin_path pins the distribution to the public logs/ prefix, so the
# private releases/ prefix is never reachable through it (the bucket policy below says the same).
resource "aws_cloudfront_distribution" "artifacts" {
  enabled         = true
  is_ipv6_enabled = true
  aliases         = [var.artifacts_hostname]
  price_class     = var.price_class
  comment         = "${var.name_prefix} artifacts (untrusted, cookie-less)"
  web_acl_id      = var.enable_artifacts_waf ? aws_wafv2_web_acl.artifacts[0].arn : null

  origin {
    origin_id                = "artifacts"
    domain_name              = aws_s3_bucket.artifacts.bucket_regional_domain_name
    origin_path              = "/logs"
    origin_access_control_id = aws_cloudfront_origin_access_control.s3.id
  }

  default_cache_behavior {
    target_origin_id           = "artifacts"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    cache_policy_id            = data.aws_cloudfront_cache_policy.optimized.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.artifacts.id
    compress                   = true
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.edge.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }

  tags = { "shrincs:role" = "artifacts" }
}

resource "aws_s3_bucket_policy" "site" {
  bucket = aws_s3_bucket.site.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "TlsOnly"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.site.arn, "${aws_s3_bucket.site.arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
      {
        Sid       = "CloudFrontOacRead"
        Effect    = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }
        Action    = "s3:GetObject"
        Resource  = ["${aws_s3_bucket.site.arn}/site/*", "${aws_s3_bucket.site.arn}/data/api/*.json", "${aws_s3_bucket.site.arn}/data/api-manifest.json"]
        Condition = { StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.site.arn } }
      },
      {
        Sid       = "DenyNonJsonApiDataPut"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:PutObject"
        NotResource = [
          "${aws_s3_bucket.site.arn}/site/*",
          "${aws_s3_bucket.site.arn}/data/api/*.json",
          "${aws_s3_bucket.site.arn}/data/api-manifest.json",
        ]
      }
    ]
  })
}

resource "aws_s3_bucket_policy" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "TlsOnly"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.artifacts.arn, "${aws_s3_bucket.artifacts.arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
      {
        Sid       = "CloudFrontOacReadPublicLogsOnly"
        Effect    = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.artifacts.arn}/logs/*"
        Condition = { StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.artifacts.arn } }
      }
    ]
  })
}

# ---------------------------------------------------------------- API host secrets (empty containers)

resource "aws_secretsmanager_secret" "host" {
  for_each                = local.host_secrets
  name                    = "${var.name_prefix}/api-host/${each.key}"
  description             = "${each.value} Readable by the API host role only. Value set from the admin box."
  recovery_window_in_days = 7
  tags                    = { "shrincs:role" = "web" }
}

# ---------------------------------------------------------------- API host (private subnet, no public IP)

data "aws_ec2_managed_prefix_list" "cloudfront_origin" {
  name = "com.amazonaws.global.cloudfront.origin-facing"
}

data "aws_ec2_managed_prefix_list" "s3" {
  name = "com.amazonaws.${var.region}.s3"
}

resource "aws_security_group" "api" {
  name        = "${var.name_prefix}-api-host"
  description = "API host: API port from CloudFront VPC origins only; no port 22; egress to proxy, S3 endpoint and resolver"
  vpc_id      = var.vpc_id
  tags        = { "shrincs:role" = "web" }
}

resource "aws_vpc_security_group_ingress_rule" "api_from_cloudfront" {
  count             = var.vpc_origin_service_sg_id == "" ? 1 : 0
  security_group_id = aws_security_group.api.id
  ip_protocol       = "tcp"
  from_port         = var.api_port
  to_port           = var.api_port
  prefix_list_id    = data.aws_ec2_managed_prefix_list.cloudfront_origin.id
  description       = "CloudFront origin-facing prefix list (until VPC-origin service SG is set)"
}

# AWS creates the CloudFront-VPCOrigins-Service-SG in this VPC when the VPC origin is created. Set its ID
# after the first apply to allow the VPC-origin ENIs by security group as well.
resource "aws_vpc_security_group_ingress_rule" "api_from_vpc_origin_sg" {
  count                        = var.vpc_origin_service_sg_id == "" ? 0 : 1
  security_group_id            = aws_security_group.api.id
  ip_protocol                  = "tcp"
  from_port                    = var.api_port
  to_port                      = var.api_port
  referenced_security_group_id = var.vpc_origin_service_sg_id
  description                  = "CloudFront-VPCOrigins-Service-SG"
}

resource "aws_vpc_security_group_egress_rule" "api_to_proxy" {
  security_group_id = aws_security_group.api.id
  ip_protocol       = "tcp"
  from_port         = var.proxy_port
  to_port           = var.proxy_port
  cidr_ipv4         = var.proxy_cidr
  description       = "egress proxy (allow-listed hosts only)"
}

resource "aws_vpc_security_group_egress_rule" "api_to_s3" {
  security_group_id = aws_security_group.api.id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  prefix_list_id    = data.aws_ec2_managed_prefix_list.s3.id
  description       = "S3 gateway endpoint (release artifact, backups, data export)"
}

resource "aws_vpc_security_group_egress_rule" "api_dns" {
  for_each          = toset(["udp", "tcp"])
  security_group_id = aws_security_group.api.id
  ip_protocol       = each.value
  from_port         = 53
  to_port           = 53
  cidr_ipv4         = var.vpc_resolver_cidr
}

resource "aws_cloudwatch_log_group" "api" {
  name              = "/${var.name_prefix}/api-host"
  retention_in_days = var.log_retention_days
  tags              = { "shrincs:role" = "web" }
}

data "aws_iam_policy_document" "ec2_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "api" {
  name               = "${var.name_prefix}-api-host"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
  tags               = { "shrincs:role" = "web" }
}

resource "aws_iam_role_policy" "api_ssm" {
  name   = "ssm-agent"
  role   = aws_iam_role.api.id
  policy = data.aws_iam_policy_document.ssm_agent.json
}

# Least-privilege Session Manager / Run Command agent rights (replaces AmazonSSMManagedInstanceCore, which also
# grants ssm:GetParameter* and other reads). No Parameter Store access.
data "aws_iam_policy_document" "ssm_agent" {
  statement {
    sid = "SsmAgentCore"
    actions = [
      "ssm:UpdateInstanceInformation",
      "ssm:ListInstanceAssociations",
      "ssm:UpdateInstanceAssociationStatus",
      "ssm:DescribeInstanceProperties",
    ]
    resources = ["*"]
  }
  statement {
    sid = "SessionManagerChannels"
    actions = [
      "ssmmessages:CreateControlChannel",
      "ssmmessages:CreateDataChannel",
      "ssmmessages:OpenControlChannel",
      "ssmmessages:OpenDataChannel",
    ]
    resources = ["*"]
  }
  statement {
    sid = "RunCommandMessages"
    actions = [
      "ec2messages:AcknowledgeMessage",
      "ec2messages:DeleteMessage",
      "ec2messages:FailMessage",
      "ec2messages:GetEndpoint",
      "ec2messages:GetMessages",
      "ec2messages:SendReply",
    ]
    resources = ["*"]
  }
}


data "aws_iam_policy_document" "api" {
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams"]
    resources = ["${aws_cloudwatch_log_group.api.arn}:*"]
  }
  statement {
    sid       = "ReadOwnRelease"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.artifacts.arn}/releases/api-host/*"]
  }
  # Litestream (infra/host/README.md): read, write and delete its own WAL generations.
  statement {
    sid       = "LitestreamWal"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.backups.arn}/backups/web-wal/*"]
  }
  # Snapshots: write-once with a Governance lock (bucket policy); readable for the restore test. No delete.
  statement {
    sid       = "SnapshotsWrite"
    actions   = ["s3:PutObject", "s3:PutObjectRetention"]
    resources = ["${aws_s3_bucket.backups.arn}/backups/web-snapshots/*"]
  }
  statement {
    sid       = "SnapshotsRestoreRead"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.backups.arn}/backups/web-snapshots/*"]
  }
  statement {
    sid       = "BackupsList"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.backups.arn]
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["backups/web-wal/", "backups/web-wal/*", "backups/web-snapshots/", "backups/web-snapshots/*"]
    }
  }
  # 15-minute export: immutable data/api/<kind>-<sha256>.json, then data/api-manifest.json last.
  statement {
    sid       = "ApiDataExport"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.site.arn}/data/api/*.json", "${aws_s3_bucket.site.arn}/data/api-manifest.json"]
  }
  # Export GC (hostctl gcExports): delete content-addressed exports no recent manifest names. On 2026-12-25 nothing
  # deleted them and data/api/ held 232 GB, growing about 40 GB/day. The listing only covers the data/api/ "folder".
  statement {
    sid       = "ApiDataExportGc"
    actions   = ["s3:DeleteObject"]
    resources = ["${aws_s3_bucket.site.arn}/data/api/*.json"]
  }
  statement {
    sid       = "ApiDataExportList"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.site.arn]
    condition {
      test     = "StringEquals"
      variable = "s3:prefix"
      values   = ["data/api/"]
    }
  }
  # Keep the API host's `data/api/*.json` wildcards out of the merge-train's status prefix.
  statement {
    sid       = "DenyMergeTrainStatusOverwrite"
    effect    = "Deny"
    actions   = ["s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.site.arn}/data/api/merge-train/*"]
  }
  statement {
    sid       = "OwnSecrets"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = concat([for s in aws_secretsmanager_secret.host : s.arn], [var.internal_hmac_secret_arn], local.extra_hmac_secret_arns)
  }
  dynamic "statement" {
    for_each = var.enable_prelaunch_brokers ? [1] : []
    content {
      sid       = "PrelaunchBrokerWebhost"
      actions   = ["lambda:InvokeFunction"]
      resources = [local.broker_webhost_arn]
    }
  }
  # Bug reports (POST /api/v1/reports/bug, MCP report_bug): broker-reporter only, fixed scope {issues: write}.
  # Recheck tier (POST /api/v1/auth/recheck-tier) reads public data by login with the same short-lived token
  # (ADR 4004 amendment): no long-lived GitHub token is stored for the host.
  statement {
    sid       = "BrokerReporter"
    actions   = ["lambda:InvokeFunction"]
    resources = [local.broker_reporter_arn]
  }
}

resource "aws_iam_role_policy" "api" {
  name   = "api-host"
  role   = aws_iam_role.api.id
  policy = data.aws_iam_policy_document.api.json
}

resource "aws_iam_instance_profile" "api" {
  name = "${var.name_prefix}-api-host"
  role = aws_iam_role.api.name
}

resource "aws_instance" "api" {
  ami                         = var.ami_id
  instance_type               = var.instance_type
  subnet_id                   = var.subnet_id
  associate_public_ip_address = false
  vpc_security_group_ids      = [aws_security_group.api.id]
  iam_instance_profile        = aws_iam_instance_profile.api.name
  # No key pair: admin access is SSM Session Manager only (03 §2.3 A).

  # CPU credits exist only on burstable (t*) types: keep `standard` there to override the account's t4g `unlimited`
  # default (03 §1.4, T-06); other types have no credit setting.
  dynamic "credit_specification" {
    for_each = startswith(var.instance_type, "t") ? [1] : []
    content {
      cpu_credits = "standard"
    }
  }

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = var.root_volume_gib
    iops                  = var.root_volume_iops
    throughput            = var.root_volume_throughput
    encrypted             = true
    delete_on_termination = true
  }

  # gzip: cloud-init decompresses it, and the rendered boot scripts would not fit EC2's 16 KiB user-data limit.
  user_data_base64 = base64gzip(local.user_data)

  # Boot order: the proxy instance, the S3 gateway endpoint and the subnet's route table (boot_dependencies)
  # and this SG's egress rules must exist before cloud-init runs apt and fetches the release.
  depends_on = [
    terraform_data.boot_dependencies,
    aws_vpc_security_group_egress_rule.api_to_proxy,
    aws_vpc_security_group_egress_rule.api_to_s3,
    aws_vpc_security_group_egress_rule.api_dns,
    aws_iam_role_policy.api,
    aws_iam_role_policy.api_ssm,
  ]

  tags        = { Name = "${var.name_prefix}-api-host", "shrincs:role" = "web", "shrincs:backup" = "daily" }
  volume_tags = { "shrincs:role" = "web", "shrincs:backup" = "daily" }

  # Boot configuration runs once. Upgrades use `shrincs-install-release` over SSM Run Command, and a config
  # change (hostnames at launch) is applied with `tofu apply -replace=...aws_instance.api` (infra/README.md).
  lifecycle {
    ignore_changes = [ami, user_data, user_data_base64]
    precondition {
      condition     = length(base64gzip(local.user_data)) * 3 / 4 <= 16384
      error_message = "API host user data exceeds EC2's 16 KiB limit even gzip-compressed."
    }
    precondition {
      condition     = trimspace(var.github_login_client_id) != ""
      error_message = "github_login_client_id is empty: register shrincs-review-login first (api.env needs GITHUB_CLIENT_ID)."
    }
    precondition {
      condition     = var.root_volume_iops <= var.root_volume_gib * 500
      error_message = "root_volume_iops must not exceed 500 IOPS per GiB of root_volume_gib for gp3."
    }
    precondition {
      condition     = var.root_volume_throughput <= var.root_volume_iops * 0.25
      error_message = "root_volume_throughput must not exceed 0.25 MiB/s per provisioned IOPS for gp3."
    }
  }
}

resource "terraform_data" "boot_dependencies" {
  input = var.boot_dependencies
}

# Auto-recover on system status-check failure (03 §2.3 G).
resource "aws_cloudwatch_metric_alarm" "api_recover" {
  alarm_name          = "${var.name_prefix}-api-host-auto-recover"
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed_System"
  dimensions          = { InstanceId = aws_instance.api.id }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  alarm_actions       = ["arn:aws:automate:${var.region}:ec2:recover"]
}

# ---------------------------------------------------------------- DLM daily snapshots, keep 7

data "aws_iam_policy_document" "dlm_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["dlm.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

resource "aws_iam_role" "dlm" {
  name               = "${var.name_prefix}-dlm"
  assume_role_policy = data.aws_iam_policy_document.dlm_assume.json
}

resource "aws_iam_role_policy_attachment" "dlm" {
  role       = aws_iam_role.dlm.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSDataLifecycleManagerServiceRole"
}

resource "aws_dlm_lifecycle_policy" "api" {
  description        = "${var.name_prefix} API host daily snapshots"
  execution_role_arn = aws_iam_role.dlm.arn
  state              = "ENABLED"
  policy_details {
    resource_types = ["VOLUME"]
    target_tags    = { "shrincs:backup" = "daily" }
    schedule {
      name = "daily"
      create_rule {
        interval      = 24
        interval_unit = "HOURS"
        times         = [var.snapshot_time_utc]
      }
      retain_rule {
        count = var.ebs_snapshot_keep
      }
      copy_tags = true
    }
  }
}

# ---------------------------------------------------------------- site-deployer (03 §2.3 A "Static site build & publish")
# Verifies the GitHub artifact attestation of the `site-current` release, then syncs the S3 site/ prefix and
# invalidates CloudFront. Its role can do nothing else. Pre-launch it reads the private repo via broker-deployer.

data "aws_iam_policy_document" "lambda_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "deployer" {
  name               = local.deployer_fn
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
  tags               = { "shrincs:role" = "site-deployer" }
}

resource "aws_cloudwatch_log_group" "deployer" {
  name              = "/aws/lambda/${local.deployer_fn}"
  retention_in_days = var.lambda_log_retention_days
}

data "aws_iam_policy_document" "deployer" {
  statement {
    sid       = "SitePrefixOnly"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.site.arn}/site/*"]
  }
  statement {
    sid       = "ListSitePrefixOnly"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.site.arn]
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["site/", "site/*"]
    }
  }
  statement {
    sid       = "InvalidateSiteDistribution"
    actions   = ["cloudfront:CreateInvalidation"]
    resources = [aws_cloudfront_distribution.site.arn]
  }
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.deployer.arn}:*"]
  }
  dynamic "statement" {
    for_each = var.enable_prelaunch_brokers || var.enable_deployer_broker ? [1] : []
    content {
      sid       = "PrelaunchBrokerDeployer"
      actions   = ["lambda:InvokeFunction"]
      resources = [local.broker_deployer_arn]
    }
  }
}

resource "aws_iam_role_policy" "deployer" {
  name   = "site-deployer"
  role   = aws_iam_role.deployer.id
  policy = data.aws_iam_policy_document.deployer.json
}

# Memory holds streaming buffers and state headroom (the archive is streamed to /tmp, not held in RAM;
# observed max 3.3 GB) and buys CPU; site-deployer.test.ts keeps the streaming memory math in step.
resource "aws_lambda_function" "deployer" {
  function_name                  = local.deployer_fn
  role                           = aws_iam_role.deployer.arn
  filename                       = local.deployer_zip
  source_code_hash               = fileexists(local.deployer_zip) ? filebase64sha256(local.deployer_zip) : null
  handler                        = "index.handler"
  runtime                        = "nodejs22.x"
  architectures                  = ["arm64"]
  memory_size                    = 4096
  timeout                        = 900
  reserved_concurrent_executions = 1

  ephemeral_storage {
    size = 4096
  }

  environment {
    # REQUIRED_ENV of infra/lambdas/site-deployer/main.ts plus its optional settings (AWS_REGION is set by Lambda).
    variables = merge({
      PLATFORM_REPO = var.platform_repo
      # Without the pre-launch brokers this is "none" (the repo is public by then; anonymous reads).
      BROKER_FUNCTION_NAME        = var.broker_deployer_function_name
      SITE_BUCKET                 = aws_s3_bucket.site.bucket
      SITE_PREFIX                 = "site/"
      DISTRIBUTION_ID             = aws_cloudfront_distribution.site.id
      RELEASE_TAG                 = var.site_release_tag
      WORKFLOW_PATH               = var.site_workflow_path
      ATTESTATION_SIGNER_WORKFLOW = var.attestation_signer_workflow
      ATTESTATION_REF             = "refs/heads/main"
    }, var.min_site_sha == "" ? {} : { MIN_SITE_SHA = var.min_site_sha })
  }

  depends_on = [aws_cloudwatch_log_group.deployer]
  tags       = { "shrincs:role" = "site-deployer" }
}

resource "aws_cloudwatch_event_rule" "deployer" {
  name                = local.deployer_fn
  schedule_expression = var.deployer_schedule
}

resource "aws_cloudwatch_event_target" "deployer" {
  rule = aws_cloudwatch_event_rule.deployer.name
  arn  = aws_lambda_function.deployer.arn
}

resource "aws_lambda_permission" "deployer_schedule" {
  statement_id  = "events-schedule"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.deployer.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.deployer.arn
}

# ---------------------------------------------------------------- edge-not-found (Lambda@Edge, ADR 5072)
# Origin-response on the site distribution's DEFAULT behaviour only: S3's 403 AccessDenied / 404 NoSuchKey for a
# missing key becomes the site's /404.html with status 404. Not a custom_error_response: those apply to every
# behaviour and would replace the Task API's 403/404 JSON bodies. Lambda@Edge: us-east-1, x86_64, no environment,
# a published version. Logs land in /aws/lambda/us-east-1.<name> in each edge region that ran it.

locals {
  edge_nf_fn  = "${var.name_prefix}-edge-not-found"
  edge_nf_zip = "${var.lambda_dist_dir}/edge-not-found.zip"
}

# Lambda@Edge logs to /aws/lambda/us-east-1.<function> in each edge region where it runs. Manage the us-east-1
# log group so its retention is bounded (the function cannot set one itself: Lambda@Edge creates it on first use).
resource "aws_cloudwatch_log_group" "edge_not_found" {
  name              = "/aws/lambda/us-east-1.${local.edge_nf_fn}"
  retention_in_days = var.lambda_log_retention_days
  tags              = { "shrincs:role" = "web" }
}

data "aws_iam_policy_document" "edge_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com", "edgelambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "edge_not_found" {
  name               = local.edge_nf_fn
  assume_role_policy = data.aws_iam_policy_document.edge_assume.json
  tags               = { "shrincs:role" = "web" }
}

data "aws_iam_policy_document" "edge_not_found" {
  statement {
    sid       = "ReadNotFoundPageOnly"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.site.arn}/site/404.html"]
  }
  statement {
    sid       = "EdgeLogs"
    actions   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["arn:aws:logs:*:${local.account_id}:log-group:/aws/lambda/us-east-1.${local.edge_nf_fn}:*"]
  }
}

resource "aws_iam_role_policy" "edge_not_found" {
  name   = "edge-not-found"
  role   = aws_iam_role.edge_not_found.id
  policy = data.aws_iam_policy_document.edge_not_found.json
}

resource "aws_lambda_function" "edge_not_found" {
  function_name    = local.edge_nf_fn
  role             = aws_iam_role.edge_not_found.arn
  filename         = local.edge_nf_zip
  source_code_hash = fileexists(local.edge_nf_zip) ? filebase64sha256(local.edge_nf_zip) : null
  handler          = "index.handler"
  runtime          = "nodejs22.x"
  architectures    = ["x86_64"] # Lambda@Edge supports x86_64 only
  memory_size      = 256
  timeout          = 10
  publish          = true # CloudFront needs a numbered version

  tags = { "shrincs:role" = "web" }

  lifecycle {
    precondition {
      condition     = var.region == "us-east-1"
      error_message = "Lambda@Edge functions must be created in us-east-1."
    }
  }
}
