# RepoAtlas architecture

This document describes the current design: what exists in the codebase today, how the pieces fit together, and which decisions are still open. Milestone 1 delivered ingest, graph, vault, and blast radius. Milestone 2a adds deterministic architecture drift detection. Milestone 3a adds linear-time Protobuf/gRPC, GraphQL, and Terraform extractors.

RepoAtlas is a **local, static, multi-repo architecture compiler**. It reads a workspace of service repositories plus shared infrastructure configs and writes two artifacts:

1. `atlas-graph.json` — a normalized graph for CLIs, tests, and later agent/MCP adapters
2. A Markdown vault — ARDs, diagrams, and per-service onboarding guides for humans

The current CLI does not run services, collect traces, host a server, or keep a long-lived architecture database. Drift is computed from two graph snapshots on disk.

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
```

| Component | Location | Responsibility |
| --- | --- | --- |
| CLI | `src/cli.ts` | Parse `ingest`, `blast-radius`, and `drift`, call the pipeline, write files or print reports |
| Domain model | `src/domain/` | Shared types and stable IDs |
| Ingestion | `src/ingest/` | Workspace discovery and deterministic extractors |
| Contract extractors | `src/extractors/` | Linear-time Protobuf/gRPC, GraphQL, and Terraform parsers |
| Graph builder | `src/graph/build.ts` | Normalize inventory into `AtlasGraph` |
| Blast radius | `src/graph/blast-radius.ts` | Service-level impact query over a graph |
| Drift detector | `src/drift/` | Compare two `AtlasGraph` snapshots and emit a `DriftReport` |
| Vault renderer | `src/vault/` | Mermaid diagrams and Markdown vault pages |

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

Postgres, Redis, MySQL, MongoDB, DynamoDB, MSSQL, SQLite, or unknown. Discovered from images, connection URLs, client construction sites, and Terraform resources.

### External

A hostname that source code calls and that does not resolve to an in-workspace service, datastore, or queue. Example: `api.stripe.example`.

### Edge

A typed relationship with evidence:

| Kind | Meaning |
| --- | --- |
| `http` | Synchronous HTTP call |
| `grpc` | Synchronous gRPC call inferred from generated stubs or channel hosts |
| `queue-publish` | Service publishes to a topic |
| `queue-subscribe` | Topic delivers to a service |
| `db-access` | Service reads or writes a datastore |
| `depends-on` | Coarser Compose/Kubernetes/env dependency |

Queue subscribe edges are stored as `topic → service` so a walk from publisher to topic to subscriber is direct.

### DriftEvent / DriftReport

`DriftEvent` remains in the domain model (`added` / `removed` / `changed` against a node or edge id). Milestone 2a computes a structured `DriftReport` by comparing two `AtlasGraph` snapshots: added and removed services, datastores, queues/topics, external APIs, and edges/contracts, plus blast-radius count changes for services present in both graphs.

### AtlasGraph

The serialized graph:

- `version: "1"`
- firm name, workspace path, timestamp
- `services`, `datastores`, `queues`, `externals`, `edges`

IDs are stable slugs (`src/domain/ids.ts`) so vault links and later diffs can key off them.

## Ingestion pipeline

`ingestWorkspace()` in `src/ingest/pipeline.ts`:

1. **Resolve workspace** and optional `atlas.config.json` (`firm` name).
2. **Discover repositories.** Immediate child directories with a known manifest become services. Directory name is the service identity; package name is an alias.
3. **Parse Compose** at the workspace root (`docker-compose.yml`, `compose.yaml`, …). Classify image-only services as datastores or queues. Record env, ports, and `depends_on`.
4. **Parse Kubernetes YAML** under `k8s/`, `kubernetes/`, `manifests/`, or `deploy/`. Deployments contribute env and ports; Services contribute ports.
5. **Parse Terraform** (`.tf`) across the workspace with a linear brace scanner. Datastore, queue/topic, and matched service resources become infra hints with `file:line` evidence.
6. **Parse OpenAPI** (`openapi.yaml` / `swagger.json`, …) inside each repo into endpoints.
7. **Parse Protobuf** (`.proto`) into gRPC endpoints (`Service/Method`) and **GraphQL** (`.graphql`, `.gql`) into Query/Mutation/Subscription fields, including `extend type` roots.
8. **Scan source** (`.ts`, `.js`, `.py`, `.go`, …) for:
   - HTTP clients (`fetch`, `axios`, `httpx`, `requests`)
   - gRPC clients (`<Service>Client`, `<Service>Stub`, `New<Service>Client`, `grpc.Dial`, `grpc.insecure_channel`) when the target matches a known service
   - env URL usage (`ORDERS_URL`, `PAYMENTS_URL`, …) resolved through Compose/K8s env
   - queue publish/subscribe topic literals
   - datastore URLs and common client constructors
9. **Return `IngestInventory`.** No graph merging happens here.

Extractors are linear scanners plus YAML/JSON parsers. They are deterministic and fast, and they miss dynamic dispatch, generated clients, and nonstandard wrappers. Comment masking preserves line numbers. Files larger than 2 MiB are skipped with a warning.

Malformed Compose, Kubernetes, OpenAPI, Protobuf, GraphQL, Terraform, or `atlas.config.json` files produce structured warnings and do not abort the rest of the ingest. UTF-8 BOMs are stripped. Binary source files are skipped.

## Graph builder

`buildGraph()` in `src/graph/build.ts`:

1. Create a service node per discovered repo.
2. Overlay infra hints. Image classification can re-label a Compose service such as `postgres` as a datastore.
3. Register hostname aliases (`orders`, `orders.default.svc`, package names).
4. Convert `depends_on` and env host references into edges.
5. Convert source calls into typed edges, creating topic or external nodes when needed.
6. Deduplicate edges by `(from, to, kind, contract)` and accumulate evidence.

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

The vault is intentionally plain Markdown so it can live in Git or Obsidian. Diagrams are Mermaid, not a custom renderer. Mermaid output deduplicates parallel edges and caps rendered edges below Mermaid's 500-edge limit, with a note pointing at `DEPENDENCIES.md` or `atlas-graph.json` when truncated.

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

If `--files` is provided, incident edges are filtered to those whose evidence intersects the file list. If the filter matches nothing, Milestone 1 falls back to the unfiltered service report rather than returning an empty blast radius.

This is service-level analysis. It is not yet a GitHub PR check and does not parse a unified diff.

## Drift detector

`diffGraphs(previous, next)` in `src/drift/diff.ts` compares node ids and edge ids. It ignores `generatedAt` and workspace path so a no-op re-ingest is clean. Evidence paths from added or removed edges are copied into the report.

`repo-atlas ingest` writes `DRIFT.md` on every run. The standalone command is:

```text
repo-atlas drift <old-graph.json> <new-graph.json> [--out <DRIFT.md>] [--json] [--fail-on-drift]
```

`--fail-on-drift` exits 2 when `hasDrift` is true. Invalid graph files produce a clear error and exit 1.

## MCP / agent interface

The current agent surface is the graph JSON and the library exports in `src/index.ts`:

- `ingestWorkspace`
- `buildGraph`
- `analyzeBlastRadius`
- `diffGraphs`
- `writeVault`

A later MCP server can wrap those functions as tools (`ingest_workspace`, `get_graph`, `blast_radius`, `diff_graphs`, `get_service_vault`) without changing the graph schema. No MCP transport is implemented yet.

`atlas-graph.json` is the portable interchange format. Agents should treat evidence as mandatory when proposing code changes.

## CLI

```text
repo-atlas ingest <workspace> --out <vault>
repo-atlas blast-radius <graph> <service> [--json] [--files path1,path2]
repo-atlas drift <old-graph.json> <new-graph.json> [--out <DRIFT.md>] [--json] [--fail-on-drift]
```

`ingest` writes the vault, including `atlas-graph.json` and `DRIFT.md`. `blast-radius` and `drift` read graph JSON; they do not re-scan the workspace.

## Key tradeoffs

1. **Static heuristics over compilers.** Milestone 1 favors a working multi-language scan with evidence over perfect call-graph accuracy. The cost is false negatives and occasional coarse `depends-on` edges.
2. **Workspace directories over Git hosting APIs.** The unit of ingest is a local folder of repos. Cloning from GitHub/GitLab is out of scope.
3. **Single JSON snapshot over a database.** Graphs are files. That keeps the vault portable and makes tests easy. It postpones incremental indexing.
4. **Generated onboarding docs over hand-authored ARDs.** Generation guarantees coverage and evidence links. Humans still need to edit tone, ownership, and operational nuance.
5. **Broker and topic as the same node kind.** Simpler Milestone 1 schema; weaker for "which cluster owns this topic?" questions.
6. **Library + CLI, no server.** Agents can shell out or import the package. There is no authn, tenancy, or UI.

## Open decisions

- Should topic nodes be distinct from broker nodes in graph v2?
- Should service identity come from deploy names, repo names, or an explicit `atlas.config.json` map?
- Should later drift milestones store a longer vault history than the previous `atlas-graph.json` snapshot?
- What is the MCP tool schema, and should blast radius accept a Git diff as a first-class input?
- How far should Terraform, protobuf, and GraphQL extractors go before a plugin model is required?
- Should generated first-week guides be overwritten on every ingest, or merged with human edits?

Until those are decided, the graph schema stays small, the CLI stays local, and the docs stay honest about heuristic extraction.
