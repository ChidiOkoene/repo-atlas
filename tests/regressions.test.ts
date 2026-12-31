import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { buildGraph } from "../src/graph/build.js";
import { ingestWorkspace } from "../src/ingest/pipeline.js";
import { extractSourceCalls } from "../src/ingest/source.js";
import { configureScan, resetScanRuntime } from "../src/util/fs.js";
import { MAX_MERMAID_EDGES, renderContainerDiagram, renderServiceNeighborhood } from "../src/vault/mermaid.js";
import { writeVault } from "../src/vault/render.js";
import type { AtlasGraph, Edge } from "../src/domain/types.js";

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, contents, "utf8");
  }
}

function captureIo(): {
  stdout: string;
  stderr: string;
  io: { stdout: { write(chunk: string): void }; stderr: { write(chunk: string): void } };
} {
  const state = { stdout: "", stderr: "" };
  return {
    get stdout() {
      return state.stdout;
    },
    get stderr() {
      return state.stderr;
    },
    io: {
      stdout: {
        write(chunk: string) {
          state.stdout += chunk;
        },
      },
      stderr: {
        write(chunk: string) {
          state.stderr += chunk;
        },
      },
    },
  };
}

describe("large-file stack overflow", () => {
  it("extracts 200k source matches without overflowing the call stack", async () => {
    const workspace = await tempDir("atlas-huge-");
    const line = 'fetch("http://orders:8081/v1/orders");\n';
    await writeTree(workspace, {
      "svc/package.json": JSON.stringify({ name: "svc" }),
      "svc/src/huge.ts": line.repeat(200_000),
    });
    resetScanRuntime();
    configureScan({ maxFileBytes: 20 * 1024 * 1024 });
    const started = Date.now();
    const extracted = await extractSourceCalls(workspace, "svc", path.join(workspace, "svc"), {});
    const elapsed = Date.now() - started;
    expect(extracted.warnings.filter((item) => item.message.includes("Maximum call stack"))).toEqual([]);
    expect(extracted.calls.length).toBe(200_000);
    expect(elapsed).toBeLessThan(3000);
  }, 15_000);
});

describe("topic prefix alias collision", () => {
  it("keeps dotted topics with a shared prefix as distinct nodes", async () => {
    const workspace = await tempDir("atlas-topics-");
    await writeTree(workspace, {
      "svc/package.json": JSON.stringify({ name: "svc" }),
      "svc/src/index.ts":
        'producer.send({ topic: "t.a" })\nproducer.send({ topic: "t.c" })\nproducer.send({ topic: "order.created" })\nproducer.send({ topic: "order.cancelled" })\n',
    });
    const graph = buildGraph(await ingestWorkspace(workspace));
    const names = graph.queues.map((queue) => queue.name).sort();
    expect(names).toEqual(["order.cancelled", "order.created", "t.a", "t.c"]);
    expect(graph.queues.map((queue) => queue.id).sort()).toEqual([
      "queue:order.cancelled",
      "queue:order.created",
      "queue:t.a",
      "queue:t.c",
    ]);
  });
});

describe("managed-only stale folder cleanup", () => {
  it("prunes previously generated service folders and leaves user folders intact", async () => {
    const workspace = await tempDir("atlas-managed-ws-");
    await writeTree(workspace, {
      "alpha/package.json": JSON.stringify({ name: "alpha" }),
      "beta/package.json": JSON.stringify({ name: "beta" }),
    });
    const out = await tempDir("atlas-managed-out-");
    expect(await runCli(["node", "repo-atlas", "ingest", workspace, "--out", out], captureIo().io)).toBe(0);

    await mkdir(path.join(out, "services", "my-notes"), { recursive: true });
    await writeFile(path.join(out, "services", "my-notes", "notes.md"), "keep me\n", "utf8");

    await rm(path.join(workspace, "beta"), { recursive: true, force: true });
    expect(await runCli(["node", "repo-atlas", "ingest", workspace, "--out", out], captureIo().io)).toBe(0);

    await expect(readFile(path.join(out, "services", "beta", "README.md"), "utf8")).rejects.toThrow();
    expect(await readFile(path.join(out, "services", "my-notes", "notes.md"), "utf8")).toBe("keep me\n");
    expect(await readFile(path.join(out, "services", "alpha", "README.md"), "utf8")).toContain("# alpha");
  });
});

