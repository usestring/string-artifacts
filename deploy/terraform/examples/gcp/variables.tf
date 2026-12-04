variable "project_id" {
  type        = string
  description = "The Google Cloud project, with billing on."
}

variable "region" {
  type        = string
  default     = "us-east4"
  description = "The region for Cloud Run, Cloud SQL and the bucket."
}

variable "app_host" {
  type        = string
  description = "The app host, such as artifacts.example.com."
}

variable "content_host" {
  type        = string
  description = "The content host, such as artifacts-content.example.com."
}

variable "dns_zone" {
  type        = string
  default     = null
  description = "A Cloud DNS managed zone in the project that holds both hosts. Without it, point their A records at the ip_address output yourself."
}

variable "image" {
  type        = string
  description = "The image to run, such as ghcr.io/usestring/string-artifacts:<version>."
}

variable "bucket_name" {
  type        = string
  description = "The Cloud Storage bucket for files, unique across Cloud Storage."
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

variable "deletion_protection" {
  type        = bool
  default     = true
  description = "Refuse to delete the database or a bucket that holds files. Set false, and apply, before a destroy."
}
