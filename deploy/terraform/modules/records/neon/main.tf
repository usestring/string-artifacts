terraform {
  required_version = ">= 1.9"

  required_providers {
    # WHY: kislerdm/neon was archived on 2026-09-11 in favour of neondatabase/neon, which has no release on either
    # registry yet; docs/deploy/terraform.md has the switch.
    neon = {
      source  = "kislerdm/neon"
      version = ">= 0.18, < 0.19"
    }
  }
}

resource "neon_project" "this" {
  name       = var.name
  org_id     = var.org_id
  region_id  = var.region_id
  pg_version = var.pg_version

  branch {
    database_name = var.database
    role_name     = var.role
  }
}
