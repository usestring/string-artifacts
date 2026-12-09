mock_provider "cloudflare" {}

variables {
  account_id       = "0123456789abcdef"
  zone_id          = "zone-id"
  app_host         = "artifacts.example.com"
  content_host     = "artifacts-content.example.com"
  script_file      = "tests/fixtures/worker.js"
  assets_directory = "tests/fixtures/public"
  d1_database_id   = "d1-id"
  r2_bucket_name   = "string-artifacts"
  settings         = { AUTH_PROVIDER = "github", AUTH_CLIENT_ID = "client-id" }
  secrets          = { AUTH_CLIENT_SECRET = "client-secret" }
}

run "bindings" {
  assert {
    condition = {
      for binding in cloudflare_workers_script.this.bindings : binding.name => binding.text if binding.type == "plain_text"
      } == {
      APP_ORIGIN     = "https://artifacts.example.com"
      CONTENT_ORIGIN = "https://artifacts-content.example.com"
      AUTH_PROVIDER  = "github"
      AUTH_CLIENT_ID = "client-id"
    }
    error_message = "The Worker's vars must be the settings with both origins."
  }

  assert {
    condition     = [for binding in cloudflare_workers_script.this.bindings : binding.name if binding.type == "secret_text"] == ["AUTH_CLIENT_SECRET", "SIGNING_KEY"]
    error_message = "The Worker's secrets must be the given ones and SIGNING_KEY."
  }

  assert {
    condition     = can(regex("^[0-9a-f]{64}$", one([for binding in cloudflare_workers_script.this.bindings : binding.text if binding.name == "SIGNING_KEY"])))
    error_message = "SIGNING_KEY must be 32 random bytes in hex, as openssl rand -hex 32 makes."
  }

  assert {
    condition = (
      one([for binding in cloudflare_workers_script.this.bindings : binding.id if binding.type == "d1" && binding.name == "DB"]) == "d1-id"
      && one([for binding in cloudflare_workers_script.this.bindings : binding.bucket_name if binding.type == "r2_bucket" && binding.name == "BLOBS"]) == "string-artifacts"
    )
    error_message = "The Worker must bind the database as DB and the bucket as BLOBS."
  }

  assert {
    condition = {
      for binding in cloudflare_workers_script.this.bindings : binding.name => [binding.namespace_id, binding.simple.limit, binding.simple.period] if binding.type == "ratelimit"
      } == {
      KEY_WRITES_LIMITER          = ["40871", 60, 60]
      KEY_READS_LIMITER           = ["40872", 600, 60]
      SIGN_INS_LIMITER            = ["40873", 30, 60]
      ABUSE_REPORTS_LIMITER       = ["40874", 5, 60]
      OAUTH_REGISTRATIONS_LIMITER = ["40875", 10, 60]
      STATE_WRITES_LIMITER        = ["40876", 60, 60]
      STATE_READS_LIMITER         = ["40877", 600, 60]
    }
    error_message = "The rate limits must match wrangler.jsonc."
  }

  assert {
    condition     = cloudflare_workers_script.this.main_module == "worker.js" && cloudflare_workers_script.this.content_sha256 == filesha256("tests/fixtures/worker.js")
    error_message = "The Worker must upload the bundle as its main module."
  }

  assert {
    condition     = { for name, file in cloudflare_workers_script.this.files : name => file.content_type } == { "argon2.wasm" = "application/wasm" }
    error_message = "The Worker must upload each WebAssembly module the bundle holds beside it."
  }

  assert {
    condition     = toset([for domain in cloudflare_workers_custom_domain.this : domain.hostname]) == toset(["artifacts.example.com", "artifacts-content.example.com"]) && !cloudflare_workers_script_subdomain.this.enabled
    error_message = "Only the two custom domains may serve."
  }

  assert {
    condition     = cloudflare_workers_cron_trigger.this.schedules[0].cron == "* * * * *"
    error_message = "The scheduled jobs must run every minute, as wrangler.jsonc has them."
  }
}

run "matches_wrangler_jsonc" {
  command = plan

  assert {
    condition = [for wrangler in [jsondecode(replace(file("../../../../../wrangler.jsonc"), "/(?m)^\\s*//.*$/", ""))] : {
      compatibility_date = wrangler.compatibility_date
      crons              = tolist(wrangler.triggers.crons)
      workers_dev        = wrangler.workers_dev
      bindings           = [wrangler.d1_databases[0].binding, wrangler.r2_buckets[0].binding, wrangler.browser.binding]
      rate_limits        = { for limit in wrangler.ratelimits : limit.name => [limit.namespace_id, limit.simple.limit, limit.simple.period] }
      }][0] == {
      compatibility_date = var.compatibility_date
      crons              = var.crons
      workers_dev        = cloudflare_workers_script_subdomain.this.enabled
      bindings = [
        one([for binding in cloudflare_workers_script.this.bindings : binding.name if binding.type == "d1"]),
        one([for binding in cloudflare_workers_script.this.bindings : binding.name if binding.type == "r2_bucket"]),
        one([for binding in cloudflare_workers_script.this.bindings : binding.name if binding.type == "browser"]),
      ]
      rate_limits = { for binding in cloudflare_workers_script.this.bindings : binding.name => [binding.namespace_id, binding.simple.limit, binding.simple.period] if binding.type == "ratelimit" }
    }
    error_message = "The Worker must match wrangler.jsonc: its date, cron, bindings and rate limits."
  }
}
