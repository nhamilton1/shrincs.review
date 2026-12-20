terraform {
  # Backends can't use variables; the bucket must equal infra/bootstrap state_bucket_name. Own state key: a mail
  # apply can never plan a change to the website (envs/prod), and a prod apply never touches mail (ADR 5083).
  backend "s3" {
    bucket       = "shrincs-review-tofu-state-097610387654" # UNVERIFIED: must equal bootstrap state_bucket_name
    key          = "mail/terraform.tfstate"
    region       = "us-east-1"
    encrypt      = true
    kms_key_id   = "alias/shrincs-review-tofu-state"
    use_lockfile = true
  }
}
