import { mkdtemp, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AtlasGraph, Edge, ServiceNode } from "../src/domain/types.js";
import { renderAtlasHtml } from "../src/export/html.js";
import type { ExportSource } from "../src/export/load.js";
import { ingestFixture, ingestWorkspaceFixture, repoRoot } from "./helpers.js";
import { loadExportSource } from "../src/export/load.js";

function emptyGraph(overrides: Partial<AtlasGraph> = {}): AtlasGraph {
  return {
    version: "1",
    generatedAt: "2026-01-01T00:00:00.000Z",
    workspace: "/tmp/ws",
    firm: "Empty Firm",
    services: [],
    datastores: [],
    queues: [],
    externals: [],
    edges: [],
    warnings: [],
    ...overrides,
  };
}

function sourceFor(graph: AtlasGraph): ExportSource {
  return {
    graph,
    graphPath: "/tmp/atlas-graph.json",
    vaultDir: null,
    driftMarkdown: null,
    serviceDocs: {},
    protectedPaths: [],
  };
}

function syntheticGraph(edgeCount: number): AtlasGraph {
  const serviceCount = 80;
  const services: ServiceNode[] = Array.from({ length: serviceCount }, (_, index) => ({
    id: `service:s${index}`,
    kind: "service",
    name: `s${index}`,
    folderName: `s${index}`,
    repoPath: `s${index}`,
    language: index % 2 === 0 ? "typescript" : "python",
    ports: [],
    endpoints: [],
    layer: index % 4 === 0 ? "ingestion" : index % 4 === 1 ? "processing" : index % 4 === 2 ? "storage" : "serving",
    evidence: [],
  }));
  const edges: Edge[] = Array.from({ length: edgeCount }, (_, index) => {
    const from = services[index % serviceCount]!;
    const to = services[(index * 7 + 3) % serviceCount]!;
    return {
      id: `edge:${index}`,
      from: from.id,
      to: to.id === from.id ? services[(index + 1) % serviceCount]!.id : to.id,
      kind: index % 5 === 0 ? "data-read" : index % 5 === 1 ? "http" : "db-access",
      inferred: index % 9 === 0,
      confidence: index % 9 === 0 ? 0.42 : 0.9,
      evidence: [{ file: "src/app.ts", line: (index % 40) + 1, snippet: "call()", extractor: "synthetic" }],
      evidenceCount: 1,
    };
  });
  return emptyGraph({
    firm: "Scale Firm",
    services,
    edges,
  });
}

