# String Artifacts on Google Cloud: Cloud Run behind a global Application Load Balancer, Cloud SQL Postgres on a
# private address, and a Cloud Storage bucket. docs/deploy/terraform.md walks through it.

terraform {
  required_version = ">= 1.9"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "8.7.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "3.9.1"
    }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
}

resource "google_project_service" "this" {
  for_each = toset([
    "artifactregistry.googleapis.com",
    "compute.googleapis.com",
    "iam.googleapis.com",
    "run.googleapis.com",
    "secretmanager.googleapis.com",
    "servicenetworking.googleapis.com",
    "sqladmin.googleapis.com",
  ])

  service            = each.key
  disable_on_destroy = false
}

resource "google_compute_network" "this" {
  name                    = "string-artifacts"
  auto_create_subnetworks = false

  depends_on = [google_project_service.this]
}

resource "google_compute_subnetwork" "this" {
  name          = "string-artifacts"
  region        = var.region
  network       = google_compute_network.this.id
  ip_cidr_range = "10.40.0.0/24"
}

# Private services access: Cloud SQL's address comes from this range, over a peering with the network.
resource "google_compute_global_address" "private_services" {
  name          = "string-artifacts-private-services"
  purpose       = "VPC_PEERING"
  address_type  = "INTERNAL"
  prefix_length = 20
  network       = google_compute_network.this.id
}

resource "google_service_networking_connection" "this" {
  network                 = google_compute_network.this.id
  service                 = "servicenetworking.googleapis.com"
  reserved_peering_ranges = [google_compute_global_address.private_services.name]

  # WHY: Cloud SQL holds the peering for a while after its instance is gone, which would otherwise fail the destroy.
  deletion_policy = "REMOVE_PEERING"
}

locals {
  # WHY: password sign-in has no client, and a secret store refuses an empty value, so the secret goes only when set.
  client_secret = nonsensitive(var.auth_client_secret == "") ? {} : { AUTH_CLIENT_SECRET = var.auth_client_secret }
}

module "records" {
  source = "../../modules/records/cloud-sql"

  project_id          = var.project_id
  region              = var.region
  network_id          = google_service_networking_connection.this.network
  deletion_protection = var.deletion_protection
}

module "files" {
  source = "../../modules/files/gcs"

  project_id    = var.project_id
  name          = var.bucket_name
  location      = var.region
  force_destroy = !var.deletion_protection

  depends_on = [google_project_service.this]
}

module "runtime" {
  source = "../../modules/runtime/cloud-run"

  project_id   = var.project_id
  region       = var.region
  image        = var.image
  app_host     = var.app_host
  content_host = var.content_host
  subnetwork   = google_compute_subnetwork.this.id
  settings     = merge(var.settings, module.files.settings)
  secrets      = merge(module.records.secrets, module.files.secrets, local.client_secret)

  depends_on = [google_project_service.this]
}

resource "google_dns_record_set" "host" {
  for_each = var.dns_zone == null ? toset([]) : toset([var.app_host, var.content_host])

  managed_zone = var.dns_zone
  name         = "${each.key}."
  type         = "A"
  ttl          = 300
  rrdatas      = [module.runtime.ip_address]
}
