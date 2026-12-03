variable "account_id" {
  type        = string
  description = "The Cloudflare account to run in."
}

variable "zone_id" {
  type        = string
  description = "The zone that holds both hosts."
}

variable "app_host" {
  type        = string
  description = "The app host, such as artifacts.example.com."
}

variable "content_host" {
  type        = string
  description = "The content host, such as artifacts-content.example.com."
}

variable "settings" {
  type        = map(string)
  description = "Sign-in and the other settings that are not secret, by variable name (docs/deploy/README.md), such as AUTH_PROVIDER, AUTH_CLIENT_ID and AUTH_BOOTSTRAP_ADMINS."
}

variable "auth_client_secret" {
  type        = string
  sensitive   = true
  description = "AUTH_CLIENT_SECRET, the sign-in provider's client secret. Pass it as TF_VAR_auth_client_secret."
}

variable "script_file" {
  type        = string
  default     = null
  description = "The bundled Worker. Without it, dist/worker.js in the package, which `bunx wrangler deploy --dry-run --outdir dist` writes."
}
