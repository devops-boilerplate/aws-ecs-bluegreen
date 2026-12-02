# ----------------------------------------------------------------------------
# Aurora PostgreSQL Serverless v2
# ----------------------------------------------------------------------------
resource "aws_db_subnet_group" "db" {
  name       = "${local.name_prefix}-db"
  subnet_ids = aws_subnet.private[*].id

  tags = merge(local.tags, { Name = "${local.name_prefix}-db" })
}

resource "aws_security_group" "db" {
  name        = "${local.name_prefix}-db-sg"
  description = "Aurora PostgreSQL: reachable only from the proxy and migration tasks"
  vpc_id      = aws_vpc.main.id

  tags = merge(local.tags, { Name = "${local.name_prefix}-db-sg" })
}

resource "aws_security_group" "db_proxy" {
  name        = "${local.name_prefix}-db-proxy-sg"
  description = "RDS Proxy: app tasks in, Aurora out"
  vpc_id      = aws_vpc.main.id

  tags = merge(local.tags, { Name = "${local.name_prefix}-db-proxy-sg" })
}

resource "aws_security_group" "db_migrate" {
  name        = "${local.name_prefix}-db-migrate-sg"
  description = "Database migration task: direct Aurora access and Secrets Manager"
  vpc_id      = aws_vpc.main.id

  tags = merge(local.tags, { Name = "${local.name_prefix}-db-migrate-sg" })
}

