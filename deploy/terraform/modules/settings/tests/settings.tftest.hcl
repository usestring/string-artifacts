variables {
  app_host     = "artifacts.example.com"
  content_host = "artifacts-content.example.com"
  settings     = { AUTH_PROVIDER = "github" }
  secrets      = { STORE_URL = "postgres://artifacts:password@db.example.internal:5432/artifacts?sslmode=require" }
}

run "settings" {
  assert {
    condition = output.environment == {
      APP_ORIGIN     = "https://artifacts.example.com"
      CONTENT_ORIGIN = "https://artifacts-content.example.com"
      AUTH_PROVIDER  = "github"
    }
    error_message = "The environment must be the settings with both origins."
  }

  assert {
    condition     = output.server_environment == merge(output.environment, { TRUST_PROXY = "true", MIGRATE_ON_START = "true" })
    error_message = "The server's environment must add TRUST_PROXY and MIGRATE_ON_START to the settings."
  }

  assert {
    condition     = output.secret_names == tolist(["SIGNING_KEY", "STORE_URL"]) && output.secrets.STORE_URL == var.secrets.STORE_URL
    error_message = "The secrets must be the given ones and SIGNING_KEY."
  }

  assert {
    condition     = can(regex("^[0-9a-f]{64}$", output.secrets.SIGNING_KEY))
    error_message = "SIGNING_KEY must be 32 random bytes in hex, as openssl rand -hex 32 makes."
  }
}

run "refuses_one_host_for_both" {
  command = plan

  variables {
    content_host = "artifacts.example.com"
  }

  expect_failures = [var.content_host]
}

run "refuses_a_secret_in_settings" {
  command = plan

  variables {
    settings = { S3_ACCESS_KEY_ID = "AKIAEXAMPLE" }
  }

  expect_failures = [var.settings]
}

run "refuses_a_setting_the_runtime_owns" {
  command = plan

  variables {
    settings = { PORT = "8080" }
  }

  expect_failures = [var.settings]
}

run "refuses_an_origin_in_settings" {
  command = plan

  variables {
    settings = { APP_ORIGIN = "https://elsewhere.example.com" }
  }

  expect_failures = [var.settings]
}

run "refuses_a_signing_key_of_its_own" {
  command = plan

  variables {
    secrets = { SIGNING_KEY = "chosen" }
  }

  expect_failures = [var.secrets]
}
