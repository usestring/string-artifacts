output "app_origin" {
  value       = module.settings.environment.APP_ORIGIN
  description = "APP_ORIGIN."
}

output "content_origin" {
  value       = module.settings.environment.CONTENT_ORIGIN
  description = "CONTENT_ORIGIN."
}

output "script_name" {
  value       = cloudflare_workers_script.this.script_name
  description = "The Worker's name."
}
