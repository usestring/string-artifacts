output "environment" {
  value = merge(var.settings, {
    APP_ORIGIN     = "https://${var.app_host}"
    CONTENT_ORIGIN = "https://${var.content_host}"
  })
  description = "The settings that are not secret, with both origins."
}

# WHY: a server behind the vendor's load balancer takes the client's address from it, and has no step of its own to
# migrate in before it starts.
output "server_environment" {
  value = merge(var.settings, {
    APP_ORIGIN       = "https://${var.app_host}"
    CONTENT_ORIGIN   = "https://${var.content_host}"
    TRUST_PROXY      = "true"
    MIGRATE_ON_START = "true"
  })
  description = "The environment for the server image behind a load balancer: the settings with both origins, TRUST_PROXY and MIGRATE_ON_START."
}

output "secret_names" {
  value       = sort(concat(nonsensitive(keys(var.secrets)), ["SIGNING_KEY"]))
  description = "The secret settings' names: those given, and SIGNING_KEY."
}

output "secrets" {
  value       = merge(var.secrets, { SIGNING_KEY = random_bytes.signing_key.hex })
  sensitive   = true
  description = "The secret settings, with SIGNING_KEY: 32 random bytes in hex, as openssl rand -hex 32 makes."
}
