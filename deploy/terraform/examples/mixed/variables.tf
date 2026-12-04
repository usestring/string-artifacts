variable "project_id" {
  type        = string
  description = "The Google Cloud project, with billing on."
}

variable "region" {
  type        = string
  default     = "us-east4"
  description = "The Cloud Run region."
}

variable "neon_region" {
  type        = string
  default     = "aws-us-east-1"
  description = "The Neon region, the nearest to the Cloud Run region."
}

variable "cloudflare_account_id" {
  type        = string
  description = "The Cloudflare account that holds the R2 bucket."
}

variable "cloudflare_zone_id" {
  type        = string
  default     = null
  description = "A Cloudflare zone that holds both hosts. Without it, point their A records at the ip_address output yourself."
}

variable "app_host" {
  type        = string
  description = "The app host, such as artifacts.example.com."
}

variable "content_host" {
  type        = string
  description = "The content host, such as artifacts-content.example.com."
}

variable "image" {
  type        = string
  description = "The image to run, such as ghcr.io/usestring/string-artifacts:<version>."
}

variable "settings" {
  type        = map(string)
  description = "Sign-in and the other settings that are not secret, by variable name (docs/deploy/README.md), such as AUTH_BOOTSTRAP_ADMINS, and AUTH_PROVIDER and AUTH_CLIENT_ID for a login provider."
}

variable "auth_client_secret" {
  type        = string
  sensitive   = true
  default     = ""
  description = "AUTH_CLIENT_SECRET, a login provider's client secret; empty for password sign-in. Pass it as TF_VAR_auth_client_secret."
}
