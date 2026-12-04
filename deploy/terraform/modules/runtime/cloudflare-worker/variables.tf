variable "account_id" {
  type        = string
  description = "The Cloudflare account the Worker runs in."
}

variable "zone_id" {
  type        = string
  description = "The zone holding both hosts. Cloudflare creates their DNS records and certificates."
}

variable "app_host" {
  type        = string
  description = "The app host, such as artifacts.example.com: the gallery, sign-in, the API and MCP."
}

variable "content_host" {
  type        = string
  description = "The content host, such as artifacts-content.example.com, which serves artifact files and nothing else."
}

variable "name" {
  type        = string
  default     = "string-artifacts"
  description = "The Worker's name."
}

variable "script_file" {
  type        = string
  description = "The bundled Worker, worker.js from `bunx wrangler deploy --dry-run --outdir dist`, beside the WebAssembly modules it imports, which go up with it."
}

variable "assets_directory" {
  type        = string
  description = "The package's public/ directory: the logo and fonts, served before the Worker runs."
}

variable "compatibility_date" {
  type        = string
  default     = "2026-09-01"
  description = "The Workers runtime date, as wrangler.jsonc sets it."
}

variable "d1_database_id" {
  type        = string
  description = "The D1 database the Worker binds as DB."
}

variable "r2_bucket_name" {
  type        = string
  description = "The R2 bucket the Worker binds as BLOBS."
}

variable "r2_jurisdiction" {
  type        = string
  default     = null
  description = "The bucket's jurisdiction, eu or fedramp, when it has one."
}

variable "settings" {
  type        = map(string)
  default     = {}
  description = "Settings that are not secret, by variable name, such as AUTH_PROVIDER (docs/deploy/README.md). APP_ORIGIN and CONTENT_ORIGIN come from the hosts."
}

variable "secrets" {
  type        = map(string)
  default     = {}
  sensitive   = true
  description = "Secret settings by variable name, such as AUTH_CLIENT_SECRET. SIGNING_KEY is generated."
}

variable "crons" {
  type        = list(string)
  default     = ["* * * * *"]
  description = "When the scheduled jobs run, such as purging the trash and sending webhooks."
}

variable "rate_limits" {
  type = map(object({
    namespace_id = string
    limit        = number
  }))
  default = {
    KEY_WRITES_LIMITER          = { namespace_id = "40871", limit = 60 }
    KEY_READS_LIMITER           = { namespace_id = "40872", limit = 600 }
    SIGN_INS_LIMITER            = { namespace_id = "40873", limit = 30 }
    ABUSE_REPORTS_LIMITER       = { namespace_id = "40874", limit = 5 }
    OAUTH_REGISTRATIONS_LIMITER = { namespace_id = "40875", limit = 10 }
    STATE_WRITES_LIMITER        = { namespace_id = "40876", limit = 60 }
    STATE_READS_LIMITER         = { namespace_id = "40877", limit = 600 }
  }
  description = "Calls a minute per key, client address or artifact. Each namespace_id must be unique in the account."
}
