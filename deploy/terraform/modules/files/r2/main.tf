terraform {
  required_version = ">= 1.9"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = ">= 5.28, < 6"
    }
  }
}

resource "cloudflare_r2_bucket" "this" {
  account_id   = var.account_id
  name         = var.name
  location     = var.location
  jurisdiction = var.jurisdiction
}

locals {
  # WHY: the permission groups R2's docs give for object read and write on a bucket
  # (developers.cloudflare.com/r2/api/tokens).
  permission_group_ids = ["6a018a9f2fc74eb6b293b0c548f38b39", "2efd5506f9c8494dacb1fa10a3e7d5b6"]
  endpoint             = var.jurisdiction == "default" ? "https://${var.account_id}.r2.cloudflarestorage.com" : "https://${var.account_id}.${var.jurisdiction}.r2.cloudflarestorage.com"
}

# An account token, so the keys outlive whoever applied; it reaches this bucket's objects and nothing else.
resource "cloudflare_account_token" "s3" {
  count = var.s3_credentials ? 1 : 0

  account_id = var.account_id
  name       = "${var.name} S3 keys (Terraform)"

  policies = [{
    effect            = "allow"
    permission_groups = [for id in local.permission_group_ids : { id = id }]
    resources         = jsonencode({ "com.cloudflare.edge.r2.bucket.${var.account_id}_${var.jurisdiction}_${cloudflare_r2_bucket.this.name}" = "*" })
  }]
}
