variable "name" {
  type        = string
  default     = "string-artifacts"
  description = "The DB instance's identifier, and the name of its subnet group and security group."
}

variable "vpc_id" {
  type        = string
  description = "The VPC the database sits in."
}

variable "subnet_ids" {
  type        = list(string)
  description = "Private subnets in at least two availability zones."
}

variable "allowed_security_group_ids" {
  type        = list(string)
  description = "Security groups that may connect on 5432, such as the runtime's."
}

variable "engine_version" {
  type        = string
  default     = "17"
  description = "The Postgres version; a major version alone takes RDS's newest minor and its upgrades."
}

variable "instance_class" {
  type        = string
  default     = "db.t4g.micro"
  description = "The DB instance class."
}

variable "allocated_storage" {
  type        = number
  default     = 20
  description = "Gigabytes of storage to start with."
}

variable "max_allocated_storage" {
  type        = number
  default     = 100
  description = "Gigabytes storage autoscaling may grow to."
}

variable "multi_az" {
  type        = bool
  default     = false
  description = "Keep a standby in a second availability zone."
}

variable "backup_retention_days" {
  type        = number
  default     = 7
  description = "Days of automated backups, from 1 to 35."
}

variable "deletion_protection" {
  type        = bool
  default     = true
  description = "Refuse to delete the database. Set false, and apply, before a destroy."
}

variable "skip_final_snapshot" {
  type        = bool
  default     = false
  description = "Delete without taking a final snapshot."
}

variable "database" {
  type        = string
  default     = "artifacts"
  description = "The database the server keeps its tables in."
}

variable "username" {
  type        = string
  default     = "artifacts"
  description = "The master user the server connects as."
}
