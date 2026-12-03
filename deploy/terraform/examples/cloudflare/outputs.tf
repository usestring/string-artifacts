output "app_origin" {
  value       = module.runtime.app_origin
  description = "APP_ORIGIN: open it and sign in."
}

output "content_origin" {
  value       = module.runtime.content_origin
  description = "CONTENT_ORIGIN."
}

output "migrate" {
  value       = "bunx wrangler d1 migrations apply ${module.records.name} --remote"
  description = "Applies the migrations D1 lacks; run it from the package directory after each apply that changes the Worker."
}
