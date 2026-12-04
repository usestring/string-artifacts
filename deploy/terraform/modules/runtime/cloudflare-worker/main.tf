terraform {
  required_version = ">= 1.9"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = ">= 5.28, < 6"
    }
  }
}

module "settings" {
  source = "../../settings"

  app_host     = var.app_host
  content_host = var.content_host
  settings     = var.settings
  secrets      = var.secrets
}

locals {
  # WHY: the bundle imports each WebAssembly module it holds, such as the password hasher's, by its file name, and a
  # Worker cannot compile WebAssembly at run time, so each goes up as a module of its own beside the script.
  bundle     = dirname(var.script_file)
  wasm_files = sort(tolist(fileset(local.bundle, "*.wasm")))
  # WHY: one object shape for every binding type, so the list has a single element type.
  binding = { id = null, bucket_name = null, jurisdiction = null, text = null, namespace_id = null, simple = null }
  bindings = concat(
    [merge(local.binding, { type = "d1", name = "DB", id = var.d1_database_id })],
    [merge(local.binding, { type = "r2_bucket", name = "BLOBS", bucket_name = var.r2_bucket_name, jurisdiction = var.r2_jurisdiction })],
    [merge(local.binding, { type = "browser", name = "BROWSER" })],
    [for name in sort(keys(module.settings.environment)) : merge(local.binding, { type = "plain_text", name = name, text = module.settings.environment[name] })],
    [for name in module.settings.secret_names : merge(local.binding, { type = "secret_text", name = name, text = module.settings.secrets[name] })],
    [for name in sort(keys(var.rate_limits)) : merge(local.binding, {
      type         = "ratelimit"
      name         = name
      namespace_id = var.rate_limits[name].namespace_id
      simple       = { limit = var.rate_limits[name].limit, period = 60 }
    })],
  )
}

resource "cloudflare_workers_script" "this" {
  account_id         = var.account_id
  script_name        = var.name
  main_module        = basename(var.script_file)
  content_file       = var.script_file
  content_sha256     = filesha256(var.script_file)
  files              = { for name in local.wasm_files : name => { content_file = "${local.bundle}/${name}", content_type = "application/wasm" } }
  compatibility_date = var.compatibility_date
  bindings           = local.bindings
  assets             = { directory = var.assets_directory }
  observability      = { enabled = true }

  # WHY: without it, a fetch to a name on the zone this Worker serves goes straight to that name's origin, past the
  # zone's security settings. A webhook's endpoint and an app's client_id are addresses someone else chooses.
  compatibility_flags = ["global_fetch_strictly_public"]
}

# WHY: only the two custom domains serve. A workers.dev address would be a third origin that is neither host.
resource "cloudflare_workers_script_subdomain" "this" {
  account_id       = var.account_id
  script_name      = cloudflare_workers_script.this.script_name
  enabled          = false
  previews_enabled = false
}

resource "cloudflare_workers_custom_domain" "this" {
  for_each = { app = var.app_host, content = var.content_host }

  account_id = var.account_id
  zone_id    = var.zone_id
  hostname   = each.value
  service    = cloudflare_workers_script.this.script_name
}

resource "cloudflare_workers_cron_trigger" "this" {
  account_id  = var.account_id
  script_name = cloudflare_workers_script.this.script_name
  schedules   = [for cron in var.crons : { cron = cron }]
}