resource "aws_vpc_security_group_ingress_rule" "db_from_proxy" {
  security_group_id            = aws_security_group.db.id
  description                  = "PostgreSQL from RDS Proxy"
  referenced_security_group_id = aws_security_group.db_proxy.id
  from_port                    = var.db_port
  to_port                      = var.db_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "db_from_migrate" {
  security_group_id            = aws_security_group.db.id
  description                  = "PostgreSQL from the migration task"
  referenced_security_group_id = aws_security_group.db_migrate.id
  from_port                    = var.db_port
  to_port                      = var.db_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "proxy_from_app" {
  security_group_id            = aws_security_group.db_proxy.id
  description                  = "PostgreSQL from application tasks"
  referenced_security_group_id = aws_security_group.ecs_tasks.id
  from_port                    = var.db_port
  to_port                      = var.db_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "app_to_proxy" {
  security_group_id            = aws_security_group.ecs_tasks.id
  description                  = "PostgreSQL to RDS Proxy"
  referenced_security_group_id = aws_security_group.db_proxy.id
  from_port                    = var.db_port
  to_port                      = var.db_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "proxy_to_db" {
  security_group_id            = aws_security_group.db_proxy.id
  description                  = "PostgreSQL to Aurora"
  referenced_security_group_id = aws_security_group.db.id
  from_port                    = var.db_port
  to_port                      = var.db_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "migrate_to_db" {
  security_group_id            = aws_security_group.db_migrate.id
  description                  = "PostgreSQL to Aurora"
  referenced_security_group_id = aws_security_group.db.id
  from_port                    = var.db_port
  to_port                      = var.db_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "migrate_https" {
  security_group_id = aws_security_group.db_migrate.id
  description       = "HTTPS to Secrets Manager"
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "migrate_dns_udp" {
  security_group_id = aws_security_group.db_migrate.id
  description       = "DNS"
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 53
  to_port           = 53
  ip_protocol       = "udp"
}

resource "aws_vpc_security_group_egress_rule" "migrate_dns_tcp" {
  security_group_id = aws_security_group.db_migrate.id
  description       = "DNS over TCP"
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 53
  to_port           = 53
  ip_protocol       = "tcp"
}

resource "aws_rds_cluster_parameter_group" "db" {
  name   = "${local.name_prefix}-db"
  family = "aurora-postgresql17"

  parameter {
    name         = "rds.force_ssl"
    value        = "1"
    apply_method = "pending-reboot"
  }

  tags = merge(local.tags, { Name = "${local.name_prefix}-db" })
}

resource "aws_rds_cluster" "db" {
  cluster_identifier              = local.name_prefix
  engine                          = "aurora-postgresql"
  engine_mode                     = "provisioned"
  engine_version                  = var.db_engine_version
  database_name                   = var.db_name
  master_username                 = var.db_master_username
  manage_master_user_password     = true
  db_subnet_group_name            = aws_db_subnet_group.db.name
  vpc_security_group_ids          = [aws_security_group.db.id]
  db_cluster_parameter_group_name = aws_rds_cluster_parameter_group.db.name
  port                            = var.db_port

  storage_encrypted            = true
  backup_retention_period      = var.db_backup_retention_days
  copy_tags_to_snapshot        = true
  deletion_protection          = var.db_deletion_protection
  skip_final_snapshot          = var.db_skip_final_snapshot
  final_snapshot_identifier    = var.db_skip_final_snapshot ? null : "${local.name_prefix}-final"
  preferred_backup_window      = "02:00-03:00"
  preferred_maintenance_window = "sun:03:00-sun:04:00"

  enabled_cloudwatch_logs_exports     = ["postgresql"]
  iam_database_authentication_enabled = true
  apply_immediately                   = false

  serverlessv2_scaling_configuration {
    min_capacity = var.db_min_acu
    max_capacity = var.db_max_acu
  }

  tags = merge(local.tags, { Name = local.name_prefix })
}

resource "aws_rds_cluster_instance" "db" {
  count = var.db_instance_count

  identifier         = "${local.name_prefix}-${count.index + 1}"
  cluster_identifier = aws_rds_cluster.db.id
  instance_class     = "db.serverless"
  engine             = aws_rds_cluster.db.engine
  engine_version     = aws_rds_cluster.db.engine_version
  promotion_tier     = count.index
  availability_zone  = data.aws_availability_zones.available.names[count.index % 2]

  performance_insights_enabled          = true
  performance_insights_retention_period = 7
  auto_minor_version_upgrade            = true
  publicly_accessible                   = false

  tags = merge(local.tags, { Name = "${local.name_prefix}-${count.index + 1}" })
}

# ----------------------------------------------------------------------------
# RDS Proxy: end-to-end IAM authentication
# ----------------------------------------------------------------------------
resource "aws_iam_role" "db_proxy" {
  name = "${local.name_prefix}-db-proxy"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "rds.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })

  tags = local.tags
}

resource "aws_iam_role_policy" "db_proxy" {
  name = "connect"
  role = aws_iam_role.db_proxy.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "rds-db:connect"
      Resource = "arn:${local.partition}:rds-db:${local.region}:${local.account_id}:dbuser:${aws_rds_cluster.db.cluster_resource_id}/${var.db_app_username}"
    }]
  })
}

resource "aws_db_proxy" "db" {
  name                   = local.name_prefix
  engine_family          = "POSTGRESQL"
  role_arn               = aws_iam_role.db_proxy.arn
  default_auth_scheme    = "IAM_AUTH"
  require_tls            = true
  idle_client_timeout    = 1800
  debug_logging          = false
  vpc_subnet_ids         = aws_subnet.private[*].id
  vpc_security_group_ids = [aws_security_group.db_proxy.id]

  tags = merge(local.tags, { Name = local.name_prefix })
}

resource "aws_db_proxy_default_target_group" "db" {
  db_proxy_name = aws_db_proxy.db.name

  connection_pool_config {
    max_connections_percent      = 100
    max_idle_connections_percent = 50
    connection_borrow_timeout    = 120
  }
}

resource "aws_db_proxy_target" "db" {
  db_proxy_name         = aws_db_proxy.db.name
  target_group_name     = aws_db_proxy_default_target_group.db.name
  db_cluster_identifier = aws_rds_cluster.db.cluster_identifier
}

# ----------------------------------------------------------------------------
# Alarms and dashboard
# ----------------------------------------------------------------------------
locals {
  db_writer_alarms = {
    cpu = {
      metric     = "CPUUtilization"
      threshold  = 80
      comparison = "GreaterThanThreshold"
    }
    acu = {
      metric     = "ACUUtilization"
      threshold  = 80
      comparison = "GreaterThanThreshold"
    }
    connections = {
      metric     = "DatabaseConnections"
      threshold  = 80
      comparison = "GreaterThanThreshold"
    }
  }

  db_cluster_alarms = {
    volume_bytes_used = {
      metric     = "VolumeBytesUsed"
      threshold  = 100 * 1024 * 1024 * 1024
      comparison = "GreaterThanThreshold"
    }
  }

  proxy_alarms = {
    client_connections = {
      metric     = "ClientConnections"
      threshold  = 80
      comparison = "GreaterThanThreshold"
      statistic  = "Sum"
    }
    database_connections = {
      metric     = "DatabaseConnections"
      threshold  = 80
      comparison = "GreaterThanThreshold"
      statistic  = "Sum"
    }
    borrow_latency = {
      metric = "DatabaseConnectionsBorrowLatency"
      # 1 second, in microseconds
      threshold  = 1000000
      comparison = "GreaterThanThreshold"
      statistic  = "Average"
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "db_writer" {
  for_each = local.db_writer_alarms

  alarm_name          = "${local.name_prefix}-db-${each.key}"
  namespace           = "AWS/RDS"
  metric_name         = each.value.metric
  dimensions          = { DBInstanceIdentifier = aws_rds_cluster_instance.db[0].identifier }
  comparison_operator = each.value.comparison
  threshold           = each.value.threshold
  evaluation_periods  = 2
  period              = 300
  statistic           = "Average"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]

  tags = local.tags
}

resource "aws_cloudwatch_metric_alarm" "db_cluster" {
  for_each = local.db_cluster_alarms

  alarm_name          = "${local.name_prefix}-db-${each.key}"
  namespace           = "AWS/RDS"
  metric_name         = each.value.metric
  dimensions          = { DBClusterIdentifier = aws_rds_cluster.db.cluster_identifier }
  comparison_operator = each.value.comparison
  threshold           = each.value.threshold
  evaluation_periods  = 2
  period              = 300
  statistic           = "Average"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]

  tags = local.tags
}

resource "aws_cloudwatch_metric_alarm" "db_proxy" {
  for_each = local.proxy_alarms

  alarm_name          = "${local.name_prefix}-db-proxy-${each.key}"
  namespace           = "AWS/RDS"
  metric_name         = each.value.metric
  dimensions          = { ProxyName = aws_db_proxy.db.name }
  comparison_operator = each.value.comparison
  threshold           = each.value.threshold
  evaluation_periods  = 2
  period              = 300
  statistic           = each.value.statistic
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]

  tags = local.tags
}

resource "aws_cloudwatch_dashboard" "db" {
  dashboard_name = "${local.name_prefix}-db"

  dashboard_body = jsonencode({
    widgets = [
      {
        type   = "metric"
        x      = 0
        y      = 0
        width  = 12
        height = 6
        properties = {
          title  = "Aurora CPU"
          region = local.region
          period = 300
          stat   = "Average"
          metrics = [
            ["AWS/RDS", "CPUUtilization", "DBClusterIdentifier", aws_rds_cluster.db.cluster_identifier],
            ["AWS/RDS", "CPUUtilization", "DBInstanceIdentifier", aws_rds_cluster_instance.db[0].identifier],
          ]
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 0
        width  = 12
        height = 6
        properties = {
          title  = "Aurora capacity"
          region = local.region
          period = 300
          stat   = "Average"
          metrics = [
            ["AWS/RDS", "ServerlessDatabaseCapacity", "DBClusterIdentifier", aws_rds_cluster.db.cluster_identifier],
          ]
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 6
        width  = 12
        height = 6
        properties = {
          title  = "Connections"
          region = local.region
          period = 300
          stat   = "Average"
          metrics = [
            ["AWS/RDS", "DatabaseConnections", "DBClusterIdentifier", aws_rds_cluster.db.cluster_identifier],
            ["AWS/RDS", "ClientConnections", "ProxyName", aws_db_proxy.db.name, { stat = "Sum" }],
            ["AWS/RDS", "DatabaseConnections", "ProxyName", aws_db_proxy.db.name, { stat = "Sum" }],
          ]
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 6
        width  = 12
        height = 6
        properties = {
          title  = "Proxy borrow latency"
          region = local.region
          period = 300
          stat   = "Average"
          metrics = [
            ["AWS/RDS", "DatabaseConnectionsBorrowLatency", "ProxyName", aws_db_proxy.db.name],
          ]
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 12
        width  = 24
        height = 6
        properties = {
          title  = "Aurora storage used"
          region = local.region
          period = 300
          stat   = "Average"
          metrics = [
            ["AWS/RDS", "VolumeBytesUsed", "DBClusterIdentifier", aws_rds_cluster.db.cluster_identifier],
          ]
        }
      },
    ]
  })
}
