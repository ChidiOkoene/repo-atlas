import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import type { AtlasGraph } from "../src/domain/types.js";
import { diffGraphs } from "../src/drift/diff.js";
import { buildGraph } from "../src/graph/build.js";
import { ingestWorkspace } from "../src/ingest/pipeline.js";
import { writeVault } from "../src/vault/render.js";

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

function emptyGraph(overrides: Partial<AtlasGraph> = {}): AtlasGraph {
  return {
    version: "1",
    generatedAt: "2026-01-01T00:00:00.000Z",
    workspace: "/tmp/ws",
    firm: "Test Firm",
    services: [],
    datastores: [],
    queues: [],
    externals: [],
    edges: [],
    warnings: [],
    ...overrides,
  };
}

function service(
  id: string,
  name: string,
  endpoints: AtlasGraph["services"][number]["endpoints"] = [],
): AtlasGraph["services"][number] {
  return {
    id,
    kind: "service",
    name,
    folderName: name,
    repoPath: name,
    language: "typescript",
    ports: [],
    endpoints,
    evidence: [],
  };
}

function endpoint(
  serviceId: string,
  method: string,
  pathName: string,
): AtlasGraph["services"][number]["endpoints"][number] {
  return {
    id: `endpoint:${serviceId.replace("service:", "")}:http:${method}:${pathName}`,
    serviceId,
    protocol: "http",
    method,
    path: pathName,
    evidence: [],
  };
}

describe("drift engine", () => {
  it("reports no drift for identical graphs", () => {
    const graph = emptyGraph({
      services: [service("service:orders", "orders")],
    });
    const report = diffGraphs(graph, graph);
    expect(report.hasDrift).toBe(false);
    expect(report.baseline).toBe(false);
    expect(report.summary.addedServices).toBe(0);
  });

  it("detects added services and edges with evidence paths", () => {
    const previous = emptyGraph({
      services: [service("service:orders", "orders"), service("service:payments", "payments")],
      edges: [
        {
          id: "edge:service:orders->service:payments:http:POST /v1/charges",
          from: "service:orders",
          to: "service:payments",
          kind: "http",
          contract: "POST /v1/charges",
          evidence: [{ file: "orders/app/clients.py", line: 12, snippet: "httpx.post", extractor: "source-http" }],
        },
      ],
    });
    const next = emptyGraph({
      services: [
        service("service:orders", "orders"),
        service("service:payments", "payments"),
        service("service:notifications", "notifications"),
      ],
      edges: [
        {
          id: "edge:service:orders->service:payments:http:POST /v1/charges",
          from: "service:orders",
          to: "service:payments",
          kind: "http",
          contract: "POST /v1/charges",
          evidence: [{ file: "orders/app/clients.py", line: 12, snippet: "httpx.post", extractor: "source-http" }],
        },
        {
          id: "edge:service:payments->service:orders:http:GET /v1/orders",
          from: "service:payments",
          to: "service:orders",
          kind: "http",
          contract: "GET /v1/orders",
          evidence: [{ file: "payments/src/server.ts", line: 9, snippet: "fetch", extractor: "source-http" }],
        },
        {
          id: "edge:service:orders->service:notifications:http:POST /v1/notify",
          from: "service:orders",
          to: "service:notifications",
          kind: "http",
          contract: "POST /v1/notify",
          evidence: [{ file: "orders/app/clients.py", line: 18, snippet: "httpx.post", extractor: "source-http" }],
        },
      ],
    });
    const report = diffGraphs(previous, next);
    expect(report.hasDrift).toBe(true);
    expect(report.addedServices.map((node) => node.id)).toEqual(["service:notifications"]);
    expect(report.removedServices).toEqual([]);
    expect(report.addedEdges.map((edge) => edge.contract).sort()).toEqual(["GET /v1/orders", "POST /v1/notify"]);
    expect(report.addedEdges.find((edge) => edge.contract === "POST /v1/notify")?.evidencePaths).toEqual([
      "orders/app/clients.py:18",
    ]);
    expect(report.removedEdges).toEqual([]);
    expect(report.blastRadiusChanges).toEqual([
      {
        serviceId: "service:orders",
        serviceName: "orders",
        previousUpstreamCount: 1,
        nextUpstreamCount: 2,
        previousDownstreamCount: 0,
        nextDownstreamCount: 1,
      },
      {
        serviceId: "service:payments",
        serviceName: "payments",
        previousUpstreamCount: 0,
        nextUpstreamCount: 1,
        previousDownstreamCount: 1,
        nextDownstreamCount: 1,
      },
    ]);
  });

  it("detects removed services and edges with evidence paths", () => {
    const previous = emptyGraph({
      services: [service("service:orders", "orders"), service("service:payments", "payments")],
      edges: [
        {
          id: "edge:service:orders->service:payments:http:POST /v1/charges",
          from: "service:orders",
          to: "service:payments",
          kind: "http",
          contract: "POST /v1/charges",
          evidence: [{ file: "orders/app/clients.py", line: 12, snippet: "httpx.post", extractor: "source-http" }],
        },
      ],
    });
    const next = emptyGraph({
      services: [service("service:orders", "orders")],
    });
    const report = diffGraphs(previous, next);
    expect(report.hasDrift).toBe(true);
    expect(report.removedServices.map((node) => node.id)).toEqual(["service:payments"]);
    expect(report.removedEdges[0]?.contract).toBe("POST /v1/charges");
    expect(report.removedEdges[0]?.evidencePaths).toEqual(["orders/app/clients.py:12"]);
  });

  it("detects added and removed endpoints on an existing service", () => {
    const previous = emptyGraph({
      services: [
        service("service:orders", "orders", [
          endpoint("service:orders", "GET", "/v1/orders"),
          endpoint("service:orders", "POST", "/v1/orders"),
        ]),
      ],
    });
    const next = emptyGraph({
      services: [
        service("service:orders", "orders", [
          endpoint("service:orders", "GET", "/v1/orders"),
          endpoint("service:orders", "GET", "/v1/orders/{id}"),
        ]),
      ],
    });
    const report = diffGraphs(previous, next);
    expect(report.hasDrift).toBe(true);
    expect(report.endpointsAdded.map((item) => item.path)).toEqual(["/v1/orders/{id}"]);
    expect(report.endpointsRemoved.map((item) => item.path)).toEqual(["/v1/orders"]);
    expect(report.summary.endpointsAdded).toBe(1);
    expect(report.summary.endpointsRemoved).toBe(1);
  });
});

