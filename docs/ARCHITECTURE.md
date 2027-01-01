# RepoAtlas architecture

This document describes the current design: what exists in the codebase today, how the pieces fit together, and which decisions are still open. Milestone 1 delivered ingest, graph, vault, and blast radius. Milestone 2a adds deterministic architecture drift detection. Milestone 2b adds a read-only MCP stdio server, PR-diff blast-radius analysis, and GitHub Actions CI. Milestone 3a adds linear-time Protobuf/gRPC, GraphQL, and Terraform extractors. Milestone 3b adds a self-contained HTML Atlas Explorer. Config-driven `repo-atlas sync` clones or updates the repositories listed in `repo-atlas.yaml` before ingest. The reusable GitHub Action posts a sticky pull request comment from the same PR-impact analysis.

RepoAtlas is a **local, static, multi-repo architecture compiler**. It reads a workspace of service repositories plus shared infrastructure configs and writes two artifacts:

1. `atlas-graph.json` — a normalized graph for CLIs, tests, and later agent/MCP adapters
2. A Markdown vault — ARDs, diagrams, and per-service onboarding guides for humans

The current CLI does not run the scanned services, collect traces, or keep a long-lived architecture database. Drift is computed from two graph snapshots on disk. The MCP server is a local stdio process over an existing `atlas-graph.json`; it is not a hosted multi-tenant service.

## Component boundaries

```text
workspace directory
        │
        ▼
┌───────────────────┐
│ Ingestion engine  │  discover repos, parse Compose/K8s/OpenAPI/proto/GraphQL/Terraform/source
└─────────┬─────────┘
          │ IngestInventory (raw facts + evidence)
          ▼
┌───────────────────┐
│ Graph builder     │  resolve aliases, emit AtlasGraph
└─────────┬─────────┘
          │
          ├──────────────► atlas-graph.json
          │
          ▼
┌───────────────────┐     ┌─────────────────────┐     ┌─────────────────────┐
│ Vault / ARD       │     │ Blast-radius        │     │ Drift detector      │
│ renderer          │     │ analyzer            │     │                     │
└─────────┬─────────┘     └──────────┬──────────┘     └──────────┬──────────┘
          │                          │                           │
          ▼                          ▼                           ▼
   Markdown vault              CLI text / JSON              DRIFT.md / JSON
          │
          ├──────────────► MCP stdio tools
          │
          └──────────────► PR impact Markdown / JSON
```

| Component | Location | Responsibility |
| --- | --- | --- |
| CLI | `src/cli.ts` | Parse `sync`, `ingest`, `blast-radius`, `drift`, `export-html`, `mcp`, `pr-impact`, and `pr-comment`, call the pipeline, write files or print reports |
| Sync | `src/sync/` | Load `repo-atlas.yaml`, clone or fast-forward listed repos with argument-safe git, optionally chain ingest and HTML export |
| Domain model | `src/domain/` | Shared types and stable IDs |
| Ingestion | `src/ingest/` | Workspace discovery and deterministic extractors |
| Contract extractors | `src/extractors/` | Linear-time Protobuf/gRPC, GraphQL, and Terraform parsers |
| Graph builder | `src/graph/build.ts` | Normalize inventory into `AtlasGraph` |
| Blast radius | `src/graph/blast-radius.ts` | Service-level impact query over a graph |
| Graph queries | `src/graph/query.ts` | Read-only service, path, contract, and search queries |
| Drift detector | `src/drift/` | Compare two `AtlasGraph` snapshots and emit a `DriftReport` |
| MCP server | `src/mcp/` | Stdio JSON-RPC tools over a loaded graph |
| PR impact | `src/pr-impact/` | Map changed files or a diff onto services and downstream consumers |
| GitHub Action | `action.yml`, `src/github-action/` | Sticky PR comments, drift summary, risk outputs, and fail-on-risk checks |
| Vault renderer | `src/vault/` | Mermaid diagrams and Markdown vault pages |
| HTML exporter | `src/export/` | Self-contained Atlas Explorer with XSS-safe embedded vault data, ELK layout, offline fonts, and an EPL-2.0 notice for elkjs |

