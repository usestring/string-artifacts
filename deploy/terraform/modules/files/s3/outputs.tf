output "settings" {
  value       = { BLOBS_URL = "s3://${aws_s3_bucket.this.id}?region=${data.aws_region.current.region}" }
  description = "BLOBS_URL."
}

output "secrets" {
  value = {
    S3_ACCESS_KEY_ID     = aws_iam_access_key.this.id
    S3_SECRET_ACCESS_KEY = aws_iam_access_key.this.secret
  }
  sensitive   = true
  description = "The bucket user's access key."
}
