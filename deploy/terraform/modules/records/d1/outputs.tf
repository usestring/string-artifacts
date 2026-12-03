output "id" {
  value       = cloudflare_d1_database.this.id
  description = "The database's ID, which the Worker binds as DB."
}

output "name" {
  value       = cloudflare_d1_database.this.name
  description = "The database's name, for `wrangler d1 migrations apply`."
}
