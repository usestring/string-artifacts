output "bucket_name" {
  value       = cloudflare_r2_bucket.this.name
  description = "The bucket's name, which the Worker binds as BLOBS."
}

output "jurisdiction" {
  value       = var.jurisdiction == "default" ? null : var.jurisdiction
  description = "The bucket's jurisdiction for the Worker's binding: null for the default one."
}

output "settings" {
  value       = { BLOBS_URL = "s3://${cloudflare_r2_bucket.this.name}?endpoint=${local.endpoint}&region=auto" }
  description = "BLOBS_URL, for a server outside Cloudflare."
}

# WHY: R2 takes an API token's ID as the access key ID and the SHA-256 of its value as the secret access key.
output "secrets" {
  value = var.s3_credentials ? tomap({
    S3_ACCESS_KEY_ID     = cloudflare_account_token.s3[0].id
    S3_SECRET_ACCESS_KEY = sha256(cloudflare_account_token.s3[0].value)
  }) : tomap({})
  sensitive   = true
  description = "With s3_credentials, the token's S3 keys."
}
