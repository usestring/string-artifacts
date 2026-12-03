output "app_origin" {
  value       = module.settings.environment.APP_ORIGIN
  description = "APP_ORIGIN."
}

output "content_origin" {
  value       = module.settings.environment.CONTENT_ORIGIN
  description = "CONTENT_ORIGIN."
}

output "load_balancer_dns_name" {
  value       = aws_lb.this.dns_name
  description = "Where both hosts' DNS records point."
}

output "load_balancer_zone_id" {
  value       = aws_lb.this.zone_id
  description = "The load balancer's Route 53 zone, for alias records."
}

output "security_group_id" {
  value       = aws_security_group.tasks.id
  description = "The tasks' security group, for the database to admit."
}

output "secret_arns" {
  value       = { for name, secret in aws_secretsmanager_secret.this : name => secret.arn }
  description = "The Secrets Manager secret behind each secret setting."
}
