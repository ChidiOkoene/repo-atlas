# Cedar Relay (fictional fixture)

This workspace is a fictional two-service catalog firm used to exercise RepoAtlas
Protobuf/gRPC, GraphQL, and Terraform extraction. It is not a production system
and contains no real credentials or third-party internal data.

Services:

- `catalog` — owns the item catalog, a gRPC API, and a GraphQL schema
- `storefront` — calls `catalog` over gRPC

Shared infrastructure is declared in `infra/main.tf`: Postgres, SQS, SNS, Pub/Sub,
and a Kubernetes deployment for `catalog`.
