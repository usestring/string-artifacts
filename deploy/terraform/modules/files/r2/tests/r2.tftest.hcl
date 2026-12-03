mock_provider "cloudflare" {
  override_resource {
    # WHY: OpenTofu before 1.13 refuses an instance key such as [0] here, and the resource has at most one instance.
    target = cloudflare_account_token.s3
    values = { id = "token-id", value = "token-value" }
  }
}

variables {
  account_id = "0123456789abcdef"
}

run "bound_by_the_worker" {
  assert {
    condition     = output.jurisdiction == null
    error_message = "A bucket in the default jurisdiction is bound without one."
  }

  assert {
    condition     = length(cloudflare_account_token.s3) == 0 && length(output.secrets) == 0
    error_message = "A bucket the Worker binds needs no S3 keys."
  }

  assert {
    condition     = output.bucket_name == jsondecode(replace(file("../../../../../wrangler.jsonc"), "/(?m)^\\s*//.*$/", "")).r2_buckets[0].bucket_name
    error_message = "The default name must be the bucket wrangler.jsonc binds, so Wrangler and Terraform name one bucket."
  }
}

run "s3_keys" {
  variables {
    s3_credentials = true
  }

  assert {
    condition     = output.settings.BLOBS_URL == "s3://string-artifacts?endpoint=https://0123456789abcdef.r2.cloudflarestorage.com&region=auto"
    error_message = "BLOBS_URL must be R2's S3 endpoint, as docs/deploy/README.md shows."
  }

  assert {
    condition     = output.secrets == tomap({ S3_ACCESS_KEY_ID = "token-id", S3_SECRET_ACCESS_KEY = sha256("token-value") })
    error_message = "R2's S3 keys are the token's ID and the SHA-256 of its value."
  }

  assert {
    condition = (
      cloudflare_account_token.s3[0].policies[0].resources == jsonencode({ "com.cloudflare.edge.r2.bucket.0123456789abcdef_default_string-artifacts" = "*" })
      && toset([for group in cloudflare_account_token.s3[0].policies[0].permission_groups : group.id]) == toset(["6a018a9f2fc74eb6b293b0c548f38b39", "2efd5506f9c8494dacb1fa10a3e7d5b6"])
    )
    error_message = "The token must reach this bucket's objects and nothing else."
  }
}

run "eu_jurisdiction" {
  variables {
    s3_credentials = true
    jurisdiction   = "eu"
  }

  assert {
    condition     = output.settings.BLOBS_URL == "s3://string-artifacts?endpoint=https://0123456789abcdef.eu.r2.cloudflarestorage.com&region=auto"
    error_message = "A jurisdiction's bucket is reached through that jurisdiction's endpoint."
  }

  assert {
    condition     = strcontains(cloudflare_account_token.s3[0].policies[0].resources, "0123456789abcdef_eu_string-artifacts")
    error_message = "The token's resource names the bucket's jurisdiction."
  }

  assert {
    condition     = output.jurisdiction == "eu"
    error_message = "The Worker's binding must name the bucket's jurisdiction."
  }
}
