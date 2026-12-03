mock_provider "cloudflare" {}

variables {
  account_id = "0123456789abcdef"
}

run "database" {
  command = plan

  assert {
    condition     = cloudflare_d1_database.this.name == jsondecode(replace(file("../../../../../wrangler.jsonc"), "/(?m)^\\s*//.*$/", "")).d1_databases[0].database_name
    error_message = "The default name must be the database wrangler.jsonc binds, so `wrangler d1 migrations apply` finds it."
  }

  assert {
    condition     = cloudflare_d1_database.this.read_replication.mode == "disabled"
    error_message = "The Worker reads without the Sessions API, so it must not get replicas."
  }
}
