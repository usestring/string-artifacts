variable "account_id" {
  type        = string
  description = "The Cloudflare account that holds the database."
}

variable "name" {
  type        = string
  default     = "string-artifacts"
  description = "The database's name. wrangler.jsonc binds string-artifacts, so `wrangler d1 migrations apply` finds this database."
}

variable "jurisdiction" {
  type        = string
  default     = null
  description = "eu or fedramp keeps the data in that jurisdiction. Set only when the database is created."
}

variable "primary_location_hint" {
  type        = string
  default     = null
  description = "Where to place the database, such as weur or enam. Without it, near whoever runs the apply."
}
