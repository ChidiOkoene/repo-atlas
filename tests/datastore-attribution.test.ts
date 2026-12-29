import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildGraph } from "../src/graph/build.js";
import { adapterFromProfiles, parsePrismaProvider } from "../src/ingest/attribution.js";
import { ingestWorkspace } from "../src/ingest/pipeline.js";

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, contents, "utf8");
  }
}

describe("datastore attribution", () => {
  it("reads Prisma providers and dbt profile adapters", () => {
    expect(parsePrismaProvider('datasource db {\n  provider = "mysql"\n  url = env("DATABASE_URL")\n}\n')).toBe("mysql");
    expect(parsePrismaProvider('datasource db {\n  provider = "postgresql"\n}\n')).toBe("postgres");
    expect(parsePrismaProvider('datasource db {\n  provider = "sqlite"\n}\n')).toBe("sqlite");
    expect(
      adapterFromProfiles(
        `warehouse:
  target: dev
  outputs:
    dev:
      type: bigquery
      project: example
`,
        "warehouse",
      ),
    ).toBe("bigquery");
  });

  it("binds dbt models to the BigQuery adapter instead of Postgres", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-dbt-bq-"));
    await writeTree(workspace, {
      "docker-compose.yml": `services:
  postgres:
    image: postgres:16
`,
      "warehouse/dbt_project.yml": "name: warehouse\nprofile: warehouse\nversion: 1.0.0\n",
      "warehouse/profiles.yml": `warehouse:
  target: dev
  outputs:
    dev:
      type: bigquery
      method: oauth
      project: example
      dataset: analytics
`,
      "warehouse/models/stg_events.sql": "select 1 as id\n",
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(graph.datastores.some((node) => node.datastoreKind === "bigquery")).toBe(true);
    expect(
      graph.edges.some(
        (edge) =>
          edge.from === "service:warehouse" &&
          edge.to === "datastore:bigquery" &&
          edge.kind === "data-write" &&
          edge.resource === "stg_events",
      ),
    ).toBe(true);
    expect(graph.edges.some((edge) => edge.from === "service:warehouse" && edge.to === "datastore:postgres")).toBe(false);
  });

  it("does not attach an unresolved dbt project to a workspace Postgres", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-dbt-unknown-"));
    await writeTree(workspace, {
      "docker-compose.yml": `services:
  postgres:
    image: postgres:16
`,
      "warehouse/dbt_project.yml": "name: warehouse\nversion: 1.0.0\n",
      "warehouse/models/stg_events.sql": "select 1 as id\n",
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(graph.edges.some((edge) => edge.from === "service:warehouse" && edge.to === "datastore:postgres")).toBe(false);
    expect(graph.datastores.some((node) => node.name === "dbt" || node.datastoreKind === "unknown")).toBe(true);
  });

  it("binds Prisma operations to the schema.prisma provider", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-prisma-mysql-"));
    await writeTree(workspace, {
      "docker-compose.yml": `services:
  postgres:
    image: postgres:16
  mysql:
    image: mysql:8
`,
      "billing/package.json": `{"name":"billing"}`,
      "billing/prisma/schema.prisma": `datasource db {
  provider = "mysql"
  url      = env("DATABASE_URL")
}

generator client {
  provider = "prisma-client-js"
}
`,
      "billing/src/index.ts": `import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();
await prisma.$executeRawUnsafe("INSERT INTO invoices (id) VALUES (1)");
`,
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(
      graph.edges.some(
        (edge) => edge.from === "service:billing" && edge.to === "datastore:mysql" && (edge.kind === "db-access" || edge.kind === "data-write"),
      ),
    ).toBe(true);
    expect(graph.edges.some((edge) => edge.from === "service:billing" && edge.to === "datastore:postgres")).toBe(false);
  });

  it("binds each read or write to the datastore used in that file", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-file-bind-"));
    await writeTree(workspace, {
      "docker-compose.yml": `services:
  postgres:
    image: postgres:16
  mysql:
    image: mysql:8
`,
      "analytics/requirements.txt": "pymysql\npsycopg\n",
      "analytics/mysql_writer.py": `MYSQL_URL = "mysql://analytics:analytics@mysql:3306/analytics"
SQL = "INSERT INTO invoices (id) VALUES (1)"
`,
      "analytics/postgres_reader.py": `DATABASE_URL = "postgres://analytics:analytics@postgres:5432/analytics"
SQL = "SELECT id FROM events"
`,
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(
      graph.edges.some(
        (edge) =>
          edge.from === "service:analytics" &&
          edge.to === "datastore:mysql" &&
          edge.kind === "data-write" &&
          edge.resource === "invoices" &&
          edge.evidence.some((item) => item.file.includes("mysql_writer.py")),
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (edge) =>
          edge.from === "service:analytics" &&
          edge.to === "datastore:postgres" &&
          edge.kind === "data-read" &&
          edge.resource === "events" &&
          edge.evidence.some((item) => item.file.includes("postgres_reader.py")),
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (edge) =>
          edge.from === "service:analytics" &&
          edge.to === "datastore:postgres" &&
          edge.resource === "invoices" &&
          edge.evidence.some((item) => item.file.includes("mysql_writer.py")),
      ),
    ).toBe(false);
  });
});
