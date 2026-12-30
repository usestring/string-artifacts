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

module "settings" {
  source = "../../settings"

  app_host     = var.app_host
  content_host = var.content_host
  settings     = var.settings
  secrets      = var.secrets
}

locals {
  environment = merge(
    # WHY: Cloud Run refuses an HTTP/1 request over 32 MiB, and files arrive base64-encoded, a third larger.
    { MAX_MEGABYTES = "22" },
    module.settings.server_environment,
    # WHY: Google's load balancer appends the client's address and then its own to X-Forwarded-For.
    { TRUST_PROXY = "2" },
  )

  # WHY: Cloud Run pulls only from Artifact Registry and Docker Hub, so an image anywhere else comes through a
  # remote repository.
  registry = split("/", var.image)[0]
  mirrored = !(endswith(local.registry, "-docker.pkg.dev") || endswith(local.registry, "gcr.io") || local.registry == "docker.io")
  image    = local.mirrored ? "${google_artifact_registry_repository.mirror[0].registry_uri}/${trimprefix(var.image, "${local.registry}/")}" : var.image
}

resource "google_service_account" "this" {
  project      = var.project_id
  account_id   = var.service_account_id
  display_name = "String Artifacts server"
}

resource "google_secret_manager_secret" "this" {
  for_each = toset(module.settings.secret_names)

  project   = var.project_id
  secret_id = "${var.name}-${each.key}"

  replication {
    auto {}
  }
}

resource "google_secret_manager_secret_version" "this" {
  for_each = toset(module.settings.secret_names)

  secret      = google_secret_manager_secret.this[each.key].id
  secret_data = module.settings.secrets[each.key]
}

resource "google_secret_manager_secret_iam_member" "this" {
  for_each = toset(module.settings.secret_names)

  project   = var.project_id
  secret_id = google_secret_manager_secret.this[each.key].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.this.member
}

resource "google_artifact_registry_repository" "mirror" {
  count = local.mirrored ? 1 : 0

  project       = var.project_id
  location      = var.region
  repository_id = "${var.name}-${replace(local.registry, "/[.:]/", "-")}"
  description   = "Pulls ${local.registry} images for Cloud Run."
  format        = "DOCKER"
  mode          = "REMOTE_REPOSITORY"

  remote_repository_config {
    description = local.registry

    docker_repository {
      custom_repository {
        uri = "https://${local.registry}"
      }
    }
  }
}

resource "google_cloud_run_v2_service" "this" {
  project  = var.project_id
  location = var.region
  name     = var.name
  # WHY: only the load balancer's two hosts serve; the run.app address would be a third origin that is neither.
  ingress              = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
  invoker_iam_disabled = true
  deletion_protection  = false

  template {
    service_account = google_service_account.this.email

    scaling {
      min_instance_count = var.min_instances
      max_instance_count = var.max_instances
    }

    dynamic "vpc_access" {
      for_each = var.subnetwork == null ? [] : [var.subnetwork]

      content {
        egress = "PRIVATE_RANGES_ONLY"

        network_interfaces {
          subnetwork = vpc_access.value
        }
      }
    }

    containers {
      image = local.image

      ports {
        container_port = 8787
      }

      resources {
        limits = { cpu = var.cpu, memory = var.memory }
        # WHY: the scheduled jobs, such as purging the trash, run on the server's own timer between requests.
        cpu_idle = false
      }

      dynamic "env" {
        for_each = local.environment

        content {
          name  = env.key
          value = env.value
        }
      }

      dynamic "env" {
        for_each = toset(module.settings.secret_names)

        content {
          name = env.key

          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.this[env.key].secret_id
              version = google_secret_manager_secret_version.this[env.key].version
            }
          }
        }
      }

      # WHY: the server listens only once it has migrated, and it waits up to a minute for each store first.
      startup_probe {
        period_seconds    = 5
        timeout_seconds   = 3
        failure_threshold = 48

        http_get {
          path = "/ready"
        }
      }

      liveness_probe {
        period_seconds = 30

        http_get {
          path = "/health"
        }
      }
    }
  }

  depends_on = [google_secret_manager_secret_iam_member.this]
}

resource "google_compute_global_address" "this" {
  project = var.project_id
  name    = var.name
}

resource "google_compute_region_network_endpoint_group" "this" {
  project               = var.project_id
  region                = var.region
  name                  = var.name
  network_endpoint_type = "SERVERLESS"

  cloud_run {
    service = google_cloud_run_v2_service.this.name
  }
}

resource "google_compute_backend_service" "this" {
  project               = var.project_id
  name                  = var.name
  load_balancing_scheme = "EXTERNAL_MANAGED"

  backend {
    group = google_compute_region_network_endpoint_group.this.id
  }
}

resource "google_compute_url_map" "https" {
  project         = var.project_id
  name            = var.name
  default_service = google_compute_backend_service.this.id
}

# WHY: a certificate's domains cannot change in place, so a new name lets the replacement exist before the old
# one goes.
resource "random_id" "certificate" {
  byte_length = 3
  keepers     = { domains = "${var.app_host},${var.content_host}" }
}

resource "google_compute_managed_ssl_certificate" "this" {
  project = var.project_id
  name    = "${var.name}-${random_id.certificate.hex}"

  managed {
    domains = [var.app_host, var.content_host]
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "google_compute_ssl_policy" "this" {
  project         = var.project_id
  name            = var.name
  profile         = "MODERN"
  min_tls_version = "TLS_1_2"
}

resource "google_compute_target_https_proxy" "this" {
  project          = var.project_id
  name             = var.name
  url_map          = google_compute_url_map.https.id
  ssl_certificates = [google_compute_managed_ssl_certificate.this.id]
  ssl_policy       = google_compute_ssl_policy.this.id
}

resource "google_compute_global_forwarding_rule" "https" {
  project               = var.project_id
  name                  = "${var.name}-https"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  ip_address            = google_compute_global_address.this.id
  port_range            = "443"
  target                = google_compute_target_https_proxy.this.id
}

resource "google_compute_url_map" "http" {
  project = var.project_id
  name    = "${var.name}-http"

  default_url_redirect {
    https_redirect = true
    strip_query    = false
  }
}

resource "google_compute_target_http_proxy" "this" {
  project = var.project_id
  name    = var.name
  url_map = google_compute_url_map.http.id
}

resource "google_compute_global_forwarding_rule" "http" {
  project               = var.project_id
  name                  = "${var.name}-http"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  ip_address            = google_compute_global_address.this.id
  port_range            = "80"
  target                = google_compute_target_http_proxy.this.id
}