describe("diagram and monorepo polish", () => {
  it("deduplicates and caps Mermaid edges below the 500-edge limit", async () => {
    const edges: Edge[] = [];
    for (let i = 0; i < 600; i += 1) {
      edges.push({
        id: `edge:service:svc->external:api-${i}:http`,
        from: "service:svc",
        to: `external:api-${i}`,
        kind: "http",
        evidence: [{ file: "svc/src/index.ts", line: i + 1, snippet: "fetch", extractor: "source-http" }],
      });
      edges.push({
        id: `edge:service:svc->external:api-${i}:http:GET /dup`,
        from: "service:svc",
        to: `external:api-${i}`,
        kind: "http",
        contract: "GET /dup",
        evidence: [{ file: "svc/src/index.ts", line: i + 1, snippet: "fetch", extractor: "source-http" }],
      });
    }
    const graph: AtlasGraph = {
      version: "1",
      generatedAt: "2026-01-01T00:00:00.000Z",
      workspace: "/tmp/ws",
      firm: "Huge Firm",
      services: [
        {
          id: "service:svc",
          kind: "service",
          name: "svc",
          folderName: "svc",
          repoPath: "svc",
          language: "typescript",
          ports: [],
          endpoints: [],
          evidence: [],
        },
      ],
      datastores: [],
      queues: [],
      externals: Array.from({ length: 600 }, (_, i) => ({
        id: `external:api-${i}`,
        kind: "external" as const,
        name: `api-${i}`,
        evidence: [],
      })),
      edges,
      warnings: [],
    };

    const neighborhood = renderServiceNeighborhood(graph, "service:svc");
    const neighborhoodEdges = neighborhood.source.split("\n").filter((line) => line.includes("-->"));
    expect(neighborhoodEdges.length).toBeLessThanOrEqual(MAX_MERMAID_EDGES);
    expect(neighborhood.truncated).toBe(true);

    const container = renderContainerDiagram(graph);
    const containerEdges = container.source.split("\n").filter((line) => line.includes("-->"));
    expect(containerEdges.length).toBeLessThanOrEqual(MAX_MERMAID_EDGES);
    expect(containerEdges.length).toBeLessThan(500);

    const out = await tempDir("atlas-mermaid-out-");
    await writeVault(graph, out);
    const deps = await readFile(path.join(out, "services", "svc", "DEPENDENCIES.md"), "utf8");
    expect(deps).toContain("Diagram truncated");
    expect(deps).toContain("DEPENDENCIES.md");
    expect(deps).toContain("atlas-graph.json");
  });

  it("inherits monorepo root lockfiles and uses requirements.txt for Python setup", async () => {
    const workspace = await tempDir("atlas-mono-");
    await writeTree(workspace, {
      "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
      "pnpm-lock.yaml": "lockfileVersion: 9\n",
      "apps/web/package.json": JSON.stringify({ name: "web", scripts: { start: "vite" } }),
      "ml/requirements.txt": "fastapi\n",
    });
    const out = await tempDir("atlas-mono-out-");
    const graph = buildGraph(await ingestWorkspace(workspace));
    await writeVault(graph, out);

    const web = graph.services.find((service) => service.name === "apps/web" || service.repoPath === "apps/web");
    expect(web?.packageManager).toBe("pnpm");
    const webGuide = await readFile(path.join(out, "services", web?.folderName ?? "apps-web", "FIRST-WEEK-GUIDE.md"), "utf8");
    expect(webGuide).toContain("pnpm install");
    expect(webGuide).not.toMatch(/(^|\n)npm install(\n|$)/);

    const ml = graph.services.find((service) => service.repoPath === "ml");
    expect(ml?.pythonInstall).toBe("requirements");
    const mlGuide = await readFile(path.join(out, "services", ml?.folderName ?? "ml", "FIRST-WEEK-GUIDE.md"), "utf8");
    expect(mlGuide).toContain("pip install -r requirements.txt");
    expect(mlGuide).not.toContain("pip install -e .");
  });

  it("cites depends_on lines instead of earlier env vars that mention the dependency", async () => {
    const workspace = await tempDir("atlas-depends-");
    await writeTree(workspace, {
      "docker-compose.yml": `services:
  gateway:
    build: ./gateway
    environment:
      ORDERS_URL: http://orders:8081
    depends_on:
      - orders
  orders:
    image: nginx
`,
      "gateway/package.json": JSON.stringify({ name: "gateway" }),
    });
    const inventory = await ingestWorkspace(workspace);
    const dep = inventory.dependsOn.find(
      (item) => item.from === "gateway" && item.to === "orders" && item.evidence.extractor === "compose",
    );
    expect(dep).toBeDefined();
    expect(dep?.evidence.snippet).toContain("orders");
    expect(dep?.evidence.snippet).not.toContain("ORDERS_URL");
    expect(dep?.evidence.line).toBe(7);
  });
});
