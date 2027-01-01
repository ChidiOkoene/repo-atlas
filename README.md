<div align="center">

![RepoAtlas — One living atlas for every microservice your firm ships](docs/assets/banner.png)

RepoAtlas syncs a multi-repo workspace, recovers how services actually talk to each other, and writes a portable architecture vault: Markdown, diagrams, a queryable graph, and an offline HTML explorer.

[![CI](https://github.com/ChidiOkoene/repo-atlas/actions/workflows/ci.yml/badge.svg)](https://github.com/ChidiOkoene/repo-atlas/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](package.json)
[![Local-first](https://img.shields.io/badge/local--first-zero%20SaaS-0f8f82.svg)](#60-second-quickstart)

</div>

## Watch RepoAtlas in Action

- **[90-second quick demo](https://youtu.be/SF3_iPOV2h0)** — End-to-end tour of multi-repo ingest, generated vault docs, offline HTML Atlas Explorer, drift detection, PR blast radius, and MCP.
- **[7-minute walkthrough](https://youtu.be/20H6DTn1QOk)** — Deep dive covering `repo-atlas.yaml` multi-repo sync, `ARD.md`/`CONTRACTS.md`/`FIRST-WEEK-GUIDE.md`, Explorer blast-radius tracing, Protobuf/gRPC/GraphQL/Terraform extractors, `DRIFT.md`, the reusable GitHub Action, and coding-agent MCP integration.

## Why RepoAtlas

Single-repo wikis describe one service at a time. Hosted internal developer portals usually want agents, accounts, and a control plane. RepoAtlas sits in between: point it at a folder of repositories and infrastructure configs, and it compiles one firm-wide atlas you can open in Git, Obsidian, a browser, CI, or a coding agent.

## What it ships

| Capability | What you get |
| --- | --- |
| **Multi-repo ingest** | `repo-atlas sync` clones or updates repos listed in `repo-atlas.yaml`. `repo-atlas ingest` scans REST/OpenAPI, Protobuf/gRPC, GraphQL, Kafka/queues, Docker Compose, Kubernetes, Terraform, Qdrant, BigQuery, GCS, S3, dbt, and Google Cloud Workflows. |
| **Living architecture vault** | Firm-wide `ARD.md`, `CONTRACTS.md`, Mermaid diagrams, and a per-service `FIRST-WEEK-GUIDE.md` onboarding vault. |
| **Architecture drift** | Re-ingest writes `DRIFT.md`. `repo-atlas drift --fail-on-drift` compares two `atlas-graph.json` snapshots and can fail CI. |
| **Offline Atlas Explorer** | `repo-atlas export-html` writes one self-contained HTML file with an ELK layered graph, layer swimlanes, focus mode, evidence details, contracts, onboarding, drift, and light/dark themes. |
| **MCP for coding agents** | `repo-atlas mcp` is a local stdio server with six read-only tools: `list_services`, `get_service_overview`, `get_blast_radius`, `trace_path`, `get_shared_contracts`, and `search_architecture`. |
| **PR blast radius** | `repo-atlas pr-impact` maps a file list, unified diff, or git range onto downstream services. The reusable GitHub Action in `action.yml` posts or updates one sticky pull request comment. |

Extraction is static and heuristic. RepoAtlas reads source and config; it does not compile, run, or trace the scanned services. Dynamic clients, generated code, and unusual layouts can produce missed edges.

![Cedar Relay Atlas Explorer in dark theme, showing gRPC, GraphQL, and infrastructure chips](docs/assets/explorer-graph-dark.png)

*Cedar Relay is a second fictional fixture for Protobuf/gRPC, GraphQL, and Terraform.*

![Contracts tab listing REST, gRPC, GraphQL, queue, and datastore contracts with file and line evidence](docs/assets/explorer-contracts.png)

*Contracts tab from the Harbor Market vault. Evidence is `file:line` from the scanned workspace.*

## 60-second quickstart

Requirements: Node.js 20+ and npm. The package is not published to the public npm registry; run it from a clone.

```bash
git clone https://github.com/ChidiOkoene/repo-atlas.git
cd repo-atlas
npm ci
npm run build
node dist/cli.js ingest examples/harbor-market --out ./vault
node dist/cli.js export-html ./vault
```

Open `vault/atlas.html` in a browser via `file://`. The explorer embeds the graph, vault pages, layout engine, fonts, and icons. It does not load scripts, styles, or fonts from the network.

## Explorer

`repo-atlas export-html` writes a single offline HTML file. The graph uses a bundled ELK layered layout, top to bottom, with orthogonal edges and labelled swimlanes. The explorer draws flow from external clients to serving, then processing, then ingestion, with storage at the bottom. Empty layers are omitted. Parallel edges with the same source, target, and kind are drawn once, with a count badge. When several services share a repo or domain folder, they sit inside a compound container. Services, datastores, queues, and externals use distinct shapes. Selecting a node highlights upstream and downstream neighbors and opens a details panel with contracts, blast radius, confidence, resource counts, and `file:line` evidence.

elkjs is embedded under the Eclipse Public License 2.0. Each generated HTML file includes the license notice and a source offer. See `NOTICE.md` and `docs/THIRD_PARTY.md`.

The canvas supports pan, zoom, zoom-to-fit, a minimap, search, and filters for node kind, layer, protocol, edge kind, and inferred edges. Light and dark themes follow `prefers-color-scheme` and a toggle. The current view can be downloaded as SVG or PNG.

![Harbor Market Atlas Explorer in light theme, fitted with external, serving, processing, and storage bands](docs/assets/explorer-graph-light.png)

*Harbor Market is a fictional fixture in this repository. The screenshot is a real `export-html` render from the current CLI.*

The Northstar fixture is a monorepo with two services under `services/`, which produces a compound container:

```bash
node dist/cli.js ingest examples/northstar --out ./vault-northstar
node dist/cli.js export-html ./vault-northstar
```

![Northstar Atlas Explorer showing checkout and catalog inside a services compound container](docs/assets/explorer-compound.png)

Try the second fixture the same way:

```bash
node dist/cli.js ingest examples/cedar-relay --out ./vault-cedar
node dist/cli.js export-html ./vault-cedar
```

Query blast radius and compare snapshots:

```bash
node dist/cli.js blast-radius ./vault/atlas-graph.json payments
node dist/cli.js ingest examples/harbor-market --out ./vault
node dist/cli.js drift ./vault/atlas-graph.json ./vault/atlas-graph.json --fail-on-drift
```

The second `ingest` into an existing vault writes `DRIFT.md`. The first ingest records a baseline.

Start the read-only MCP server for a coding agent:

```bash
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
```

Sync from a manifest (the sample URLs are fictional; use `--dry-run` to print the plan):

```bash
node dist/cli.js sync --config examples/repo-atlas.yaml --workspace ./workspace --dry-run
```

`npm run repo-atlas -- --help` runs the same CLI. After `npm link`, the `repo-atlas` binary is also available on `PATH`.

## How it compares

| | Single-repo AI wikis | Heavy SaaS IDPs | RepoAtlas |
| --- | --- | --- | --- |
| **Unit of work** | One repository | Org catalog, usually hosted | Local workspace of many service repos plus shared infra |
| **Where it runs** | Vendor cloud | Vendor cloud, agents, and SSO | Your machine or CI, Node.js 20+ |
| **What you keep** | Generated pages in the vendor UI | Catalog records in the vendor | Markdown vault, `atlas-graph.json`, and one offline HTML explorer |
| **Agents and CI** | Chat over a single repo | Vendor APIs | Local MCP tools, CLI queries, `pr-impact`, and a sticky-comment GitHub Action |

## GitHub Action

Copy [`examples/workflows/repo-atlas-pr-impact.yml`](examples/workflows/repo-atlas-pr-impact.yml) into `.github/workflows/`. Details: [docs/GITHUB_ACTION.md](docs/GITHUB_ACTION.md).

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

Pin `uses:` to a release tag or commit SHA when you adopt this in production. `graph` is required unless `workspace` is set.

## CLI reference

```text
repo-atlas sync [--config <repo-atlas.yaml>] [--workspace <dir>] [--ingest] [--export-html] [--dry-run]
repo-atlas ingest <workspace> --out <vault> [--force]
repo-atlas blast-radius <graph> <service> [--json] [--files path1,path2]
repo-atlas drift <old-graph.json> <new-graph.json> [--out <DRIFT.md>] [--json] [--fail-on-drift]
repo-atlas export-html <vault-dir> [--out <file.html>] [--graph <atlas-graph.json>]
repo-atlas mcp --graph <atlas-graph.json>
repo-atlas mcp --vault <vault-dir>
repo-atlas pr-impact <atlas-graph.json> (--files <f1,f2,...> | --diff <patch-file> | --git-range <base..head>)
repo-atlas pr-comment [--graph <atlas-graph.json>] [--workspace <dir>] [--comment-mode sticky|new|none]
repo-atlas --help
```

`ingest` refuses to write a vault onto the workspace unless `--force` is passed. Re-running `ingest` into an existing vault loads the previous `atlas-graph.json` and writes `DRIFT.md`.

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
  atlas.config.json         # optional: { "firm": "My Firm", "dbt": { "includeGenerated": false } }
  docker-compose.yml
  k8s/*.yaml
  gateway/
  orders/
  payments/
  notifications/
```

Each child directory with a recognized manifest (`package.json`, `pyproject.toml`, `go.mod`, `requirements.txt`, `requirements-*.txt`, `pom.xml`, `build.gradle`, `Cargo.toml`, `Dockerfile`, `Dockerfile.*`, `dbt_project.yml`) is treated as a service repository. A git repository root with no recognized manifest is treated as one service, including when the only manifests sit in subfolders. Image-only Compose/Kubernetes workloads such as Postgres, Redis, Kafka, and Qdrant become datastore or queue nodes.

Datastore kinds come from an open detector registry. Built-in detectors currently cover Postgres, MySQL, MongoDB, Redis, SQLite, DynamoDB, MSSQL, Qdrant, BigQuery, GCS, S3, and a shared object-store kind for `RAW_STORE_BACKEND`, `RAW_STORE_ROOT`, and `MANIFEST_ROOT`. Third parties can register more detectors in process with `registerDatastoreDetector()`.

When a service writes a named resource that another service reads, RepoAtlas infers a data-flow edge and records confidence, a reason, and file/line evidence. The same inference applies when two services write and read the same GCS/S3 bucket or prefix, or share raw-store config names. Graphs render top to bottom: ingestion, processing (including ML and RAG services), storage, then serving.

Manual overrides and hostname aliases live in workspace `repo-atlas.yaml`. See [docs/OVERRIDES.md](docs/OVERRIDES.md).

## Examples and docs

- [examples/harbor-market](examples/harbor-market) — fictional four-service e-commerce firm: `gateway`, `orders`, `payments`, `notifications`, plus Postgres, Redis, and Kafka
- [examples/cedar-relay](examples/cedar-relay) — fictional catalog firm with Protobuf/gRPC, GraphQL, and Terraform
- [examples/repo-atlas.yaml](examples/repo-atlas.yaml) — fictional multi-repo sync manifest; the URLs are examples only
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — component boundaries, domain model, and pipeline stages
- [docs/OVERRIDES.md](docs/OVERRIDES.md) — `repo-atlas.yaml` override schema for edges and layers
- [docs/GITHUB_ACTION.md](docs/GITHUB_ACTION.md) — Action inputs, outputs, and sticky comment behavior

These fixtures exist to exercise the CLI. They are not production systems and contain no real credentials or third-party internal data.

## Current limits

- Runtime tracing, service execution, and production telemetry are out of scope
- There is no hosted web UI, auth, or multi-tenant service
- `sync` clones git remotes listed in `repo-atlas.yaml`; it does not call GitHub or GitLab hosting APIs
- Extraction is static and heuristic. Dynamic SQL, ORM wrappers, generated clients, and resource names built at runtime are often missed
- Read/write tagging looks for common SQL verbs, collection helpers, Qdrant search/upsert calls, and BigQuery query/load helpers. Bare `UPDATE` without `SET`, and `.search()` / `.retrieve()` without a nearby datastore client, are ignored. Test files are down-weighted by default and can be excluded with `atlas.config.json` `testEvidence`. Notebooks contribute code cells only. Tagging does not parse a full language AST
- Inferred service-to-service data edges require a shared normalized resource name and the same or compatible datastore. Unqualified names shorter than 4 characters, and common words such as `data`, `items`, `users`, and `config`, are ignored unless the name is qualified (`schema.table` or `project.dataset.table`)
- Collection and table names are resolved through same-file module constants when the assignment is a string literal. Runtime values and imported constants from other modules are not followed
- Google Cloud Workflows extraction covers YAML `steps` that `call` HTTP URLs or named jobs. It does not execute workflows or resolve every connector
- dbt extraction covers `sources`, `ref()`, and model files. The warehouse adapter is read from `dbt_project.yml` / `profiles.yml` when those files are in the dbt repository. Generated catalogs (`**/catalog/*.generated.yml`), `target/`, `dbt_packages/`, `logs/`, and YAML larger than 5 MB are skipped unless `atlas.config.json` sets `"dbt": { "includeGenerated": true }`. Macros, snapshots, seeds, incremental predicates, and profiles stored only in `~/.dbt` are not fully modeled
- `data-read`, `data-write`, and `db-access` edges are aggregated per service/datastore pair. Each edge keeps up to 50 sorted resource names in `resources`, the true unique count in `resourceCount`, up to 10 evidence items, and the true evidence count in `evidenceCount`. `resource` is kept only when there is exactly one resource
- Prisma attribution reads `provider` from `schema.prisma`. A Prisma client with no readable schema stays labeled `prisma` and is not assumed to be Postgres
- Read/write tagging binds each operation to a datastore mentioned in the same file. A repo that talks to more than one database can still be mis-attributed when a file uses a shared helper with no local client or URL
- Layer assignment uses detector tags, name heuristics, mobile manifests (Expo, React Native, Flutter, Android, iOS), and optional overrides. A service with an unusual name can land in the wrong band until overridden
- The HTML explorer needs a current browser with `DecompressionStream` so the bundled ELK layout engine can be unpacked from the single file. Very large graphs still lay out in the browser and can take a few seconds before the first paint
- Explorer layout uses elkjs, which is dual-licensed EPL-2.0 OR GPL-3.0-or-later. Inter and JetBrains Mono are embedded under the SIL Open Font License. Tech marks come from Simple Icons (CC0), with original fallbacks for gRPC and Pub/Sub
- Datastores other than the registered detectors appear only when an image, URL, or client pattern matches. Elasticsearch, Kafka-as-store, and most SaaS warehouses are not first-class unless added as detectors
- Ingest respects `.gitignore`, skips common data directories (`data/`, `datasets/`, `raw/`, `outputs/`), skips `*.parquet` / `*.jsonl` / notebook checkpoints, and skips files over 2 MiB unless `atlas.config.json` `maxFileBytes` or `REPO_ATLAS_MAX_FILE_BYTES` raises the limit. Nested `.gitignore` negation rules are applied, but the matcher is not a full Git implementation
- Directory walks are cached for the duration of one ingest. Progress lines go to stderr
- Object-store detection covers GCS and S3 clients, `gs://` / `s3://` URIs, bucket/prefix env vars, and shared `RAW_STORE_*` / `MANIFEST_ROOT` config names. It does not list bucket contents, resolve IAM, or follow signed URLs. Prefix matching uses the literal bucket and prefix strings found in source
- Shared raw-store config without an explicit write or read still produces a lower-confidence inferred edge; producer direction is unknown in that case

## Development

```bash
npm run typecheck
npm run build
npm test
```

CI runs on Node 20 and 22.

## License

MIT. See [LICENSE](LICENSE).
