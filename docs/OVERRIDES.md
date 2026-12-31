# Workspace overrides

RepoAtlas reads optional manual overrides and hostname aliases from `repo-atlas.yaml`, `repo-atlas.yml`, or `repo-atlas.json` in the ingest workspace root. The same `overrides` and `aliases` objects are allowed on a sync manifest; `sync` ignores them, and `ingest` applies them.

Overrides never invent evidence from private source. Each added edge is recorded with extractor `manual-override` and file `repo-atlas.yaml`.

## Schema

```yaml
overrides:
  edges:
    add:
      - from: writer-service          # service, datastore, or queue name or id
        to: reader-service
        kind: manual-override         # any registered edge kind
        contract: optional-label
        resource: optional-resource
        confidence: 1
    remove:
      - from: gateway
        to: payments
        kind: http                    # optional; omit to remove every edge between the pair
        contract: optional-label      # optional
    relabel:
      - from: orders
        to: postgres
        kind: db-access               # optional matcher
        newKind: data-read            # defaults to manual-override when omitted
        newFrom: orders               # optional
        newTo: postgres               # optional
        resource: orders
  layers:
    knowledge-loader: ingestion
    feature-pipeline: processing
    rag-api: processing
    query-api: serving
    warehouse: storage
```

Layer values must be one of `ingestion`, `storage`, `processing`, or `serving`.

## Hostname aliases

```yaml
aliases:
  api.harbor.test: orders
  orders.prod.example: orders
```

Each key is a hostname or domain. The value is a discovered service name or id. Ingest registers the hostname so `fetch("https://api.harbor.test/...")` and public `EXPO_PUBLIC_*` / `NEXT_PUBLIC_*` defaults resolve to that service instead of an external node.

## What overrides do not do

- They do not change extractor heuristics for files that were never scanned.
- They do not create nodes. `from` and `to` must already resolve to a discovered service, datastore, or queue.
- Invalid entries are skipped with an `overrides-parse` or `override-unresolved` warning.
- Hostname aliases do not create services. An alias whose target is missing produces an `alias-unresolved` warning.
