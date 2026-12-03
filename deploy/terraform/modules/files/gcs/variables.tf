variable "project_id" {
  type        = string
  description = "The Google Cloud project."
}

variable "name" {
  type        = string
  description = "The bucket's name, unique across Cloud Storage."
}

variable "location" {
  type        = string
  description = "The bucket's location, such as the runtime's region."
}

variable "service_account_id" {
  type        = string
  default     = "string-artifacts-files"
  description = "The service account whose HMAC keys the server uses."
}

variable "force_destroy" {
  type        = bool
  default     = false
  description = "Let a destroy delete the bucket with the files still in it."
}
