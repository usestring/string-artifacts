terraform {
  required_version = ">= 1.9"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 7.0, < 9"
    }
    random = {
      source  = "hashicorp/random"
      version = ">= 3.6, < 4"
    }
  }
}

# WHY: letters and digits only, so the password needs no escaping inside STORE_URL.
resource "random_password" "this" {
  length  = 32
  special = false
}

# WHY: Cloud SQL keeps a deleted instance's name for a week, so a fixed name would block applying again after
# a destroy.
resource "random_id" "instance" {
  byte_length = 3
}

resource "google_sql_database_instance" "this" {
  project             = var.project_id
  region              = var.region
  name                = "${var.name}-${random_id.instance.hex}"
  database_version    = var.database_version
  deletion_protection = var.deletion_protection

  settings {
    edition                     = "ENTERPRISE"
    tier                        = var.tier
    availability_type           = var.availability_type
    disk_type                   = "PD_SSD"
    disk_size                   = var.disk_size
    disk_autoresize             = true
    deletion_protection_enabled = var.deletion_protection

    ip_configuration {
      ipv4_enabled    = false
      private_network = var.network_id
      ssl_mode        = "ENCRYPTED_ONLY"
    }

    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true
    }
  }
}

resource "google_sql_database" "this" {
  project  = var.project_id
  instance = google_sql_database_instance.this.name
  name     = var.database

  # WHY: destroying the instance removes it; dropping it first fails while the server still holds connections.
  deletion_policy = "ABANDON"
}

resource "google_sql_user" "this" {
  project  = var.project_id
  instance = google_sql_database_instance.this.name
  name     = var.username
  password = random_password.this.result

  # WHY: Postgres refuses to drop a role that owns the server's tables; destroying the instance removes it.
  deletion_policy = "ABANDON"
}
