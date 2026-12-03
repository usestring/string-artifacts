output "secrets" {
  value = {
    STORE_URL = "postgres://${var.username}:${random_password.this.result}@${aws_db_instance.this.address}:${aws_db_instance.this.port}/${var.database}?sslmode=require"
  }
  sensitive   = true
  description = "STORE_URL. RDS requires TLS for Postgres 15 and newer."
}