The public library surface is `src/index.ts`. The CLI is a thin adapter over that surface.

## Core domain model

Defined in `src/domain/types.ts`.

### Evidence

Every extracted fact should be explainable:

- `file` — path relative to the workspace
- `line` — 1-based line number
- `snippet` — trimmed source line
- `extractor` — which parser produced the fact (`compose`, `kubernetes`, `openapi`, `protobuf`, `graphql`, `terraform`, `source-http`, `source-grpc`, …)

Evidence is the contract that later drift detection and PR analysis will diff.

### Service

A deployable application boundary, usually one repository:

- identity (`service:orders`)
- repo path, language, ports
- owned `Endpoint` contracts
- discovery and infra evidence

### Endpoint / Contract

A service-owned interface from OpenAPI, Protobuf, or GraphQL:

- protocol (`http`, `grpc`, or `graphql`), method, path, operationId, summary
- evidence pointing at the spec or schema file

Call edges may also carry a `contract` string such as `POST /v1/charges` or `order.created`.

### Queue / Topic

Two related node kinds share `QueueNode`:

- brokers discovered from Compose/Kubernetes images (`kafka`)
- topics discovered from source publish/subscribe calls (`order.created`)

This is a Milestone 1 simplification. A later model should separate Broker from Topic.

### Datastore

An open `datastoreKind` string. Built-in detectors currently cover Postgres, Redis, MySQL, MongoDB, DynamoDB, MSSQL, SQLite, Qdrant, BigQuery, GCS, S3, and object-store. Third parties can register more detectors with `registerDatastoreDetector()`. Discovered from images, connection URLs, client construction sites, env-var patterns, and Terraform resources. Each detector also carries a layer tag (`ingestion`, `storage`, `processing`, `serving`).

### External

A hostname that source code calls and that does not resolve to an in-workspace service, datastore, or queue. Example: `api.stripe.example`.

### Edge

A typed relationship with evidence:

Edge kinds live in an open registry (`registerEdgeType()`). Built-in kinds:

| Kind | Meaning |
| --- | --- |
| `http` | Synchronous HTTP call |
| `http-call` | Registered HTTP call edge type for extractors that emit the explicit name |
| `grpc` | Synchronous gRPC call inferred from generated stubs or channel hosts |
| `queue-publish` | Service publishes to a topic |
| `queue-subscribe` | Topic delivers to a service |
| `db-access` | Service reads or writes a datastore |
| `data-read` | Service reads a named datastore resource |
| `data-write` | Service writes a named datastore resource |
| `depends-on` | Coarser Compose/Kubernetes/env dependency |
| `workflow-trigger` | Workflow or job step triggers another service or job |
| `manual-override` | Edge added or relabeled from workspace configuration |

`data-read`, `data-write`, and `db-access` edge ids are `edge:${from}->${to}:${kind}` with no resource suffix. Aggregated edges may carry:

- `resources`: sorted unique resource names, capped at 50
- `resourceCount`: true unique resource count
- `evidenceCount`: true evidence count
- `resource`: kept only when `resourceCount === 1`

Evidence on those edges is capped at 10 first-seen items. Other edge kinds keep the previous id and evidence behaviour.

Existing extractors still emit `http` and `db-access`. The additional kinds are registered so later pipeline stages and third parties can use them without changing the closed union.

Queue subscribe edges are stored as `topic → service` so a walk from publisher to topic to subscriber is direct.

### DriftEvent / DriftReport

`DriftEvent` remains in the domain model (`added` / `removed` / `changed` against a node or edge id). Milestone 2a computes a structured `DriftReport` by comparing two `AtlasGraph` snapshots: added and removed services, datastores, queues/topics, external APIs, edges/contracts, and endpoints on services present in both graphs, plus blast-radius count changes for those services.

