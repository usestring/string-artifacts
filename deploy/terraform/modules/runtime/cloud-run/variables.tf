variable "project_id" {
  type        = string
  description = "The Google Cloud project."
}

variable "region" {
  type        = string
  description = "The Cloud Run region."
}

variable "name" {
  type        = string
  default     = "string-artifacts"
  description = "The name of the service, the load balancer's parts and the secrets."
}

variable "image" {
  type        = string
  description = "The image to run, such as ghcr.io/usestring/string-artifacts:<version>, no older than this module: one built before TRUST_PROXY took a number of proxies refuses to start with the 2 this module sets. One outside Artifact Registry and Docker Hub is pulled through a remote repository this module creates."

  validation {
    condition     = can(regex("^[a-z0-9.-]+\\.[a-z]+(:[0-9]+)?/", var.image))
    error_message = "Name the image with its registry, such as ghcr.io/usestring/string-artifacts:<version>."
  }
}

variable "app_host" {
  type        = string
  description = "The app host, such as artifacts.example.com: the gallery, sign-in, the API and MCP."
}

variable "content_host" {
  type        = string
  description = "The content host, such as artifacts-content.example.com, which serves artifact files and nothing else."
}

variable "settings" {
  type        = map(string)
  default     = {}
  description = "Settings that are not secret, by variable name, such as BLOBS_URL and AUTH_PROVIDER (docs/deploy/README.md). APP_ORIGIN and CONTENT_ORIGIN come from the hosts."
}

variable "secrets" {
  type        = map(string)
  default     = {}
  sensitive   = true
  description = "Secret settings by variable name, such as STORE_URL, the S3 keys and AUTH_CLIENT_SECRET, kept in Secret Manager. SIGNING_KEY is generated."
}

variable "subnetwork" {
  type        = string
  default     = null
  description = "A subnetwork for Direct VPC egress, to reach a database's private address. Only private ranges go through it."
}

variable "service_account_id" {
  type        = string
  default     = "string-artifacts-run"
  description = "The service account the server runs as."
}

variable "cpu" {
  type        = string
  default     = "1"
  description = "CPUs for each instance."
}

variable "memory" {
  type        = string
  default     = "1Gi"
  description = "Memory for each instance."
}

variable "min_instances" {
  type        = number
  default     = 1
  description = "Instances kept running; at least one, so the scheduled jobs run."

  validation {
    condition     = var.min_instances >= 1
    error_message = "Keep at least one instance: the scheduled jobs, such as purging the trash, run inside it."
  }
}

variable "max_instances" {
  type        = number
  default     = 4
  description = "The most instances Cloud Run scales to."
}
