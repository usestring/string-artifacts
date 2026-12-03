mock_provider "google" {
  override_resource {
    target = google_sql_database_instance.this
    values = { private_ip_address = "10.20.0.3" }
  }
}

variables {
  project_id = "example-project"
  region     = "us-east4"
  network_id = "projects/example-project/global/networks/string-artifacts"
}

run "store_url" {
  assert {
    condition     = output.secrets.STORE_URL == "postgres://artifacts:${random_password.this.result}@10.20.0.3:5432/artifacts?sslmode=require"
    error_message = "STORE_URL must reach the instance's private address over TLS."
  }

  assert {
    condition     = !google_sql_database_instance.this.settings[0].ip_configuration[0].ipv4_enabled && google_sql_database_instance.this.settings[0].ip_configuration[0].ssl_mode == "ENCRYPTED_ONLY"
    error_message = "The instance must have no public address and refuse unencrypted connections."
  }

  assert {
    condition     = startswith(google_sql_database_instance.this.name, "string-artifacts-")
    error_message = "The instance name must carry a suffix, so applying again after a destroy can create it."
  }
}
