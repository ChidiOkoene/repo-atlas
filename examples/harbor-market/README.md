# Harbor Market (fictional fixture)

This workspace is a fictional four-service e-commerce firm used to exercise RepoAtlas
Milestone 1. It is not a production system and contains no real credentials.

Services:

- `gateway` — public HTTP edge
- `orders` — order lifecycle and `order.created` events
- `payments` — charges, Postgres ledger, Redis idempotency, `payment.completed` events
- `notifications` — Kafka worker that emails customers

Shared infrastructure: Postgres, Redis, Kafka.
