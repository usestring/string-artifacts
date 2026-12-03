variable "project_id" {
  type        = string
  description = "The Google Cloud project."
}

variable "region" {
  type        = string
  description = "The region, the same as the runtime's."
}

variable "network_id" {
  type        = string
  description = "The VPC network the instance gets its private address in. It must already have private services access, as the gcp example sets up."
}

variable "name" {
  type        = string
  default     = "string-artifacts"
  description = "The instance's name, before a random suffix."
}

variable "database_version" {
  type        = string
  default     = "POSTGRES_17"
  description = "POSTGRES_14 or newer."
}

variable "tier" {
  type        = string
  default     = "db-custom-1-3840"
  description = "The Enterprise edition machine type."
}

variable "availability_type" {
  type        = string
  default     = "ZONAL"
  description = "REGIONAL keeps a standby in a second zone."
}

variable "disk_size" {
  type        = number
  default     = 10
  description = "Gigabytes of disk to start with; it grows on its own."
}

variable "deletion_protection" {
  type        = bool
  default     = true
  description = "Refuse to delete the instance, in Terraform and in Cloud SQL. Set false, and apply, before a destroy."
}

variable "database" {
  type        = string
  default     = "artifacts"
  description = "The database the server keeps its tables in."
}

variable "username" {
  type        = string
  default     = "artifacts"
  description = "The user the server connects as."
}
