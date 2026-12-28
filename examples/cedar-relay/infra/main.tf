# Fictional Cedar Relay infrastructure. Names are invented for tests only.

resource "aws_db_instance" "catalog" {
  identifier = "catalog-postgres"
  engine     = "postgres"
  tags = {
    Service = "catalog"
  }
}

resource "aws_sqs_queue" "catalog_events" {
  name = "catalog.events"
  tags = {
    Service = "catalog"
  }
}

resource "aws_sns_topic" "item_published" {
  name = "item.published"
}

resource "google_pubsub_topic" "item_fanout" {
  name = "item-fanout"
}

resource "azurerm_postgresql_flexible_server" "analytics" {
  name = "analytics-pg"
}

resource "kubernetes_deployment" "catalog" {
  metadata {
    name = "catalog"
  }
}
