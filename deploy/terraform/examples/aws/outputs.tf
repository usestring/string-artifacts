output "app_origin" {
  value       = module.runtime.app_origin
  description = "APP_ORIGIN: open it and sign in."
}

output "content_origin" {
  value       = module.runtime.content_origin
  description = "CONTENT_ORIGIN."
}

output "blobs_url" {
  value       = module.files.settings.BLOBS_URL
  description = "BLOBS_URL."
}

output "store_url" {
  value       = module.records.secrets.STORE_URL
  sensitive   = true
  description = "STORE_URL. It holds the database password."
}

output "secret_arns" {
  value       = module.runtime.secret_arns
  description = "The Secrets Manager secret behind each secret setting."
}
