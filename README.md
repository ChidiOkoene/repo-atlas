# RepoAtlas

RepoAtlas is a firm-level multi-repo onboarding and architecture platform.

It is built to ingest a company's service repositories and infrastructure configs, recover how those services actually talk to each other, and emit one portable Markdown + diagram vault per firm. The long-term product has two layers:

1. **Human onboarding and living architecture.** Cross-service Architecture Reference Documents (ARDs), drift detection, and per-service first-week guides.
2. **Agent and ops interfaces.** A queryable cross-repo graph, structured JSON for coding agents, PR blast-radius analysis, and an operational dependency graph.

This repository currently implements **Milestone 1**: a working local CLI that scans a workspace, builds `atlas-graph.json`, writes an Obsidian/Git-friendly vault, and answers service-level blast-radius queries.

## Milestone 1 status

Implemented now:

- Multi-repo workspace discovery from package manifests (`package.json`, `pyproject.toml`, `go.mod`, `requirements.txt`, `pom.xml`, `build.gradle`, `Cargo.toml`, Dockerfiles), including shallow nested manifests and npm/pnpm/yarn/turbo workspace packages
- Deterministic static ingestion of workspace and repo-local Compose files, Kubernetes YAML, OpenAPI specs, and source-level HTTP / queue / datastore references
- File path + line evidence on extracted edges
- Structured ingest warnings for skipped folders, malformed files, sanitized names, and ID collisions
- Normalized `atlas-graph.json` with services, datastores, queues/topics, external APIs, and typed edges
- Vault generation: firm index, `ARD.md` with Mermaid diagrams, contract matrix, per-service overview, dependency/blast-radius pages, and `FIRST-WEEK-GUIDE.md`
- CLI: `repo-atlas ingest` and `repo-atlas blast-radius`
- Fictional Harbor Market fixture under `examples/harbor-market` and automated tests

Not implemented yet (planned for later milestones):

- Continuous drift detection against a recorded architecture model (`DriftEvent` exists in the domain model only)
- MCP server / agent runtime (Milestone 1 writes structured JSON that a later MCP adapter can serve)
- PR blast-radius from a Git diff or GitHub check
- Deep Terraform, protobuf, and gRPC extraction
- Runtime tracing, service execution, or production telemetry
- Auth, multi-tenant hosting, or a web UI

Extraction is static and heuristic. It does not compile or run the scanned services. False negatives are expected for highly dynamic clients, generated code, and unconventional config layouts.

## Quickstart

Requirements: Node.js 20+ and npm.

```bash
npm install
npm run build
npm test
```

Ingest the sample firm and write a vault:

```bash
node dist/cli.js ingest examples/harbor-market --out ./vault
# refuse writing onto the workspace unless --force is passed
```

Query blast radius from the generated graph:

```bash
node dist/cli.js blast-radius ./vault/atlas-graph.json orders
```

Optional flags:

```bash
node dist/cli.js blast-radius ./vault/atlas-graph.json orders --json
node dist/cli.js blast-radius ./vault/atlas-graph.json orders --files orders/app/main.py
```

After `npm run build`, the same commands work as `npx repo-atlas ...` from this package, or `repo-atlas ...` if the package is linked.

## Vault layout

```text
vault/
  README.md                 # firm index
  ARD.md                    # cross-service architecture reference
  CONTRACTS.md              # shared contract matrix
  atlas-graph.json          # normalized graph with evidence
  services/<service>/
    README.md               # architecture overview
    DEPENDENCIES.md         # upstream/downstream + blast radius
    FIRST-WEEK-GUIDE.md     # generated onboarding guide
```

Open the vault in Obsidian or any Markdown browser. Mermaid diagrams render in GitHub and Obsidian.

## Workspace shape

Point `ingest` at a directory whose children are service repositories, with shared infra at the workspace root:

```text
my-firm/
  atlas.config.json         # optional: { "firm": "My Firm" }
  docker-compose.yml
  k8s/*.yaml
  gateway/
  orders/
  payments/
  notifications/
```

Each child directory with a recognized manifest is treated as a service repository. Image-only Compose/Kubernetes workloads such as Postgres, Redis, and Kafka become datastore or queue nodes.

## Sample fixture

`examples/harbor-market` is a fictional four-service e-commerce firm:

- `gateway` — public HTTP edge
- `orders` — order API, Postgres, `order.created`
- `payments` — charges, Postgres, Redis, `payment.completed`, external HTTP API
- `notifications` — Kafka worker

It exists only to exercise Milestone 1. It is not a production system.

## Architecture

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for component boundaries, the domain model, pipeline stages, and open decisions.

## Development

```bash
npm run typecheck
npm run build
npm test
```

## License

MIT. See [LICENSE](LICENSE).
