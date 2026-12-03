mock_provider "aws" {
  override_data {
    target = data.aws_region.current
    values = { region = "eu-west-1" }
  }

  override_resource {
    target = aws_s3_bucket.this
    values = { id = "example-artifacts", arn = "arn:aws:s3:::example-artifacts" }
  }
}

variables {
  name = "example-artifacts"
}

run "blobs_url_and_keys" {
  assert {
    condition     = output.settings.BLOBS_URL == "s3://example-artifacts?region=eu-west-1"
    error_message = "BLOBS_URL must name the bucket and its region, as docs/deploy/README.md shows for AWS S3."
  }

  assert {
    condition     = output.secrets == { S3_ACCESS_KEY_ID = aws_iam_access_key.this.id, S3_SECRET_ACCESS_KEY = aws_iam_access_key.this.secret }
    error_message = "The S3 keys must be the bucket user's access key."
  }

  assert {
    condition = jsondecode(aws_iam_user_policy.this.policy).Statement == [
      { Effect = "Allow", Action = ["s3:ListBucket"], Resource = "arn:aws:s3:::example-artifacts" },
      { Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], Resource = "arn:aws:s3:::example-artifacts/*" },
    ]
    error_message = "The keys must reach this bucket alone, with list permission so a missing file is a 404."
  }
}
