variable "name" {
  type        = string
  description = "The bucket's name, unique across AWS. The IAM user that holds its keys takes the same name."
}

variable "force_destroy" {
  type        = bool
  default     = false
  description = "Let a destroy delete the bucket with the files still in it."
}