### AtlasGraph

The serialized graph:

- `version: "1"`
- firm name, workspace path, timestamp
- `services`, `datastores`, `queues`, `externals`, `edges`

IDs are stable slugs (`src/domain/ids.ts`) so vault links and later diffs can key off them.

## Ingestion pipeline

`ingestWorkspace()` in `src/ingest/pipeline.ts`:

1. **Resolve workspace** and optional `atlas.config.json` (`firm` name).
2. **Discover repositories.** Immediate child directories with a known manifest become services, including Expo `app.json`, Flutter `pubspec.yaml`, and Android/iOS project files. Recognized manifests also include `requirements-*.txt`, nested `pyproject.toml`, and `Dockerfile.*`. A git repository root with no recognized manifest is treated as one service. Directory name is the service identity; package name is an alias. Walks skip `.gitignore` matches, common data directories, `*.parquet` / `*.jsonl`, and notebook checkpoints.
3. **Parse Compose** at the workspace root (`docker-compose.yml`, `compose.yaml`, …). Classify image-only services as datastores or queues. Record env, ports, and `depends_on`.
4. **Parse Kubernetes YAML** under `k8s/`, `kubernetes/`, `manifests/`, or `deploy/`. Deployments contribute env and ports; Services contribute ports.
5. **Parse Terraform** (`.tf`) across the workspace with a linear brace scanner. Datastore, queue/topic, and matched service resources become infra hints with `file:line` evidence.
6. **Parse OpenAPI** (`openapi.yaml` / `swagger.json`, …) inside each repo into endpoints.
7. **Parse Protobuf** (`.proto`) into gRPC endpoints (`Service/Method`) and **GraphQL** (`.graphql`, `.gql`) into Query/Mutation/Subscription fields, including `extend type` roots.
8. **Scan dbt and workflows.** dbt `sources`, `ref()`, and models become `data-read` / `data-write` edges bound to the adapter in `profiles.yml` or `dbt_project.yml` (for example BigQuery). Generated catalogs (`catalog/*.generated.yml`), `target/`, `dbt_packages/`, `logs/`, and YAML larger than 5 MB are skipped with a `dbt-skip-generated` warning unless `atlas.config.json` sets `dbt.includeGenerated` to true. Unresolved adapters stay on a `dbt` datastore and emit `dbt-target-unresolved`. Google Cloud Workflows YAML steps that call a service or job become `workflow-trigger` edges.
9. **Scan source** (`.ts`, `.js`, `.py`, `.go`, `.ipynb` code cells, …) for:
   - HTTP clients (`fetch`, `axios`, `httpx`, `requests`)
   - gRPC clients (`<Service>Client`, `<Service>Stub`, `New<Service>Client`, `grpc.Dial`, `grpc.insecure_channel`) when the target matches a known service
   - env URL usage (`ORDERS_URL`, `PAYMENTS_URL`, `NEXT_PUBLIC_*`, `EXPO_PUBLIC_*`, `import.meta.env.*`, …) resolved through Compose/K8s env and source defaults such as `os.getenv("X", "https://...")`
   - queue publish/subscribe topic literals
   - datastore URLs, env-var patterns, and client constructors from the open detector registry (including Qdrant, BigQuery, GCS, S3, and object-store)
10. **Tag datastore reads and writes** when a table, collection, bucket, topic, or dataset name can be resolved, with file and line evidence. Generic `UPDATE` matches require `SET`. `.search()` and `.retrieve()` require nearby datastore-client context. Test files are down-weighted unless `testEvidence` is `include` or `exclude`. Each operation is bound to a datastore detected in that same file. Prisma uses the `schema.prisma` provider rather than a Postgres default. Object-store writes and reads use bucket or prefix resources, or shared raw-store config names.
11. **Infer producer-to-consumer object-store edges** when two services write and read the same bucket or prefix, or share `RAW_STORE_BACKEND`, `RAW_STORE_ROOT`, or `MANIFEST_ROOT`.
12. **Return `IngestInventory`.** No graph merging happens here.

