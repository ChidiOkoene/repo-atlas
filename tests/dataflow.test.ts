import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildGraph } from "../src/graph/build.js";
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
    expect(
      graph.edges.some(
        (edge) => edge.from === "service:warehouse" && edge.kind === "data-read" && edge.resource === "raw.events",
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (edge) => edge.from === "service:warehouse" && edge.kind === "data-write" && edge.resource === "stg_events",
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (edge) => edge.from === "service:warehouse" && edge.kind === "data-read" && edge.resource === "stg_events",
      ),
    ).toBe(true);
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
