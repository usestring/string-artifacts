mock_provider "neon" {
  override_resource {
    target = neon_project.this
    values = {
      database_user     = "artifacts"
      database_password = "not/a+secret"
      database_host     = "ep-quiet-sky-123456.us-east-1.aws.neon.tech"
      database_name     = "artifacts"
    }
  }
}

run "store_url" {
  assert {
    condition     = output.secrets.STORE_URL == "postgres://artifacts:not%2Fa%2Bsecret@ep-quiet-sky-123456.us-east-1.aws.neon.tech/artifacts?sslmode=require"
    error_message = "STORE_URL must be the TLS Postgres URL of the direct endpoint, with the password escaped."
  }
}
