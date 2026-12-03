variable "app_host" {
  type        = string
  description = "The app host, such as artifacts.example.com: the gallery, sign-in, the API and MCP."
}

variable "content_host" {
  type        = string
  description = "The content host, such as artifacts-content.example.com, which serves artifact files and nothing else."

  validation {
    condition     = var.content_host != var.app_host
    error_message = "The content host must differ from the app host, so artifact pages never run where sign-in cookies live."
  }
}

variable "settings" {
  type        = map(string)
  default     = {}
  description = "Settings that are not secret, by variable name (docs/deploy/README.md)."

  validation {
    condition     = length(setintersection(keys(var.settings), ["APP_ORIGIN", "CONTENT_ORIGIN", "SIGNING_KEY", "PORT", "HOST", "TRUST_PROXY", "MIGRATE_ON_START"])) == 0
    error_message = "The modules set APP_ORIGIN and CONTENT_ORIGIN from the hosts, generate SIGNING_KEY, and set PORT, HOST, TRUST_PROXY and MIGRATE_ON_START for the runtime."
  }

  validation {
    condition     = length(setintersection(keys(var.settings), ["STORE_URL", "AUTH_CLIENT_SECRET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_SESSION_TOKEN"])) == 0
    error_message = "STORE_URL, AUTH_CLIENT_SECRET and the S3 keys belong in secrets."
  }
}

variable "secrets" {
  type        = map(string)
  default     = {}
  sensitive   = true
  description = "Secret settings by variable name, such as STORE_URL and AUTH_CLIENT_SECRET."

  validation {
    condition     = length(setintersection(nonsensitive(keys(var.secrets)), ["APP_ORIGIN", "CONTENT_ORIGIN", "SIGNING_KEY"])) == 0
    error_message = "APP_ORIGIN and CONTENT_ORIGIN come from the hosts, and SIGNING_KEY is generated."
  }
}
