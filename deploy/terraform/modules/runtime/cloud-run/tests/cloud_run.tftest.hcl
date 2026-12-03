mock_provider "google" {
  mock_resource "google_service_account" {
    defaults = {
      email  = "string-artifacts-run@example-project.iam.gserviceaccount.com"
      member = "serviceAccount:string-artifacts-run@example-project.iam.gserviceaccount.com"
    }
  }

  override_resource {
    # WHY: OpenTofu before 1.13 refuses an instance key such as [0] here, and the resource has at most one instance.
    target = google_artifact_registry_repository.mirror
    values = { registry_uri = "us-east4-docker.pkg.dev/example-project/string-artifacts-ghcr-io" }
  }
}

variables {
  project_id   = "example-project"
  region       = "us-east4"
  image        = "ghcr.io/usestring/string-artifacts:1.0.0"
  app_host     = "artifacts.example.com"
  content_host = "artifacts-content.example.com"
  settings     = { BLOBS_URL = "s3://example-artifacts?endpoint=https://storage.googleapis.com&region=auto", AUTH_PROVIDER = "github" }
  secrets = {
    STORE_URL            = "postgres://artifacts:password@10.20.0.3:5432/artifacts?sslmode=require"
    S3_ACCESS_KEY_ID     = "GOOGEXAMPLE"
    S3_SECRET_ACCESS_KEY = "hmac-secret"
    AUTH_CLIENT_SECRET   = "client-secret"
  }
}

run "service" {
  assert {
    condition = {
      for variable in google_cloud_run_v2_service.this.template[0].containers[0].env : variable.name => variable.value if length(variable.value_source) == 0
      } == {
      APP_ORIGIN       = "https://artifacts.example.com"
      CONTENT_ORIGIN   = "https://artifacts-content.example.com"
      TRUST_PROXY      = "true"
      MIGRATE_ON_START = "true"
      MAX_MEGABYTES    = "22"
      BLOBS_URL        = "s3://example-artifacts?endpoint=https://storage.googleapis.com&region=auto"
      AUTH_PROVIDER    = "github"
    }
    error_message = "The container's environment must be the settings with both origins, behind the load balancer, under Cloud Run's request limit."
  }

  assert {
    condition = {
      for variable in google_cloud_run_v2_service.this.template[0].containers[0].env : variable.name => variable.value_source[0].secret_key_ref[0] if length(variable.value_source) > 0
      } == {
      for name in ["AUTH_CLIENT_SECRET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "SIGNING_KEY", "STORE_URL"] :
      name => { secret = "string-artifacts-${name}", version = google_secret_manager_secret_version.this[name].version }
    }
    error_message = "Each secret must reach the container from Secret Manager, at the version just written."
  }

  assert {
    condition     = google_secret_manager_secret_version.this["STORE_URL"].secret_data == var.secrets.STORE_URL && can(regex("^[0-9a-f]{64}$", google_secret_manager_secret_version.this["SIGNING_KEY"].secret_data))
    error_message = "STORE_URL must be stored as given, and SIGNING_KEY must be 32 random bytes in hex."
  }

  assert {
    condition     = toset([for member in google_secret_manager_secret_iam_member.this : member.role]) == toset(["roles/secretmanager.secretAccessor"]) && length(google_secret_manager_secret_iam_member.this) == 5
    error_message = "The server's service account must read each of its secrets."
  }

  assert {
    condition = (
      google_cloud_run_v2_service.this.template[0].containers[0].image == "us-east4-docker.pkg.dev/example-project/string-artifacts-ghcr-io/usestring/string-artifacts:1.0.0"
      && google_artifact_registry_repository.mirror[0].remote_repository_config[0].docker_repository[0].custom_repository[0].uri == "https://ghcr.io"
    )
    error_message = "An image on ghcr.io must be pulled through a remote repository."
  }

  assert {
    condition = (
      google_cloud_run_v2_service.this.ingress == "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
      && !google_cloud_run_v2_service.this.template[0].containers[0].resources[0].cpu_idle
      && google_cloud_run_v2_service.this.template[0].scaling[0].min_instance_count == 1
      && length(google_cloud_run_v2_service.this.template[0].vpc_access) == 0
    )
    error_message = "Only the load balancer reaches the service, and one instance always runs the scheduled jobs."
  }

  assert {
    condition     = google_compute_managed_ssl_certificate.this.managed[0].domains == tolist(["artifacts.example.com", "artifacts-content.example.com"])
    error_message = "The certificate must cover both hosts."
  }
}

run "image_in_artifact_registry" {
  variables {
    image      = "us-east4-docker.pkg.dev/example-project/images/string-artifacts:1.0.0"
    subnetwork = "projects/example-project/regions/us-east4/subnetworks/string-artifacts"
    settings   = { MAX_MEGABYTES = "10" }
  }

  assert {
    condition     = length(google_artifact_registry_repository.mirror) == 0 && google_cloud_run_v2_service.this.template[0].containers[0].image == var.image
    error_message = "An image already in Artifact Registry runs as given."
  }

  assert {
    condition     = google_cloud_run_v2_service.this.template[0].vpc_access[0].network_interfaces[0].subnetwork == var.subnetwork && google_cloud_run_v2_service.this.template[0].vpc_access[0].egress == "PRIVATE_RANGES_ONLY"
    error_message = "A subnetwork carries private traffic only."
  }

  assert {
    condition     = one([for variable in google_cloud_run_v2_service.this.template[0].containers[0].env : variable.value if variable.name == "MAX_MEGABYTES"]) == "10"
    error_message = "MAX_MEGABYTES from the settings must win over the module's default."
  }
}

run "image_on_a_registry_with_a_port" {
  variables {
    image = "registry.example.com:5000/string-artifacts:1.0.0"
  }

  assert {
    condition = (
      google_artifact_registry_repository.mirror[0].repository_id == "string-artifacts-registry-example-com-5000"
      && google_artifact_registry_repository.mirror[0].remote_repository_config[0].docker_repository[0].custom_repository[0].uri == "https://registry.example.com:5000"
    )
    error_message = "A registry's port must not reach the repository's ID, which allows only letters, digits and hyphens."
  }
}

run "refuses_an_image_without_its_registry" {
  command = plan

  variables {
    image = "string-artifacts:1.0.0"
  }

  expect_failures = [var.image]
}
