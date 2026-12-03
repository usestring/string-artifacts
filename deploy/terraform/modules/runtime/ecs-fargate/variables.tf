variable "name" {
  type        = string
  default     = "string-artifacts"
  description = "The name of the cluster, service, load balancer and the rest."
}

variable "image" {
  type        = string
  description = "The image to run, such as ghcr.io/usestring/string-artifacts:<version>."
}

variable "app_host" {
  type        = string
  description = "The app host, such as artifacts.example.com: the gallery, sign-in, the API and MCP."
}

variable "content_host" {
  type        = string
  description = "The content host, such as artifacts-content.example.com, which serves artifact files and nothing else."
}

variable "vpc_id" {
  type        = string
  description = "The VPC the load balancer and the tasks run in."
}

variable "load_balancer_subnet_ids" {
  type        = list(string)
  description = "Public subnets in at least two availability zones, for the load balancer."
}

variable "task_subnet_ids" {
  type        = list(string)
  description = "Subnets for the tasks. They need a route to the internet, for the image registry and the sign-in provider."
}

variable "assign_public_ip" {
  type        = bool
  default     = false
  description = "Give each task a public address, for task subnets with no NAT gateway. Its security group still admits only the load balancer."
}

variable "certificate_arn" {
  type        = string
  description = "An ACM certificate, validated, that covers both hosts."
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
  description = "Secret settings by variable name, such as STORE_URL, the S3 keys and AUTH_CLIENT_SECRET, kept in Secrets Manager. SIGNING_KEY is generated."
}

variable "cpu" {
  type        = number
  default     = 512
  description = "CPU units for each task."
}

variable "memory" {
  type        = number
  default     = 1024
  description = "Megabytes of memory for each task."
}

variable "cpu_architecture" {
  type        = string
  default     = "ARM64"
  description = "ARM64 or X86_64, matching the image; the release images carry both, and ARM64 costs less."
}

variable "desired_count" {
  type        = number
  default     = 1
  description = "How many tasks run."
}

variable "log_retention_days" {
  type        = number
  default     = 30
  description = "Days CloudWatch keeps the server's logs."
}
