output "secrets" {
  value = {
    STORE_URL = "postgres://${urlencode(neon_project.this.database_user)}:${urlencode(neon_project.this.database_password)}@${neon_project.this.database_host}/${neon_project.this.database_name}?sslmode=require"
  }
  sensitive   = true
  description = "STORE_URL: the project's direct endpoint, since the server pools its own connections."
}
