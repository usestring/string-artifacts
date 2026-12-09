# String Artifacts on Cloudflare: a Worker over D1 and R2 on two custom domains, with a Cron Trigger for the
# scheduled jobs. docs/deploy/terraform.md walks through it.

terraform {
  required_version = ">= 1.9"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "5.28.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "3.9.1"
    }
  }
}

# Reads CLOUDFLARE_API_TOKEN from the environment.
provider "cloudflare" {}

locals {
  package = "${path.module}/../../../.."
  # WHY: password sign-in has no client, and a secret store refuses an empty value, so the secret goes only when set.
  client_secret = nonsensitive(var.auth_client_secret == "") ? {} : { AUTH_CLIENT_SECRET = var.auth_client_secret }
}

module "records" {
  source = "../../modules/records/d1"

  account_id = var.account_id
}

module "files" {
  source = "../../modules/files/r2"

  account_id = var.account_id
}

module "runtime" {
  source = "../../modules/runtime/cloudflare-worker"

  account_id       = var.account_id
  zone_id          = var.zone_id
  app_host         = var.app_host
  content_host     = var.content_host
  script_file      = coalesce(var.script_file, "${local.package}/dist/worker.js")
  assets_directory = "${local.package}/public"
  d1_database_id   = module.records.id
  r2_bucket_name   = module.files.bucket_name
  r2_jurisdiction  = module.files.jurisdiction
  settings         = var.settings
  secrets          = local.client_secret
}