describe("drift CLI", () => {
  it("prints JSON, writes --out, and exits 2 with --fail-on-drift", async () => {
    const dir = await tempDir("atlas-drift-cli-");
    const oldGraph = emptyGraph({ services: [service("service:orders", "orders")] });
    const newGraph = emptyGraph({
      services: [service("service:orders", "orders"), service("service:payments", "payments")],
    });
    const oldPath = path.join(dir, "old.json");
    const newPath = path.join(dir, "new.json");
    const outPath = path.join(dir, "DRIFT.md");
    await writeFile(oldPath, `${JSON.stringify(oldGraph, null, 2)}\n`, "utf8");
    await writeFile(newPath, `${JSON.stringify(newGraph, null, 2)}\n`, "utf8");

    const jsonIo = captureIo();
    expect(await runCli(["node", "repo-atlas", "drift", oldPath, newPath, "--json"], jsonIo.io)).toBe(0);
    const parsed = JSON.parse(jsonIo.stdout) as { hasDrift: boolean; addedServices: Array<{ id: string }> };
    expect(parsed.hasDrift).toBe(true);
    expect(parsed.addedServices[0]?.id).toBe("service:payments");

    const outIo = captureIo();
    expect(await runCli(["node", "repo-atlas", "drift", oldPath, newPath, "--out", outPath], outIo.io)).toBe(0);
    expect(await readFile(outPath, "utf8")).toContain("Added services");

    const failIo = captureIo();
    expect(await runCli(["node", "repo-atlas", "drift", oldPath, newPath, "--fail-on-drift"], failIo.io)).toBe(2);

    const cleanIo = captureIo();
    expect(await runCli(["node", "repo-atlas", "drift", oldPath, oldPath, "--fail-on-drift"], cleanIo.io)).toBe(0);
  });

  it("returns a clear error for invalid graph JSON", async () => {
    const dir = await tempDir("atlas-drift-bad-");
    const bad = path.join(dir, "bad.json");
    const good = path.join(dir, "good.json");
    await writeFile(bad, "{not json", "utf8");
    await writeFile(good, `${JSON.stringify(emptyGraph(), null, 2)}\n`, "utf8");
    const io = captureIo();
    expect(await runCli(["node", "repo-atlas", "drift", bad, good], io.io)).toBe(1);
    expect(io.stderr).toContain("Invalid old graph JSON");
  });

  it("requires a path for --out and refuses to overwrite an input graph", async () => {
    const dir = await tempDir("atlas-drift-out-");
    const oldGraph = emptyGraph({ services: [service("service:orders", "orders")] });
    const newGraph = emptyGraph({
      services: [service("service:orders", "orders"), service("service:payments", "payments")],
    });
    const oldPath = path.join(dir, "old.json");
    const newPath = path.join(dir, "new.json");
    const oldText = `${JSON.stringify(oldGraph, null, 2)}\n`;
    const newText = `${JSON.stringify(newGraph, null, 2)}\n`;
    await writeFile(oldPath, oldText, "utf8");
    await writeFile(newPath, newText, "utf8");

    const missingIo = captureIo();
    expect(await runCli(["node", "repo-atlas", "drift", oldPath, newPath, "--out"], missingIo.io)).toBe(1);
    expect(missingIo.stderr).toContain("Missing path for --out");

    const overwriteOld = captureIo();
    expect(await runCli(["node", "repo-atlas", "drift", oldPath, newPath, "--out", oldPath], overwriteOld.io)).toBe(1);
    expect(overwriteOld.stderr).toContain("Refusing to write --out onto an input graph path");
    expect(await readFile(oldPath, "utf8")).toBe(oldText);

    const overwriteNew = captureIo();
    expect(await runCli(["node", "repo-atlas", "drift", oldPath, newPath, `--out=${newPath}`], overwriteNew.io)).toBe(1);
    expect(overwriteNew.stderr).toContain("Refusing to write --out onto an input graph path");
    expect(await readFile(newPath, "utf8")).toBe(newText);
  });
});