Extractors are linear scanners plus YAML/JSON parsers. They are deterministic and fast, and they miss dynamic dispatch, generated clients, and nonstandard wrappers. Comment masking preserves line numbers. Files larger than 2 MiB are skipped with a warning unless `maxFileBytes` is configured. Ingest emits progress to stderr and caches directory walks for the current run.

Malformed Compose, Kubernetes, OpenAPI, Protobuf, GraphQL, Terraform, or `atlas.config.json` files produce structured warnings and do not abort the rest of the ingest. UTF-8 BOMs are stripped. Binary source files are skipped.

## Graph builder

`buildGraph()` in `src/graph/build.ts`:

1. Create a service node per discovered repo.
2. Overlay infra hints. Image classification can re-label a Compose service such as `postgres` as a datastore.
3. Register hostname aliases (`orders`, `orders.default.svc`, package names, and `repo-atlas.yaml` `aliases` hostnames).
4. Convert `depends_on` and env host references into edges.
5. Convert source calls into typed edges, creating topic or external nodes when needed.
6. Infer at most one data edge from service A to service B when A writes resources that B reads, the names match after qualification (`project.dataset.table` → `dataset.table`), the name is not a short or generic token, and both sides resolve to the same or compatible datastore. Shared resources are listed on `resources` / `resourceCount`. Identical dbt projects emit `duplicate-dbt-project` and skip reciprocal inferred edges. Also infer producer-to-consumer edges for shared object-store buckets, prefixes, or raw-store config names. Inferred edges carry `inferred`, `confidence`, `reason`, `resource` when a single resource remains, and combined evidence.
7. Deduplicate `data-read`, `data-write`, and `db-access` edges by `(from, to, kind)` and other kinds by `(from, to, kind, contract)`, accumulating evidence and resources. Re-pointed generic datastore edges that collide are merged.
8. Apply workspace `repo-atlas.yaml` overrides that add, remove, or relabel edges and layers.
9. Assign layers: ingestion, processing, storage, serving. Mobile apps detected from Expo, React Native, Flutter, Android, or iOS manifests start in the serving layer.

Alias resolution prefers exact hostnames, then the first DNS label, then slug form. That is enough for Compose DNS names and simple cluster DNS, and it is not a full service-mesh identity system. Queue and topic names keep their dotted identity (`order.created` stays distinct from `order.cancelled`) and are not collapsed onto a shared prefix alias.

## Vault / ARD renderer

`writeVault()` in `src/vault/render.ts` writes:

- `README.md` — firm index and links
- `ARD.md` — system-context Mermaid diagram, container/service Mermaid diagram, boundary table, datastore/queue/external lists, contract matrix
- `CONTRACTS.md` — the same matrix as a standalone page
- `DRIFT.md` — baseline note on first ingest, otherwise the diff against the previous `atlas-graph.json`
- `atlas-graph.json`
- `services/<name>/README.md` — neighborhood diagram, owned contracts, blast-radius snapshot
- `services/<name>/DEPENDENCIES.md` — edges with evidence plus the CLI blast-radius report
- `services/<name>/FIRST-WEEK-GUIDE.md` — ownership, blast radius, local setup by language, key flow, safe starter areas, day-by-day plan

The vault is intentionally plain Markdown so it can live in Git or Obsidian. Diagrams are Mermaid, not a custom renderer. The container diagram and HTML explorer lay nodes out from top to bottom: ingestion, processing, storage, serving. Mermaid output deduplicates parallel edges and caps rendered edges below Mermaid's 500-edge limit, with a note pointing at `DEPENDENCIES.md` or `atlas-graph.json` when truncated.

