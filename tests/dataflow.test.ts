import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseTerraformText } from "../src/extractors/terraform.js";
import { buildGraph } from "../src/graph/build.js";
import { extractDbtCalls } from "../src/ingest/dataflow.js";
import { ingestWorkspace } from "../src/ingest/pipeline.js";
import { parseWorkspaceOverrides } from "../src/ingest/overrides.js";
import { renderAtlasHtml } from "../src/export/html.js";
import { loadExportSource } from "../src/export/load.js";
import { writeVault } from "../src/vault/render.js";
import { ingestFixture, readVaultFile } from "./helpers.js";

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, contents, "utf8");
  }
}

describe("procedural data-flow edges", () => {
  it("tags resolved reads and writes and infers a writer-to-reader edge", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-flow-"));
    await writeTree(workspace, {
      "docker-compose.yml": `services:
  writer:
    build: ./writer
    environment:
      DATABASE_URL: postgres://writer:writer@postgres:5432/app
    depends_on:
      - postgres
  reader:
    build: ./reader
    environment:
      DATABASE_URL: postgres://reader:reader@postgres:5432/app
    depends_on:
      - postgres
  postgres:
    image: postgres:16
`,
      "writer/requirements.txt": "psycopg\n",
      "writer/main.py": `import os
DATABASE_URL = os.environ["DATABASE_URL"]
SQL = "INSERT INTO events (id) VALUES (1)"
`,
      "reader/requirements.txt": "psycopg\n",
      "reader/main.py": `import os
DATABASE_URL = os.environ["DATABASE_URL"]
SQL = "SELECT id FROM events"
`,
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    const write = graph.edges.find(
      (edge) => edge.from === "service:writer" && edge.kind === "data-write" && edge.resource === "events",
    );
    const read = graph.edges.find(
      (edge) => edge.from === "service:reader" && edge.kind === "data-read" && edge.resource === "events",
    );
    expect(write?.evidence.some((item) => item.file.includes("writer/main.py") && item.line > 0)).toBe(true);
    expect(read?.evidence.some((item) => item.file.includes("reader/main.py") && item.line > 0)).toBe(true);

    const inferred = graph.edges.find(
      (edge) => edge.from === "service:writer" && edge.to === "service:reader" && edge.inferred === true,
    );
    expect(inferred).toBeDefined();
    expect(inferred?.resource).toBe("events");
    expect(inferred?.confidence).toBeGreaterThan(0);
    expect(inferred?.evidence.length).toBeGreaterThan(0);
  });

  it("extracts workflow-trigger edges from Cloud Workflows YAML", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-wf-"));
    await writeTree(workspace, {
      "rag-api/package.json": `{"name":"rag-api"}`,
      "rag-api/index.js": `export const ok = true;\n`,
      "pipeline.workflows.yaml": `main:
  steps:
    - callRag:
        call: http.post
        args:
          url: https://rag-api.example/v1/query
`,
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(
      graph.edges.some(
        (edge) => edge.kind === "workflow-trigger" && edge.to === "service:rag-api" && edge.evidence[0]?.file.includes("pipeline.workflows.yaml"),
      ),
    ).toBe(true);
  });

  it("extracts dbt source, ref, and model read/write edges", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-dbt-"));
    await writeTree(workspace, {
      "warehouse/dbt_project.yml": "name: warehouse\nversion: 1.0.0\n",
      "warehouse/models/sources.yml": `sources:
  - name: raw
    tables:
      - name: events
`,
      "warehouse/models/stg_events.sql": `select * from {{ source('raw', 'events') }}
`,
      "warehouse/models/daily_events.sql": `select * from {{ ref('stg_events') }}
`,
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(graph.services.some((service) => service.name === "warehouse")).toBe(true);
    const reads = graph.edges.find((edge) => edge.from === "service:warehouse" && edge.kind === "data-read" && !edge.inferred);
    const writes = graph.edges.find((edge) => edge.from === "service:warehouse" && edge.kind === "data-write");
    expect(reads?.resources ?? (reads?.resource ? [reads.resource] : [])).toEqual(expect.arrayContaining(["raw.events", "stg_events"]));
    expect(writes?.resources ?? (writes?.resource ? [writes.resource] : [])).toEqual(expect.arrayContaining(["stg_events", "daily_events"]));
  });

  it("applies repo-atlas.yaml overrides to add, remove, and relabel edges and layers", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-ovr-"));
    await writeTree(workspace, {
      "repo-atlas.yaml": `overrides:
  edges:
    add:
      - from: gateway
        to: orders
        kind: manual-override
        contract: forced
    remove:
      - from: gateway
        to: payments
        kind: http
    relabel:
      - from: orders
        to: postgres
        kind: db-access
        newKind: data-read
  layers:
    gateway: serving
    orders: processing
`,
      "atlas.config.json": `{"firm":"Override Fixture"}`,
      "docker-compose.yml": `services:
  gateway:
    build: ./gateway
    environment:
      ORDERS_URL: http://orders:8081
      PAYMENTS_URL: http://payments:8082
  orders:
    build: ./orders
    environment:
      DATABASE_URL: postgres://orders:orders@postgres:5432/orders
  payments:
    build: ./payments
  postgres:
    image: postgres:16
`,
      "gateway/package.json": `{"name":"gateway"}`,
      "gateway/index.js": `fetch("http://orders:8081/v1/orders");\nfetch("http://payments:8082/v1/pay");\n`,
      "orders/requirements.txt": "fastapi\n",
      "orders/main.py": `import os\nDATABASE_URL = os.environ["DATABASE_URL"]\n`,
      "payments/package.json": `{"name":"payments"}`,
      "payments/index.js": `export const ok = true;\n`,
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(graph.edges.some((edge) => edge.from === "service:gateway" && edge.to === "service:orders" && edge.kind === "manual-override")).toBe(
      true,
    );
    expect(graph.edges.some((edge) => edge.from === "service:gateway" && edge.to === "service:payments" && edge.kind === "http")).toBe(
      false,
    );
    expect(graph.edges.some((edge) => edge.from === "service:orders" && edge.to === "datastore:postgres" && edge.kind === "data-read")).toBe(
      true,
    );
    expect(graph.services.find((service) => service.name === "orders")?.layer).toBe("processing");
    expect(graph.services.find((service) => service.name === "gateway")?.layer).toBe("serving");
  });

  it("does not treat Python imports or environ.get as datastore reads", async () => {
    const { graph } = await ingestFixture();
    expect(graph.edges.some((edge) => edge.resource === "fastapi" || edge.resource === "pg")).toBe(false);
    expect(
      graph.edges.some(
        (edge) =>
          edge.kind === "data-read" &&
          edge.evidence.some((item) => item.snippet.includes("os.environ.get") || item.snippet.includes("from fastapi")),
      ),
    ).toBe(false);
    expect(
      graph.edges.some(
        (edge) => edge.from === "service:payments" && edge.kind === "data-write" && edge.resource === "charges",
      ),
    ).toBe(true);
  });

  it("renders ingestion, processing, and serving layers in ARD and HTML", async () => {
    const { graph, vaultDir } = await ingestFixture();
    const ard = await readVaultFile(vaultDir, "ARD.md");
    expect(ard).toContain('subgraph layer_ingestion["Ingestion"]');
    expect(ard).toContain('subgraph layer_processing["Processing"]');
    expect(ard).toContain('subgraph layer_serving["Serving"]');
    expect(graph.services.every((service) => service.layer)).toBe(true);

    const html = renderAtlasHtml(await loadExportSource({ vaultDir }));
    expect(html).toContain("layerOrder");
    expect(html).toContain("ingestion");
  });
});

describe("dbt edge aggregation and graph quality", () => {
  it("aggregates 5,000 dbt source reads into one edge with capped resources and evidence", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-agg-"));
    const tables = Array.from({ length: 5000 }, (_, index) => `      - name: t${String(index).padStart(4, "0")}`).join("\n");
    await writeTree(workspace, {
      "warehouse/dbt_project.yml": "name: warehouse\nprofile: warehouse\n",
      "warehouse/profiles.yml": `warehouse:
  target: dev
  outputs:
    dev:
      type: postgres
`,
      "warehouse/models/sources.yml": `sources:
  - name: raw
    tables:
${tables}
`,
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    const reads = graph.edges.filter(
      (edge) => edge.from === "service:warehouse" && edge.kind === "data-read" && !edge.inferred,
    );
    expect(reads).toHaveLength(1);
    expect(reads[0]?.resourceCount).toBe(5000);
    expect(reads[0]?.resources).toHaveLength(50);
    expect(reads[0]?.evidence.length).toBeLessThanOrEqual(10);
    expect(reads[0]?.evidenceCount).toBe(5000);
    expect(reads[0]?.resource).toBeUndefined();
    expect(reads[0]?.id).toBe("edge:service:warehouse->datastore:postgres:data-read");
    expect(reads[0]?.resources).toEqual([...(reads[0]?.resources ?? [])].sort((a, b) => a.localeCompare(b)));
  });

  it("extracts a 20,000-table sources YAML in under 2s and skips generated catalogs by default", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-perf-"));
    const tables = Array.from({ length: 20000 }, (_, index) => `      - name: t${String(index).padStart(5, "0")}`).join("\n");
    const yaml = `sources:
  - name: raw
    tables:
${tables}
`;
    await writeTree(workspace, {
      "warehouse/dbt_project.yml": "name: warehouse\nprofile: warehouse\n",
      "warehouse/profiles.yml": `warehouse:
  target: dev
  outputs:
    dev:
      type: bigquery
`,
      "warehouse/models/sources.yml": yaml,
      "warehouse/catalog/sources.generated.yml": yaml,
    });

    const started = Date.now();
    const extracted = await extractDbtCalls(workspace, "warehouse", path.join(workspace, "warehouse"));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(extracted.calls.filter((call) => call.access === "read").length).toBe(20000);
    expect(extracted.warnings.filter((item) => item.code === "dbt-skip-generated")).toHaveLength(1);
    expect(extracted.warnings.find((item) => item.code === "dbt-skip-generated")?.file).toContain("sources.generated.yml");
  });

  it("emits one inferred edge for 300 shared resources and skips duplicate dbt projects", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-infer-"));
    const writes = Array.from({ length: 300 }, (_, index) => `SQL_${index} = "INSERT INTO shared_${index} (id) VALUES (1)"`).join("\n");
    const reads = Array.from({ length: 300 }, (_, index) => `SQL_${index} = "SELECT id FROM shared_${index}"`).join("\n");
    await writeTree(workspace, {
      "docker-compose.yml": `services:
  writer:
    build: ./writer
    environment:
      DATABASE_URL: postgres://writer:writer@postgres:5432/app
  reader:
    build: ./reader
    environment:
      DATABASE_URL: postgres://reader:reader@postgres:5432/app
  postgres:
    image: postgres:16
`,
      "writer/requirements.txt": "psycopg\n",
      "writer/main.py": `import os\nDATABASE_URL = os.environ["DATABASE_URL"]\n${writes}\n`,
      "reader/requirements.txt": "psycopg\n",
      "reader/main.py": `import os\nDATABASE_URL = os.environ["DATABASE_URL"]\n${reads}\n`,
    });
    const graph = buildGraph(await ingestWorkspace(workspace));
    const inferred = graph.edges.filter(
      (edge) => edge.from === "service:writer" && edge.to === "service:reader" && edge.inferred === true,
    );
    expect(inferred).toHaveLength(1);
    expect(inferred[0]?.resourceCount).toBe(300);
    expect(inferred[0]?.id).toBe("edge:service:writer->service:reader:data-read");

    const dup = await mkdtemp(path.join(os.tmpdir(), "atlas-dup-"));
    const dbtFiles = {
      "dbt_project.yml": "name: shared\nprofile: shared\n",
      "profiles.yml": `shared:
  target: dev
  outputs:
    dev:
      type: bigquery
`,
      "models/sources.yml": `sources:
  - name: raw
    tables:
      - name: events
      - name: users
`,
      "models/stg_events.sql": "select * from {{ source('raw', 'events') }}\n",
    };
    await writeTree(dup, {
      "alpha/dbt_project.yml": dbtFiles["dbt_project.yml"],
      "alpha/profiles.yml": dbtFiles["profiles.yml"],
      "alpha/models/sources.yml": dbtFiles["models/sources.yml"],
      "alpha/models/stg_events.sql": dbtFiles["models/stg_events.sql"],
      "beta/dbt_project.yml": dbtFiles["dbt_project.yml"],
      "beta/profiles.yml": dbtFiles["profiles.yml"],
      "beta/models/sources.yml": dbtFiles["models/sources.yml"],
      "beta/models/stg_events.sql": dbtFiles["models/stg_events.sql"],
    });
    const dupGraph = buildGraph(await ingestWorkspace(dup));
    expect(dupGraph.warnings.some((item) => item.code === "duplicate-dbt-project")).toBe(true);
    expect(
      dupGraph.edges.some(
        (edge) =>
          edge.inferred === true &&
          ((edge.from === "service:alpha" && edge.to === "service:beta") ||
            (edge.from === "service:beta" && edge.to === "service:alpha")),
      ),
    ).toBe(false);
  });

  it("attaches dbt reads and writes to the BigQuery adapter instead of Postgres", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-dbt-bq-"));
    await writeTree(workspace, {
      "docker-compose.yml": `services:
  postgres:
    image: postgres:16
`,
      "warehouse/dbt_project.yml": "name: warehouse\nprofile: opentrace\n",
      "warehouse/profiles.yml": `opentrace:
  target: dev
  outputs:
    dev:
      type: bigquery
      project: demo
`,
      "warehouse/models/sources.yml": `sources:
  - name: raw
    tables:
      - name: events
`,
      "warehouse/models/stg_events.sql": "select * from {{ source('raw', 'events') }}\n",
    });
    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(graph.datastores.some((node) => node.datastoreKind === "bigquery")).toBe(true);
    expect(
      graph.edges.some(
        (edge) =>
          edge.from === "service:warehouse" &&
          edge.to === "datastore:bigquery" &&
          (edge.kind === "data-read" || edge.kind === "data-write"),
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (edge) => edge.from === "service:warehouse" && edge.to === "datastore:postgres" && edge.kind.startsWith("data-"),
      ),
    ).toBe(false);
  });

  it("names a Terraform datastore this from dataset_id and never emits -this", () => {
    const parsed = parseTerraformText(
      `resource "google_bigquery_dataset" "this" {\n  dataset_id = "pipeline"\n}\n`,
      "modules/warehouse/main.tf",
      undefined,
      [],
    );
    expect(parsed.hints.some((hint) => hint.name === "pipeline")).toBe(true);
    expect(parsed.hints.every((hint) => !hint.name.includes("-this") && hint.name !== "this")).toBe(true);
  });

  it("merges colliding generic datastore edges and keeps evidence from both", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-merge-"));
    await writeTree(workspace, {
      "docker-compose.yml": `services:
  api:
    build: ./api
    environment:
      DATABASE_URL: postgres://api:api@postgres:5432/app
  postgres:
    image: postgres:16
`,
      "api/requirements.txt": "psycopg\n",
      "api/main.py": `DATABASE_URL = "postgres://api:api@postgres:5432/app"
SQL = "SELECT id FROM orders"
`,
      "api/db.py": `import os
url = os.environ["DATABASE_URL"]
SQL = "SELECT id FROM payments"
`,
    });
    const graph = buildGraph(await ingestWorkspace(workspace));
    const reads = graph.edges.filter(
      (edge) => edge.from === "service:api" && edge.to === "datastore:postgres" && edge.kind === "data-read",
    );
    expect(reads).toHaveLength(1);
    const files = new Set((reads[0]?.evidence ?? []).map((item) => item.file));
    expect([...files].some((file) => file.includes("main.py"))).toBe(true);
    expect([...files].some((file) => file.includes("db.py"))).toBe(true);
  });

  it("keeps identical ingest graphs stable across two runs", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-stable-"));
    await writeTree(workspace, {
      "warehouse/dbt_project.yml": "name: warehouse\nprofile: opentrace\n",
      "warehouse/profiles.yml": `opentrace:
  target: dev
  outputs:
    dev:
      type: bigquery
`,
      "warehouse/models/sources.yml": `sources:
  - name: raw
    tables:
      - name: zeta
      - name: alpha
`,
    });
    const first = buildGraph(await ingestWorkspace(workspace));
    const second = buildGraph(await ingestWorkspace(workspace));
    const strip = (graph: typeof first) =>
      JSON.stringify({
        ...graph,
        generatedAt: "stable",
      });
    expect(strip(first)).toBe(strip(second));
  });
});

describe("override schema parser", () => {
  it("accepts add, remove, relabel, and layer maps", () => {
    const warnings: Array<{ code: string }> = [];
    const parsed = parseWorkspaceOverrides(
      {
        overrides: {
          edges: {
            add: [{ from: "a", to: "b", kind: "manual-override" }],
            remove: [{ from: "a", to: "c", kind: "http" }],
            relabel: [{ from: "b", to: "db", kind: "db-access", newKind: "data-write" }],
          },
          layers: { a: "ingestion", b: "serving" },
        },
      },
      "repo-atlas.yaml",
      warnings as never,
    );
    expect(parsed?.edges?.add?.[0]?.kind).toBe("manual-override");
    expect(parsed?.layers?.a).toBe("ingestion");
    expect(warnings).toEqual([]);
  });
});
