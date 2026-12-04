# String Artifacts across vendors: Cloud Run behind a global Application Load Balancer, Neon Postgres and an R2
# bucket, with both hosts optionally in a Cloudflare zone. docs/deploy/terraform.md walks through it.

terraform {
  required_version = ">= 1.9"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "8.7.0"
    }
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "5.28.0"
    }
    neon = {
      source  = "kislerdm/neon"
      version = "0.18.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "3.9.1"
    }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
}

# Reads CLOUDFLARE_API_TOKEN from the environment.
provider "cloudflare" {}

# Reads NEON_API_KEY from the environment.
provider "neon" {}

resource "google_project_service" "this" {
  for_each = toset([
    "artifactregistry.googleapis.com",
    "compute.googleapis.com",
    "iam.googleapis.com",
    "run.googleapis.com",
    "secretmanager.googleapis.com",
  ])

  service            = each.key
  disable_on_destroy = false
}

locals {
  # WHY: password sign-in has no client, and a secret store refuses an empty value, so the secret goes only when set.
  client_secret = nonsensitive(var.auth_client_secret == "") ? {} : { AUTH_CLIENT_SECRET = var.auth_client_secret }
}

module "records" {
  source = "../../modules/records/neon"

  region_id = var.neon_region
}

module "files" {
  source = "../../modules/files/r2"

  account_id     = var.cloudflare_account_id
  s3_credentials = true
}

module "runtime" {
  source = "../../modules/runtime/cloud-run"

  project_id   = var.project_id
  region       = var.region
  image        = var.image
  app_host     = var.app_host
  content_host = var.content_host
  settings     = merge(var.settings, module.files.settings)
  secrets      = merge(module.records.secrets, module.files.secrets, local.client_secret)

  depends_on = [google_project_service.this]
}

resource "cloudflare_dns_record" "host" {
  for_each = var.cloudflare_zone_id == null ? toset([]) : toset([var.app_host, var.content_host])

  zone_id = var.cloudflare_zone_id
  name    = each.key
  type    = "A"
  content = module.runtime.ip_address
  ttl     = 300
  # WHY: Google issues the load balancer's certificate only once the hosts resolve to its own address.
  proxied = false
}