On re-ingest, vault writing loads the previous graph before overwrite, records managed service folders in `.repo-atlas-manifest.json`, and prunes only folders RepoAtlas previously generated. User-authored folders under `services/` are left in place.

First-week guides are generated from the graph. They are a starting point for a human editor, not a substitute for service-owned runbooks.

## Blast-radius analyzer

`analyzeBlastRadius(graph, service, changedFiles?)`:

- **Downstream / impacted services:** HTTP/gRPC callers of the service, plus subscribers of topics the service publishes
- **Transitive downstream:** BFS over that same dependent relation
- **Upstream services:** services this service calls
- **Datastores, queues, externals:** adjacent non-service nodes
- **Exposed contracts:** OpenAPI, gRPC, and GraphQL endpoints owned by the service
- **Evidence files:** files attached to incident edges

If `--files` is provided, incident edges are filtered to those whose evidence intersects the file list. If the filter matches nothing, the report keeps the service-level neighbor lists and returns an empty filtered edge set.

This remains a service-level query. PR-wide file mapping lives in `pr-impact`.

## Drift detector

`diffGraphs(previous, next)` in `src/drift/diff.ts` compares node ids, edge ids, and endpoint ids on services that exist in both snapshots. It ignores `generatedAt` and workspace path so a no-op re-ingest is clean. Evidence paths from added or removed edges are copied into the report. If a vault already has `atlas-graph.json` but that file cannot be parsed or validated, ingest emits a `previous-graph-unreadable` warning and `DRIFT.md` records that a fresh baseline was started.

`repo-atlas ingest` writes `DRIFT.md` on every run. The standalone command is:

```text
repo-atlas drift <old-graph.json> <new-graph.json> [--out <DRIFT.md>] [--json] [--fail-on-drift]
```

`--fail-on-drift` exits 2 when `hasDrift` is true. Invalid graph files produce a clear error and exit 1. `--out` requires a path and is refused when it resolves to either input graph file.

## MCP / agent interface

`repo-atlas mcp --graph <atlas-graph.json>` (or `--vault <dir>`) starts a read-only stdio MCP server. Stdout is reserved for newline-delimited JSON-RPC. Startup failures go to stderr.

Tools:

- `list_services`
- `get_service_overview`
- `get_blast_radius`
- `trace_path`
- `get_shared_contracts`
- `search_architecture`

Unknown tools or services return structured `isError` results and do not crash the server loop. The server does not ingest, write vaults, or mutate the graph.

`atlas-graph.json` remains the portable interchange format. Agents should treat evidence as mandatory when proposing code changes.

## PR impact

`analyzePrImpact()` maps changed paths onto the service whose repo root owns the file. Evidence fallback applies only to files outside every service root, such as a shared `docker-compose.yml`, `k8s/*.yaml`, or `infra/*.tf`, and even then only to the service(s) that file defines or configures. It flags OpenAPI/schema/proto/GraphQL contract files, Compose/Kubernetes/Terraform infra files, and architecture evidence files, then unions downstream blast radius across every touched service.

Risk is a transparent heuristic:

- `high` — contract/infra or multi-service changes with downstream consumers, or three or more services
- `medium` — downstream consumers, contract/infra/evidence files, or two services
- `low` — isolated mapped files without downstream consumers

Unmatched files are reported as warnings. `--out` refuses to overwrite the input graph or a `--diff` file, including hard-link and symlink aliases.

The composite action in `action.yml` reuses this analysis. It diffs `base-ref` and `head-ref`, optionally ingests a workspace, optionally compares `previous-graph` for drift, and writes one sticky comment marked `<!-- repo-atlas:pr-impact -->`. Inputs travel through environment variables. Comment bodies are truncated below GitHub's 65,536-character limit.

## CLI

