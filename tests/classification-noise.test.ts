import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildGraph } from "../src/graph/build.js";
import { ingestWorkspace } from "../src/ingest/pipeline.js";

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, contents, "utf8");
  }
}

describe("classification and noise", () => {
  it("classifies Expo, Flutter, and Android apps as serving", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-mobile-"));
    await writeTree(workspace, {
      "companion/app.json": JSON.stringify({ expo: { name: "companion" } }),
      "companion/App.js": "export default function App() { return null; }\n",
      "field-app/pubspec.yaml": "name: field_app\n",
      "field-app/lib/main.dart": "void main() {}\n",
      "native-shell/settings.gradle": "rootProject.name = 'native-shell'\n",
      "native-shell/android/app/src/main/AndroidManifest.xml": "<manifest package=\"test.native\" />\n",
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(graph.services.find((service) => service.id === "service:companion")?.layer).toBe("serving");
    expect(graph.services.find((service) => service.id === "service:field-app")?.layer).toBe("serving");
    expect(graph.services.find((service) => service.id === "service:native-shell")?.layer).toBe("serving");
    expect(graph.services.find((service) => service.id === "service:field-app")?.language).toBe("dart");
  });

  it("requires SQL SET for UPDATE and datastore context for search/retrieve", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-regex-"));
    await writeTree(workspace, {
      "atlas.config.json": JSON.stringify({ testEvidence: "include" }),
      "writer/requirements.txt": "psycopg\nqdrant-client\n",
      "writer/main.py": `import os
DATABASE_URL = os.environ["DATABASE_URL"]
# UPDATE the local cache later
SQL = "UPDATE events SET seen = 1"
from qdrant_client import QdrantClient
client = QdrantClient(url="http://vectors:6333")
client.search(collection_name="docs")
client.retrieve(collection_name="docs", ids=[1])
`,
      "writer/noise.py": `query = "users".search("users")
record = api.retrieve("users")
`,
    });

    const inventory = await ingestWorkspace(workspace);
    const graph = buildGraph(inventory);
    expect(
      graph.edges.some((edge) => edge.from === "service:writer" && edge.kind === "data-write" && edge.resource === "events"),
    ).toBe(true);
    expect(
      graph.edges.some((edge) => edge.from === "service:writer" && edge.kind === "data-write" && edge.resource === "the"),
    ).toBe(false);
    expect(
      graph.edges.some((edge) => edge.from === "service:writer" && edge.kind === "data-read" && edge.resource === "docs"),
    ).toBe(true);
    expect(inventory.calls.some((call) => call.evidence.file.includes("noise.py") && call.access === "read")).toBe(false);
  });

  it("down-weights test-file evidence by default and can exclude it", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-test-evidence-"));
    await writeTree(workspace, {
      "writer/requirements.txt": "psycopg\n",
      "writer/main.py": `import os
DATABASE_URL = os.environ["DATABASE_URL"]
SQL = "INSERT INTO events (id) VALUES (1)"
`,
      "writer/tests/test_write.py": `import os
DATABASE_URL = os.environ["DATABASE_URL"]
SQL = "INSERT INTO events (id) VALUES (2)"
`,
    });

    const downweightedInventory = await ingestWorkspace(workspace);
    const downweighted = buildGraph(downweightedInventory);
    const write = downweighted.edges.find(
      (edge) => edge.from === "service:writer" && edge.kind === "data-write" && edge.resource === "events",
    );
    expect(write?.evidence.some((item) => item.file.includes("writer/main.py"))).toBe(true);
    expect(write?.evidence.some((item) => item.file.includes("test_write.py"))).toBe(true);
    expect(
      downweightedInventory.calls.some(
        (call) => call.evidence.file.includes("test_write.py") && call.access === "write" && call.confidence === 0.35,
      ),
    ).toBe(true);

    await writeFile(
      path.join(workspace, "atlas.config.json"),
      JSON.stringify({ testEvidence: "exclude" }),
      "utf8",
    );
    const excluded = buildGraph(await ingestWorkspace(workspace));
    const excludedWrite = excluded.edges.find(
      (edge) => edge.from === "service:writer" && edge.kind === "data-write" && edge.resource === "events",
    );
    expect(excludedWrite?.evidence.some((item) => item.file.includes("test_write.py"))).toBe(false);
    expect(excludedWrite?.evidence.some((item) => item.file.includes("writer/main.py"))).toBe(true);
  });

  it("scans notebook code cells for HTTP and datastore calls", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-notebook-"));
    const notebook = {
      cells: [
        { cell_type: "markdown", source: ["# notes\n"] },
        {
          cell_type: "code",
          source: [
            "import os, httpx\n",
            "DATABASE_URL = os.environ['DATABASE_URL']\n",
            "httpx.get('http://orders:8081/v1/orders')\n",
            "SQL = 'SELECT id FROM events'\n",
          ],
        },
      ],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    };
    await writeTree(workspace, {
      "orders/requirements.txt": "fastapi\n",
      "orders/main.py": "app = True\n",
      "research/requirements.txt": "httpx\npsycopg\n",
      "research/analysis.ipynb": `${JSON.stringify(notebook, null, 2)}\n`,
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(
      graph.edges.some((edge) => edge.from === "service:research" && edge.to === "service:orders" && edge.kind === "http"),
    ).toBe(true);
    const read = graph.edges.find(
      (edge) => edge.from === "service:research" && edge.kind === "data-read" && edge.resource === "events",
    );
    expect(read?.evidence.some((item) => item.file.includes("analysis.ipynb") && item.line > 0)).toBe(true);
  });
});