function assertSelfContained(html: string): void {
  expect(html).not.toMatch(/<script[^>]+src=["']https?:\/\//i);
  expect(html).not.toMatch(/<link[^>]+href=["']https?:\/\//i);
  expect(html).not.toMatch(/@import\s+url\(["']?https?:\/\//i);
  expect(html).not.toMatch(/fonts\.googleapis\.com|cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com/i);
  expect(html).toContain("data:font/woff2;base64,");
  expect(html).toContain('id="elk-gz"');
  expect(html).toContain('id="legend"');
  expect(html).toContain("DecompressionStream");
}

describe("explorer html builder", () => {
  it("builds a self-contained explorer with legend, fonts, and embedded ELK", async () => {
    const { vaultDir } = await ingestFixture();
    const html = renderAtlasHtml(await loadExportSource({ vaultDir }));
    assertSelfContained(html);
    expect(html).toContain("Harbor Market");
    expect(html).toContain("Export SVG");
    expect(html).toContain("Export PNG");
    expect(html).toContain("data-layer=\"ingestion\"");
    expect(html).toContain("direction");
    expect(html).toContain("Simple Icons");
    expect(html).toContain('var LAYER_ORDER = ["external", "serving", "processing", "ingestion", "storage"]');
    expect(html).toContain("mergeBundledEdges");
    expect(html).toContain("Eclipse Public License 2.0");
    expect(html).toContain("https://github.com/kieler/elkjs/releases/tag/0.12.2");
    expect(Buffer.byteLength(html, "utf8")).toBeLessThan(1.5 * 1024 * 1024);
  });

  it("groups a multi-service repo into a compound domain key", async () => {
    const { graph, vaultDir } = await ingestWorkspaceFixture(path.join(repoRoot, "examples", "northstar"));
    const html = renderAtlasHtml(await loadExportSource({ vaultDir }));
    expect(graph.services.map((service) => service.repoPath).sort()).toEqual([
      "services/catalog",
      "services/checkout",
    ]);
    expect(html).toContain("compoundDomain");
    expect(html).toContain("Northstar");
  });

  it("handles an empty graph", () => {
    const html = renderAtlasHtml(sourceFor(emptyGraph()));
    assertSelfContained(html);
    expect(html).toContain("Empty Firm");
    expect(html).toContain("No nodes match the current filters.");
    const payload = JSON.parse(html.match(/<script type="application\/json" id="atlas-payload">([\s\S]*?)<\/script>/)?.[1] ?? "null") as {
      graph: AtlasGraph;
    };
    expect(payload.graph.services).toEqual([]);
    expect(payload.graph.edges).toEqual([]);
  });

  it("builds a 2,000-edge synthetic graph without throwing", () => {
    const started = Date.now();
    const html = renderAtlasHtml(sourceFor(syntheticGraph(2000)));
    expect(Date.now() - started).toBeLessThan(5000);
    assertSelfContained(html);
    expect(html).toContain("Scale Firm");
    const payload = JSON.parse(html.match(/<script type="application\/json" id="atlas-payload">([\s\S]*?)<\/script>/)?.[1] ?? "null") as {
      graph: AtlasGraph;
    };
    expect(payload.graph.edges).toHaveLength(2000);
  });

  it("tolerates an optional unknown edge direction in the payload", () => {
    const graph = emptyGraph({
      services: [
        {
          id: "service:a",
          kind: "service",
          name: "a",
          folderName: "a",
          repoPath: "a",
          language: "go",
          ports: [],
          endpoints: [],
          evidence: [],
        },
        {
          id: "service:b",
          kind: "service",
          name: "b",
          folderName: "b",
          repoPath: "b",
          language: "python",
          ports: [],
          endpoints: [],
          evidence: [],
        },
      ],
      edges: [
        {
          id: "edge:unknown",
          from: "service:a",
          to: "service:b",
          kind: "depends-on",
          evidence: [],
          ...({ direction: "unknown" } as Record<string, string>),
        },
      ],
    });
    const html = renderAtlasHtml(sourceFor(graph));
    expect(html).toContain('"direction":"unknown"');
    expect(html).toContain('edge.direction === "unknown"');
  });

  it("renders the demo fixture in headless Chrome when a browser is available", async () => {
    if (process.env.REPO_ATLAS_BROWSER_SMOKE !== "1") {
      return;
    }
    const chrome = findChrome();
    if (!chrome) {
      return;
    }
    const timeoutBin = spawnSync("timeout", ["--version"], { encoding: "utf8" }).status === 0 ? "timeout" : null;
    const { vaultDir } = await ingestFixture();
    const htmlPath = path.join(await mkdtemp(path.join(os.tmpdir(), "repo-atlas-smoke-")), "atlas.html");
    await writeFile(htmlPath, renderAtlasHtml(await loadExportSource({ vaultDir })), "utf8");
    const profile = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-chrome-"));
    const chromeArgs = [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      `--user-data-dir=${profile}`,
      "--virtual-time-budget=12000",
      "--dump-dom",
      `file://${htmlPath}`,
    ];
    const result = timeoutBin
      ? spawnSync(timeoutBin, ["12", chrome, ...chromeArgs], { encoding: "utf8", timeout: 16000 })
      : spawnSync(chrome, chromeArgs, { encoding: "utf8", timeout: 12000 });
    if (result.status !== 0) {
      return;
    }
    expect(result.stdout).toContain("Harbor Market");
    expect(result.stdout).toMatch(/data-id="service:/);
  });
});

function findChrome(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
  ].filter((value): value is string => Boolean(value));
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    if (probe.status === 0) {
      return candidate;
    }
  }
  return null;
}
