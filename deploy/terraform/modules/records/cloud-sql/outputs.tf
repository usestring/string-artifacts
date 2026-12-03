output "secrets" {
  value = {
    STORE_URL = "postgres://${var.username}:${random_password.this.result}@${google_sql_database_instance.this.private_ip_address}:5432/${google_sql_database.this.name}?sslmode=require"
  }
  sensitive   = true
  description = "STORE_URL, at the instance's private address, which the runtime reaches through the VPC."
}
