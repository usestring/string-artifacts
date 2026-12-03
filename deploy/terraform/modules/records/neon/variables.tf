variable "name" {
  type        = string
  default     = "string-artifacts"
  description = "The Neon project's name."
}

variable "org_id" {
  type        = string
  default     = null
  description = "The Neon organization to create the project in. Without it, the API key's own."
}

variable "region_id" {
  type        = string
  default     = "aws-us-east-1"
  description = "The Neon region, such as aws-us-east-1 or aws-eu-central-1; pick the one nearest the runtime."
}

variable "pg_version" {
  type        = number
  default     = 17
  description = "The Postgres major version, 14 or newer."
}

variable "database" {
  type        = string
  default     = "artifacts"
  description = "The database the server keeps its tables in."
}

variable "role" {
  type        = string
  default     = "artifacts"
  description = "The role the server connects as, which owns the database."
}
