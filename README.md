# RepoAtlas

RepoAtlas is a firm-level multi-repo onboarding and architecture platform.

It is built to ingest a company's service repositories and infrastructure configs, recover how those services actually talk to each other, and emit one portable Markdown + diagram vault per firm. The long-term product has two layers:

1. **Human onboarding and living architecture.** Cross-service Architecture Reference Documents (ARDs), drift detection, and per-service first-week guides.
2. **Agent and ops interfaces.** A queryable cross-repo graph, structured JSON for coding agents, PR blast-radius analysis, and an operational dependency graph.

This repository currently implements **Milestone 1**, **Milestone 2a**, **Milestone 2b**, **Milestone 3a**, and **Milestone 3b**: a working local CLI that syncs repositories from `repo-atlas.yaml`, scans a workspace, builds `atlas-graph.json`, writes an Obsidian/Git-friendly vault, answers service-level blast-radius queries, reports architecture drift, serves a read-only MCP interface for coding agents, maps a PR diff onto downstream blast radius, extracts Protobuf/gRPC, GraphQL, and Terraform contracts, exports a self-contained HTML Atlas Explorer, and publishes a reusable GitHub Action for sticky pull request comments.

## Current status

Implemented now:

- Multi-repo workspace discovery from package manifests (`package.json`, `pyproject.toml`, `go.mod`, `requirements.txt`, `pom.xml`, `build.gradle`, `Cargo.toml`, Dockerfiles), including shallow nested manifests and npm/pnpm/yarn/turbo workspace packages
- Deterministic static ingestion of workspace and repo-local Compose files, Kubernetes YAML, OpenAPI specs, Protobuf/gRPC services, GraphQL schemas, Terraform resources, and source-level HTTP / gRPC / queue / datastore references
- File path + line evidence on extracted edges
- Structured ingest warnings for skipped folders, malformed files, sanitized names, and ID collisions
- Normalized `atlas-graph.json` with services, datastores, queues/topics, external APIs, and typed edges
- Vault generation: firm index, `ARD.md` with Mermaid diagrams, contract matrix, per-service overview, dependency/blast-radius pages, and `FIRST-WEEK-GUIDE.md`
- CLI: `repo-atlas sync`, `repo-atlas ingest`, `repo-atlas blast-radius`, `repo-atlas drift`, `repo-atlas export-html`, `repo-atlas mcp`, `repo-atlas pr-impact`, and `repo-atlas pr-comment`
- Config-driven multi-repo sync from `repo-atlas.yaml` / `.yml` / `.json`, including optional `ingest` and `export-html` chaining
- Architecture drift detection between two `atlas-graph.json` snapshots, including automatic `DRIFT.md` generation when re-ingesting into an existing vault
- Read-only stdio MCP server with tools for listing services, service overviews, blast radius, path tracing, shared contracts, and architecture search
- PR-diff blast-radius analysis from `--files`, a unified diff, or a git range, with Markdown or JSON output
- Reusable GitHub Action that posts one sticky pull request comment with blast radius and optional architecture drift
- Self-contained HTML Atlas Explorer (`export-html`) with an interactive SVG graph, blast-radius highlighting, contracts table, onboarding guides, and optional drift view
- GitHub Actions CI on Node 20 and 22
- Fictional Harbor Market fixture under `examples/harbor-market`, Cedar Relay fixture under `examples/cedar-relay`, and automated tests

Not implemented yet (planned for later milestones):

- Runtime tracing, service execution, or production telemetry
- Auth, multi-tenant hosting, or a hosted web UI

Extraction is static and heuristic. It does not compile or run the scanned services. False negatives are expected for highly dynamic clients, generated code, and unconventional config layouts.

## Quickstart

Requirements: Node.js 20+ and npm.

```bash
npm install
npm run build
npm test
```

Sync repositories listed in a manifest, then ingest:

```bash
node dist/cli.js sync --config examples/repo-atlas.yaml --workspace ./workspace --dry-run
node dist/cli.js sync --config ./repo-atlas.yaml --ingest --export-html
```

`repo-atlas.yaml` lists each repository `url`, optional `name`, `ref`, and `depth` (`1` by default, `0` for a full clone). `--workspace` / `--out` override the manifest workspace. `--only name1,name2` syncs a subset. Existing checkouts are fetched and fast-forwarded only when the working tree is clean; dirty trees and non-git directories are left untouched. Credentials embedded in git URLs are redacted from logs and JSON output.

