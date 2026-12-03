variable "account_id" {
  type        = string
  description = "The Cloudflare account that holds the bucket."
}

variable "name" {
  type        = string
  default     = "string-artifacts"
  description = "The bucket's name. wrangler.jsonc binds string-artifacts."
}

variable "location" {
  type        = string
  default     = null
  description = "Where R2 keeps the bucket: apac, eeur, enam, weur, wnam or oc. Honoured only when it is created."
}

variable "jurisdiction" {
  type        = string
  default     = "default"
  description = "default, or eu, fedramp or us to keep the files in that jurisdiction."
}

variable "s3_credentials" {
  type        = bool
  default     = false
  description = "Make S3 keys for this bucket alone, for a server outside Cloudflare. The Worker binds the bucket and needs none."
}