```text
repo-atlas sync [--config <repo-atlas.yaml>] [--workspace <dir>] [--ingest] [--export-html]
repo-atlas ingest <workspace> --out <vault>
repo-atlas blast-radius <graph> <service> [--json] [--files path1,path2]
repo-atlas drift <old-graph.json> <new-graph.json> [--out <DRIFT.md>] [--json] [--fail-on-drift]
repo-atlas export-html <vault-dir> [--out <file.html>] [--graph <atlas-graph.json>]
repo-atlas mcp --graph <atlas-graph.json>
repo-atlas mcp --vault <vault-dir>
repo-atlas pr-impact <atlas-graph.json> (--files <f1,f2,...> | --diff <patch-file> | --git-range <base..head> [--repo-root <dir>]) [--json] [--markdown] [--out <file>]
repo-atlas pr-comment [--graph <atlas-graph.json>] [--workspace <dir>] [--base-ref <ref>] [--head-ref <ref>] [--previous-graph <atlas-graph.json>] [--fail-on-risk high|medium] [--comment-mode sticky|new|none] [--out <file>]
```

`sync` reads `repo-atlas.yaml` and clones or fast-forwards each listed repository into a workspace using `execFile` argument arrays. It refuses dirty or non-git destinations, rejects path traversal in repo names, and redacts credentials in logs. `--ingest` and `--export-html` chain the existing vault and explorer writers after a successful sync. `ingest` writes the vault, including `atlas-graph.json` and `DRIFT.md`. `blast-radius`, `drift`, `mcp`, and `pr-impact` read graph JSON; they do not re-scan the workspace. `export-html` reads a vault or graph file and writes one offline HTML explorer. `--out` refuses to overwrite the input graph or any file inside the input vault, including symlink and hardlink aliases. `pr-comment` reuses the GitHub Action runner for local sticky-comment dry runs.

## Key tradeoffs

1. **Static heuristics over compilers.** Milestone 1 favors a working multi-language scan with evidence over perfect call-graph accuracy. The cost is false negatives and occasional coarse `depends-on` edges.
2. **Workspace directories over Git hosting APIs.** The unit of ingest is a local folder of repos. `sync` clones from git remotes listed in `repo-atlas.yaml`; it does not call GitHub/GitLab hosting APIs.
3. **Single JSON snapshot over a database.** Graphs are files. That keeps the vault portable and makes tests easy. It postpones incremental indexing.
4. **Generated onboarding docs over hand-authored ARDs.** Generation guarantees coverage and evidence links. Humans still need to edit tone, ownership, and operational nuance.
5. **Broker and topic as the same node kind.** Simpler Milestone 1 schema; weaker for "which cluster owns this topic?" questions.
6. **Library + CLI, plus a local MCP stdio adapter and a static HTML explorer.** Agents can shell out, import the package, or attach the read-only MCP server. `export-html` writes a local file; there is no authn, tenancy, or hosted UI.

## Open decisions

- Should topic nodes be distinct from broker nodes in graph v2?
- Should service identity come from deploy names, repo names, or an explicit `atlas.config.json` map?
- Should later drift milestones store a longer vault history than the previous `atlas-graph.json` snapshot?
- Should a later MCP milestone add write tools such as re-ingest, or stay read-only?
- Should PR impact also publish a GitHub Check with SARIF or Checks API output, in addition to the sticky comment action?
- How far should Terraform, protobuf, and GraphQL extractors go before a plugin model is required?
- Should generated first-week guides be overwritten on every ingest, or merged with human edits?

Until those are decided, the graph schema stays small, the CLI stays local, and the docs stay honest about heuristic extraction.

## What is not detected

- Runtime traces, sampled queries, and warehouse audit logs
- Resource names assembled dynamically or hidden behind custom repository wrappers
- Full dbt macro expansion, snapshots, and seed loads
- dbt profiles outside the workspace (`~/.dbt`) and generated catalogs unless `dbt.includeGenerated` is true
- Workflow connectors that do not expose a URL or job name in YAML
- Object-store layouts, Elasticsearch, and other engines until a detector is registered
- Perfect layer labels for services whose names do not match the ingestion/processing/serving heuristics
