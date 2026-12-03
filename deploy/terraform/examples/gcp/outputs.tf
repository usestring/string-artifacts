output "app_origin" {
  value       = module.runtime.app_origin
  description = "APP_ORIGIN: open it and sign in once the certificate is active."
}

output "content_origin" {
  value       = module.runtime.content_origin
  description = "CONTENT_ORIGIN."
}

output "ip_address" {
  value       = module.runtime.ip_address
  description = "Where both hosts' A records point."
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
