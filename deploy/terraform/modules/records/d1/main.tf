terraform {
  required_version = ">= 1.9"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = ">= 5.28, < 6"
    }
  }
}

resource "cloudflare_d1_database" "this" {
  account_id            = var.account_id
  name                  = var.name
  jurisdiction          = var.jurisdiction
  primary_location_hint = var.primary_location_hint

  # WHY: the Worker reads through env.DB without the Sessions API, so replicas would serve stale reads; unset,
  # this also plans an update on every run.
  read_replication = { mode = "disabled" }
}
