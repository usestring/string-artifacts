mock_provider "aws" {
  override_data {
    target = data.aws_region.current
    values = { region = "us-east-1" }
  }

  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:us-east-1:111111111111:loadbalancer/app/string-artifacts/1" }
  }

  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:us-east-1:111111111111:targetgroup/string-artifacts/1" }
  }

  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/string-artifacts-execution" }
  }

  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:us-east-1:111111111111:secret:string-artifacts-AbCdEf" }
  }

  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:us-east-1:111111111111:task-definition/string-artifacts:1" }
  }

  mock_resource "aws_ecs_cluster" {
    defaults = { id = "arn:aws:ecs:us-east-1:111111111111:cluster/string-artifacts" }
  }
}

variables {
  image                    = "ghcr.io/usestring/string-artifacts:1.0.0"
  app_host                 = "artifacts.example.com"
  content_host             = "artifacts-content.example.com"
  vpc_id                   = "vpc-1"
  load_balancer_subnet_ids = ["subnet-1", "subnet-2"]
  task_subnet_ids          = ["subnet-1", "subnet-2"]
  certificate_arn          = "arn:aws:acm:us-east-1:111111111111:certificate/1"
  settings                 = { BLOBS_URL = "s3://example-artifacts?region=us-east-1", AUTH_PROVIDER = "github" }
  secrets = {
    STORE_URL            = "postgres://artifacts:password@db.example.internal:5432/artifacts?sslmode=require"
    S3_ACCESS_KEY_ID     = "AKIAEXAMPLE"
    S3_SECRET_ACCESS_KEY = "s3-secret"
    AUTH_CLIENT_SECRET   = "client-secret"
  }
}

run "container" {
  assert {
    condition = {
      for variable in jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment : variable.name => variable.value
      } == {
      APP_ORIGIN       = "https://artifacts.example.com"
      CONTENT_ORIGIN   = "https://artifacts-content.example.com"
      TRUST_PROXY      = "true"
      MIGRATE_ON_START = "true"
      BLOBS_URL        = "s3://example-artifacts?region=us-east-1"
      AUTH_PROVIDER    = "github"
    }
    error_message = "The container's environment must be the settings with both origins, behind the load balancer."
  }

  assert {
    condition = {
      for secret in jsondecode(aws_ecs_task_definition.this.container_definitions)[0].secrets : secret.name => secret.valueFrom
      } == {
      for name in ["AUTH_CLIENT_SECRET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "SIGNING_KEY", "STORE_URL"] :
      name => "${aws_secretsmanager_secret.this[name].arn}:::${aws_secretsmanager_secret_version.this[name].version_id}"
    }
    error_message = "Each secret must reach the container from Secrets Manager, at the version just written."
  }

  assert {
    condition     = aws_secretsmanager_secret_version.this["STORE_URL"].secret_string == var.secrets.STORE_URL && aws_secretsmanager_secret.this["STORE_URL"].name == "string-artifacts/STORE_URL"
    error_message = "STORE_URL must be stored as given, under the setting's name."
  }

  assert {
    condition     = can(regex("^[0-9a-f]{64}$", aws_secretsmanager_secret_version.this["SIGNING_KEY"].secret_string))
    error_message = "SIGNING_KEY must be 32 random bytes in hex, as openssl rand -hex 32 makes."
  }

  assert {
    condition     = jsondecode(aws_ecs_task_definition.this.container_definitions)[0].portMappings[0].containerPort == 8787 && aws_lb_target_group.this.health_check[0].path == "/ready"
    error_message = "The load balancer must send traffic to 8787 once /ready answers."
  }

  assert {
    condition     = toset(jsondecode(aws_iam_role_policy.secrets.policy).Statement[0].Resource) == toset([for secret in aws_secretsmanager_secret.this : secret.arn])
    error_message = "The execution role must read the service's secrets and no others."
  }
}
