terraform {
  required_version = ">= 1.9"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 7.0, < 9"
    }
  }
}

resource "google_storage_bucket" "this" {
  project                     = var.project_id
  name                        = var.name
  location                    = var.location
  force_destroy               = var.force_destroy
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
}

# WHY: the server speaks S3 with HMAC keys, which belong to a service account.
resource "google_service_account" "this" {
  project      = var.project_id
  account_id   = var.service_account_id
  display_name = "String Artifacts files"
}

resource "google_storage_bucket_iam_member" "objects" {
  bucket = google_storage_bucket.this.name
  role   = "roles/storage.objectAdmin"
  member = google_service_account.this.member
}

# WHY: the server checks the bucket with HeadBucket at start, which needs storage.buckets.get.
resource "google_storage_bucket_iam_member" "bucket" {
  bucket = google_storage_bucket.this.name
  role   = "roles/storage.legacyBucketReader"
  member = google_service_account.this.member
}

resource "google_storage_hmac_key" "this" {
  project               = var.project_id
  service_account_email = google_service_account.this.email
}
