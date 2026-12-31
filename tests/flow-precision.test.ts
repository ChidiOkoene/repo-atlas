import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildGraph } from "../src/graph/build.js";
import { ingestWorkspace } from "../src/ingest/pipeline.js";
import {
  isGenericResourceName,
  normalizeQualifiedResource,
  resolveResourceName,
  collectModuleConstants,
} from "../src/ingest/resources.js";

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, contents, "utf8");
  }
}

describe("inferred flow precision", () => {
  it("normalizes qualified names and rejects short or generic resources", () => {
    expect(normalizeQualifiedResource("proj.analytics.events")).toBe("analytics.events");
    expect(normalizeQualifiedResource("Analytics.Events")).toBe("analytics.events");
    expect(isGenericResourceName("users")).toBe(true);
    expect(isGenericResourceName("id")).toBe(true);
    expect(isGenericResourceName("data")).toBe(true);
    expect(isGenericResourceName("analytics.users")).toBe(false);
    expect(isGenericResourceName("events")).toBe(false);
    const constants = collectModuleConstants('COLLECTION_NAME = "documents"\n');
    expect(resolveResourceName("COLLECTION_NAME", constants)).toBe("documents");
  });

  it("does not infer a flow edge across incompatible datastores", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-flow-ds-"));
    await writeTree(workspace, {
      "docker-compose.yml": `services:
  writer:
    build: ./writer
  reader:
    build: ./reader
  postgres:
    image: postgres:16
  mysql:
    image: mysql:8
`,
      "writer/requirements.txt": "psycopg\n",
      "writer/main.py": `DATABASE_URL = "postgres://writer:writer@postgres:5432/app"
SQL = "INSERT INTO events (id) VALUES (1)"
`,
      "reader/requirements.txt": "pymysql\n",
      "reader/main.py": `MYSQL_URL = "mysql://reader:reader@mysql:3306/app"
SQL = "SELECT id FROM events"
`,
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(
      graph.edges.some((edge) => edge.from === "service:writer" && edge.to === "service:reader" && edge.inferred === true),
    ).toBe(false);
  });

  it("does not infer a flow edge for unqualified generic resource names", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-flow-generic-"));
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
      "writer/main.py": `import os
DATABASE_URL = os.environ["DATABASE_URL"]
SQL = "INSERT INTO users (id) VALUES (1)"
`,
      "reader/requirements.txt": "psycopg\n",
      "reader/main.py": `import os
DATABASE_URL = os.environ["DATABASE_URL"]
SQL = "SELECT id FROM users"
`,
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(
      graph.edges.some((edge) => edge.from === "service:writer" && edge.to === "service:reader" && edge.inferred === true),
    ).toBe(false);
  });

  it("infers a flow edge for qualified table names after normalization", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-flow-qual-"));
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
      "writer/main.py": `import os
DATABASE_URL = os.environ["DATABASE_URL"]
SQL = "INSERT INTO proj.analytics.users (id) VALUES (1)"
`,
      "reader/requirements.txt": "psycopg\n",
      "reader/main.py": `import os
DATABASE_URL = os.environ["DATABASE_URL"]
SQL = "SELECT id FROM analytics.users"
`,
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    const inferred = graph.edges.find(
      (edge) => edge.from === "service:writer" && edge.to === "service:reader" && edge.inferred === true,
    );
    expect(inferred).toBeDefined();
    expect(inferred?.resource).toBe("analytics.users");
  });

  it("resolves collection names through module constants", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-flow-const-"));
    await writeTree(workspace, {
      "writer/requirements.txt": "qdrant-client\n",
      "writer/main.py": `from qdrant_client import QdrantClient
COLLECTION_NAME = "documents"
client = QdrantClient(url="http://vectors:6333")
client.upsert(collection_name=COLLECTION_NAME, points=[])
`,
      "reader/requirements.txt": "qdrant-client\n",
      "reader/main.py": `from qdrant_client import QdrantClient
COLLECTION_NAME = "documents"
client = QdrantClient(url="http://vectors:6333")
client.search(collection_name=COLLECTION_NAME, query_vector=[0.1])
`,
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(
      graph.edges.some(
        (edge) => edge.from === "service:writer" && edge.kind === "data-write" && edge.resource === "documents",
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (edge) =>
          edge.from === "service:reader" && edge.kind === "data-read" && !edge.inferred && edge.resource === "documents",
      ),
    ).toBe(true);
    expect(
      graph.edges.some((edge) => edge.from === "service:writer" && edge.to === "service:reader" && edge.inferred === true),
    ).toBe(true);
  });
});
