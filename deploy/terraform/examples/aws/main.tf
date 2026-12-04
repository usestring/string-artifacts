# String Artifacts on AWS: ECS Fargate behind an Application Load Balancer, RDS Postgres and an S3 bucket, in a
# VPC of its own, with both hosts in a Route 53 zone. docs/deploy/terraform.md walks through it.

terraform {
  required_version = ">= 1.9"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.69.1"
    }
    random = {
      source  = "hashicorp/random"
      version = "3.9.1"
    }
  }
}

provider "aws" {
  region = var.region
}

data "aws_availability_zones" "available" {
  state = "available"
}

locals {
  zones = slice(data.aws_availability_zones.available.names, 0, 2)
  # WHY: password sign-in has no client, and a secret store refuses an empty value, so the secret goes only when set.
  client_secret = nonsensitive(var.auth_client_secret == "") ? {} : { AUTH_CLIENT_SECRET = var.auth_client_secret }
}

resource "aws_vpc" "this" {
  cidr_block           = "10.40.0.0/16"
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = { Name = "string-artifacts" }
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id
}

# The load balancer and the tasks. Tasks get public addresses rather than a NAT gateway; their security group
# admits only the load balancer.
resource "aws_subnet" "public" {
  count = 2

  vpc_id            = aws_vpc.this.id
  availability_zone = local.zones[count.index]
  cidr_block        = cidrsubnet(aws_vpc.this.cidr_block, 8, count.index)

  tags = { Name = "string-artifacts-public-${count.index}" }
}

# The database, with no route out.
resource "aws_subnet" "private" {
  count = 2

  vpc_id            = aws_vpc.this.id
  availability_zone = local.zones[count.index]
  cidr_block        = cidrsubnet(aws_vpc.this.cidr_block, 8, count.index + 10)

  tags = { Name = "string-artifacts-private-${count.index}" }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.this.id
  }
}

resource "aws_route_table_association" "public" {
  count = 2

  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

resource "aws_vpc_endpoint" "s3" {
  vpc_id          = aws_vpc.this.id
  service_name    = "com.amazonaws.${var.region}.s3"
  route_table_ids = [aws_route_table.public.id]
}

module "files" {
  source = "../../modules/files/s3"

  name          = var.bucket_name
  force_destroy = !var.deletion_protection
}

module "records" {
  source = "../../modules/records/rds"

  vpc_id                     = aws_vpc.this.id
  subnet_ids                 = aws_subnet.private[*].id
  allowed_security_group_ids = [module.runtime.security_group_id]
  deletion_protection        = var.deletion_protection
}

resource "aws_acm_certificate" "this" {
  domain_name               = var.app_host
  subject_alternative_names = [var.content_host]
  validation_method         = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "validation" {
  for_each = { for option in aws_acm_certificate.this.domain_validation_options : option.domain_name => option }

  zone_id         = var.route53_zone_id
  name            = each.value.resource_record_name
  type            = each.value.resource_record_type
  records         = [each.value.resource_record_value]
  ttl             = 300
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "this" {
  certificate_arn         = aws_acm_certificate.this.arn
  validation_record_fqdns = [for record in aws_route53_record.validation : record.fqdn]
}

module "runtime" {
  source = "../../modules/runtime/ecs-fargate"

  image                    = var.image
  app_host                 = var.app_host
  content_host             = var.content_host
  vpc_id                   = aws_vpc.this.id
  load_balancer_subnet_ids = aws_subnet.public[*].id
  task_subnet_ids          = aws_subnet.public[*].id
  assign_public_ip         = true
  certificate_arn          = aws_acm_certificate_validation.this.certificate_arn
  settings                 = merge(var.settings, module.files.settings)
  secrets                  = merge(module.records.secrets, module.files.secrets, local.client_secret)
}

resource "aws_route53_record" "host" {
  for_each = toset([var.app_host, var.content_host])

  zone_id = var.route53_zone_id
  name    = each.key
  type    = "A"

  alias {
    name                   = module.runtime.load_balancer_dns_name
    zone_id                = module.runtime.load_balancer_zone_id
    evaluate_target_health = false
  }
}
