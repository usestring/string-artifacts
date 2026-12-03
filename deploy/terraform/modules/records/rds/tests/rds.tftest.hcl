mock_provider "aws" {
  override_resource {
    target = aws_db_instance.this
    values = { address = "string-artifacts.abc.us-east-1.rds.amazonaws.com", port = 5432 }
  }
}

variables {
  vpc_id                     = "vpc-1"
  subnet_ids                 = ["subnet-1", "subnet-2"]
  allowed_security_group_ids = ["sg-runtime"]
}

run "store_url" {
  assert {
    condition     = output.secrets.STORE_URL == "postgres://artifacts:${random_password.this.result}@string-artifacts.abc.us-east-1.rds.amazonaws.com:5432/artifacts?sslmode=require"
    error_message = "STORE_URL must be the TLS Postgres URL docs/deploy/README.md describes."
  }

  assert {
    condition     = can(regex("^[A-Za-z0-9]{32}$", random_password.this.result))
    error_message = "The password must need no escaping inside a URL."
  }

  assert {
    condition     = aws_vpc_security_group_ingress_rule.runtime[0].referenced_security_group_id == "sg-runtime" && aws_vpc_security_group_ingress_rule.runtime[0].from_port == 5432
    error_message = "Only the runtime's security group may reach Postgres."
  }

  assert {
    condition     = !aws_db_instance.this.publicly_accessible && aws_db_instance.this.storage_encrypted
    error_message = "The database must be private and encrypted."
  }
}
