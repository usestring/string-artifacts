mock_provider "google" {
  override_resource {
    target = google_service_account.this
    values = { member = "serviceAccount:string-artifacts-files@example-project.iam.gserviceaccount.com" }
  }
}

variables {
  project_id = "example-project"
  name       = "example-artifacts"
  location   = "us-east4"
}

run "blobs_url_and_keys" {
  assert {
    condition     = output.settings.BLOBS_URL == "s3://example-artifacts?endpoint=https://storage.googleapis.com&region=auto"
    error_message = "BLOBS_URL must be Cloud Storage's S3-compatible endpoint, as docs/deploy/README.md shows."
  }

  assert {
    condition     = output.secrets == { S3_ACCESS_KEY_ID = google_storage_hmac_key.this.access_id, S3_SECRET_ACCESS_KEY = google_storage_hmac_key.this.secret }
    error_message = "The S3 keys must be the service account's HMAC key."
  }

  assert {
    condition     = google_storage_bucket_iam_member.objects.role == "roles/storage.objectAdmin" && google_storage_bucket_iam_member.bucket.role == "roles/storage.legacyBucketReader"
    error_message = "The service account needs the objects, and storage.buckets.get for the check at start."
  }

  assert {
    condition     = google_storage_bucket.this.public_access_prevention == "enforced"
    error_message = "The bucket must never be public."
  }
}