Ingest the sample firm and write a vault:

```bash
node dist/cli.js ingest examples/harbor-market --out ./vault
# refuse writing onto the workspace unless --force is passed
```

Query blast radius from the generated graph:

```bash
node dist/cli.js blast-radius ./vault/atlas-graph.json orders
```

Compare two graph snapshots:

```bash
node dist/cli.js drift ./vault-old/atlas-graph.json ./vault/atlas-graph.json
node dist/cli.js drift ./old.json ./new.json --json
node dist/cli.js drift ./old.json ./new.json --out ./DRIFT.md --fail-on-drift
```

Re-running `ingest` into an existing vault loads the previous `atlas-graph.json`, writes `DRIFT.md`, and links that report from the vault `README.md` and `ARD.md`. The first ingest records a baseline. If the previous graph file exists but cannot be parsed, ingest warns and starts a fresh baseline. `drift --out` requires a path and will not overwrite either input graph.

Start the read-only MCP server for a coding agent:

```bash
node dist/cli.js mcp --graph ./vault/atlas-graph.json
node dist/cli.js mcp --vault ./vault
```

Example MCP client config:

```json
{
  "mcpServers": {
    "repo-atlas": {
      "command": "node",
      "args": ["/absolute/path/to/repo-atlas/dist/cli.js", "mcp", "--vault", "/absolute/path/to/vault"]
    }
  }
}
```

Map a pull request onto downstream impact:

```bash
node dist/cli.js pr-impact ./vault/atlas-graph.json --files orders/openapi.yaml,orders/app/main.py
node dist/cli.js pr-impact ./vault/atlas-graph.json --diff ./pr.diff --json
node dist/cli.js pr-impact ./vault/atlas-graph.json --git-range origin/main..HEAD --repo-root . --out ./pr-impact.md
node dist/cli.js pr-comment --graph ./vault/atlas-graph.json --base-ref origin/main --head-ref HEAD --comment-mode none
```

## GitHub Action

Every pull request can get one sticky RepoAtlas comment. Copy [`examples/workflows/repo-atlas-pr-impact.yml`](examples/workflows/repo-atlas-pr-impact.yml) and see [docs/GITHUB_ACTION.md](docs/GITHUB_ACTION.md).

```yaml
permissions:
  contents: read
  pull-requests: write

steps:
  - uses: actions/checkout@v4
    with:
      fetch-depth: 0
  - uses: ChidiOkoene/repo-atlas@main
    with:
      workspace: .
      comment-mode: sticky
```

`graph` is required unless `workspace` is set. Optional inputs include `previous-graph`, `fail-on-risk`, and `comment-mode` (`sticky`, `new`, or `none`).

Export a vault, or a standalone graph file, to a single offline HTML explorer:

```bash
node dist/cli.js export-html ./vault
node dist/cli.js export-html ./vault --out ./atlas.html
node dist/cli.js export-html --graph ./vault/atlas-graph.json --out ./atlas.html
```

Open the generated file in a browser via `file://`. The explorer embeds the graph, `DRIFT.md` when present, and per-service `FIRST-WEEK-GUIDE.md` / `README.md` content. It does not load scripts, styles, or fonts from the network.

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
  DRIFT.md                  # architecture drift versus the previous snapshot
  atlas-graph.json          # normalized graph with evidence
  atlas.html                # optional HTML explorer from export-html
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

It exists only to exercise ingest, vault generation, blast radius, drift detection, MCP queries, PR impact analysis, and HTML export. It is not a production system.

`examples/repo-atlas.yaml` is a fictional multi-repo sync manifest for Harbor Market-style services. The URLs are examples only.

`examples/cedar-relay` is a second fictional fixture for Milestone 3a:

- `catalog` — Protobuf/gRPC and GraphQL contracts
- `storefront` — gRPC client of `catalog`
- `infra/main.tf` — Postgres, SQS, SNS, Pub/Sub, and a Kubernetes deployment

It is not a production system.

## Architecture

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for component boundaries, the domain model, pipeline stages, and open decisions. GitHub Action usage is in [docs/GITHUB_ACTION.md](docs/GITHUB_ACTION.md).

## Development

```bash
npm run typecheck
npm run build
npm test
```

## License

MIT. See [LICENSE](LICENSE).
