# The settings every runtime hands the server: both origins, a generated SIGNING_KEY, and which names are secret.

terraform {
  required_version = ">= 1.9"

  required_providers {
    random = {
      source  = "hashicorp/random"
      version = ">= 3.6, < 4"
    }
  }
}

# Changing it signs everyone out: replace it with -replace on this resource.
resource "random_bytes" "signing_key" {
  length = 32
}