describe("automatic drift on re-ingest", () => {
  it("writes a baseline DRIFT.md on first ingest and a drift report after architecture changes", async () => {
    const workspace = await tempDir("atlas-drift-ws-");
    await writeTree(workspace, {
      "orders/package.json": JSON.stringify({ name: "orders" }),
      "orders/src/index.ts": 'fetch("http://payments:8082/v1/charges")\n',
      "payments/package.json": JSON.stringify({ name: "payments" }),
    });
    const out = await tempDir("atlas-drift-out-");
    const first = captureIo();
    expect(await runCli(["node", "repo-atlas", "ingest", workspace, "--out", out], first.io)).toBe(0);
    const baseline = await readFile(path.join(out, "DRIFT.md"), "utf8");
    expect(baseline).toContain("Baseline established");
    expect(await readFile(path.join(out, "README.md"), "utf8")).toContain("DRIFT.md");
    expect(await readFile(path.join(out, "ARD.md"), "utf8")).toContain("DRIFT.md");

    await writeTree(workspace, {
      "notifications/package.json": JSON.stringify({ name: "notifications" }),
    });
    const second = captureIo();
    expect(await runCli(["node", "repo-atlas", "ingest", workspace, "--out", out], second.io)).toBe(0);
    const drift = await readFile(path.join(out, "DRIFT.md"), "utf8");
    expect(drift).toContain("Architecture drift was detected");
    expect(drift).toContain("service:notifications");
    expect(second.stdout).toContain("Architecture drift detected");
  });

  it("warns and starts a fresh baseline when the previous atlas-graph.json is unreadable", async () => {
    const workspace = await tempDir("atlas-drift-corrupt-ws-");
    await writeTree(workspace, {
      "orders/package.json": JSON.stringify({ name: "orders" }),
    });
    const out = await tempDir("atlas-drift-corrupt-out-");
    expect(await runCli(["node", "repo-atlas", "ingest", workspace, "--out", out], captureIo().io)).toBe(0);

    await writeFile(path.join(out, "atlas-graph.json"), "{not json", "utf8");
    const io = captureIo();
    expect(await runCli(["node", "repo-atlas", "ingest", workspace, "--out", out], io.io)).toBe(0);
    expect(io.stderr).toContain("previous-graph-unreadable");
    expect(io.stdout).toContain("unreadable");
    const drift = await readFile(path.join(out, "DRIFT.md"), "utf8");
    expect(drift).toContain("previous `atlas-graph.json` was unreadable");
    expect(drift).toContain("fresh baseline was started");
    expect(drift).not.toContain("No previous `atlas-graph.json` was present");
    expect(await readFile(path.join(out, "README.md"), "utf8")).toContain("previous-graph-unreadable");
  });
});

describe("writeVault drift helper", () => {
  it("compares against the previous atlas-graph.json snapshot", async () => {
    const workspace = await tempDir("atlas-drift-vault-");
    await writeTree(workspace, {
      "alpha/package.json": JSON.stringify({ name: "alpha" }),
    });
    const graph = buildGraph(await ingestWorkspace(workspace));
    const out = await tempDir("atlas-drift-vault-out-");
    const first = await writeVault(graph, out);
    expect(first.baseline).toBe(true);
    const second = await writeVault(graph, out);
    expect(second.baseline).toBe(false);
    expect(second.hasDrift).toBe(false);
  });

  it("renders endpoint drift in DRIFT.md", async () => {
    const previous = emptyGraph({
      services: [service("service:orders", "orders", [endpoint("service:orders", "GET", "/health")])],
    });
    const next = emptyGraph({
      services: [
        service("service:orders", "orders", [
          endpoint("service:orders", "GET", "/health"),
          endpoint("service:orders", "POST", "/v1/orders"),
        ]),
      ],
    });
    const out = await tempDir("atlas-drift-endpoints-");
    await writeVault(previous, out);
    const report = await writeVault(next, out);
    expect(report.hasDrift).toBe(true);
    expect(report.endpointsAdded).toHaveLength(1);
    const drift = await readFile(path.join(out, "DRIFT.md"), "utf8");
    expect(drift).toContain("Added endpoints");
    expect(drift).toContain("/v1/orders");
  });
});
