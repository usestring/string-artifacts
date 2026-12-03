output "app_origin" {
  value       = module.settings.environment.APP_ORIGIN
  description = "APP_ORIGIN."
}

output "content_origin" {
  value       = module.settings.environment.CONTENT_ORIGIN
  description = "CONTENT_ORIGIN."
}

output "ip_address" {
  value       = google_compute_global_address.this.address
  description = "The load balancer's address, where both hosts' A records point. Google issues the certificate once they do."
}
