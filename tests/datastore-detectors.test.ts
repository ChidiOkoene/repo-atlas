import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildGraph } from "../src/graph/build.js";
import { ingestWorkspace } from "../src/ingest/pipeline.js";
import { ingestFixture } from "./helpers.js";

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, contents, "utf8");
  }
}

describe("Qdrant and BigQuery ingest", () => {
  it("keeps Harbor Market datastore kinds unchanged", async () => {
    const { graph } = await ingestFixture();
    expect(graph.datastores.map((node) => node.datastoreKind).sort()).toEqual(["postgres", "redis"]);
    expect(graph.edges.some((edge) => edge.kind === "db-access" && edge.to === "datastore:postgres")).toBe(true);
  });

  it("detects Qdrant from Compose, Kubernetes, env vars, and clients", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-qdrant-"));
    await writeTree(workspace, {
      "docker-compose.yml": `services:
  rag-api:
    build: ./rag-api
    environment:
      QDRANT_URL: http://vectors:6333
    depends_on:
      - vectors
  vectors:
    image: qdrant/qdrant:v1.12.4
`,
      "k8s/qdrant.yaml": `apiVersion: apps/v1
kind: Deployment
metadata:
  name: qdrant
spec:
  template:
    spec:
      containers:
        - name: qdrant
          image: qdrant/qdrant:v1.12.4
`,
      "rag-api/requirements.txt": "qdrant-client\n",
      "rag-api/app.py": `import os
from qdrant_client import QdrantClient
from langchain_qdrant import QdrantVectorStore

client = QdrantClient(url=os.environ["QDRANT_URL"])
store = QdrantVectorStore(client=client, collection_name="docs")
`,
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(graph.datastores.some((node) => node.datastoreKind === "qdrant")).toBe(true);
    expect(graph.datastores.some((node) => node.name === "vectors" && node.datastoreKind === "qdrant")).toBe(true);
    expect(
      graph.edges.some(
        (edge) => edge.from === "service:rag-api" && edge.to.startsWith("datastore:") && edge.kind === "db-access",
      ),
    ).toBe(true);
    const qdrantEdge = graph.edges.find((edge) => edge.from === "service:rag-api" && edge.kind === "db-access");
    expect(qdrantEdge?.evidence.some((item) => item.file.includes("rag-api/app.py") && item.line > 0)).toBe(true);
  });

  it("detects BigQuery from Python, Node, and Go clients", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-bq-"));
    await writeTree(workspace, {
      "warehouse-py/requirements.txt": "google-cloud-bigquery\n",
      "warehouse-py/main.py": `from google.cloud import bigquery
client = bigquery.Client()
dataset = "analytics"
`,
      "warehouse-node/package.json": `{"name":"warehouse-node","dependencies":{"@google-cloud/bigquery":"7.0.0"}}`,
      "warehouse-node/index.js": `const { BigQuery } = require("@google-cloud/bigquery");
const client = new BigQuery();
`,
      "warehouse-go/go.mod": "module example.warehouse\n\ngo 1.22\n",
      "warehouse-go/main.go": `package main
import "cloud.google.com/go/bigquery"
func main() {
  client, _ := bigquery.NewClient(ctx, project)
  _ = client
}
`,
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(graph.services.map((service) => service.name).sort()).toEqual(["warehouse-go", "warehouse-node", "warehouse-py"]);
    expect(graph.datastores.some((node) => node.datastoreKind === "bigquery")).toBe(true);
    for (const service of ["warehouse-py", "warehouse-node", "warehouse-go"]) {
      expect(
        graph.edges.some(
          (edge) => edge.from === `service:${service}` && edge.to === "datastore:bigquery" && edge.kind === "db-access",
        ),
      ).toBe(true);
    }
  });
});
