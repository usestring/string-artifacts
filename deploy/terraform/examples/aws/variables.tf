variable "region" {
  type        = string
  default     = "us-east-1"
  description = "The AWS region."
}

variable "route53_zone_id" {
  type        = string
  description = "The Route 53 hosted zone that holds both hosts, for their records and the certificate's validation."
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

variable "bucket_name" {
  type        = string
  description = "The S3 bucket for files, unique across AWS."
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
  description = "Refuse to delete the database or a bucket that holds files. Set false, and apply, before a destroy; RDS still takes a final snapshot."
}
