output "settings" {
  value       = { BLOBS_URL = "s3://${google_storage_bucket.this.name}?endpoint=https://storage.googleapis.com&region=auto" }
  description = "BLOBS_URL, over Cloud Storage's S3-compatible XML API."
}

output "secrets" {
  value = {
    S3_ACCESS_KEY_ID     = google_storage_hmac_key.this.access_id
    S3_SECRET_ACCESS_KEY = google_storage_hmac_key.this.secret
  }
  sensitive   = true
  description = "The service account's HMAC key."
}
