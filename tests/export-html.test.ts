import { link, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import type { AtlasGraph } from "../src/domain/types.js";
import { serializeForHtml } from "../src/export/serialize.js";
import { ingestFixture, ingestWorkspaceFixture, repoRoot } from "./helpers.js";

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

function extractPayload(html: string): unknown {
  const match = html.match(/<script type="application\/json" id="atlas-payload">([\s\S]*?)<\/script>/);
  expect(match?.[1]).toBeTruthy();
  return JSON.parse(match?.[1] ?? "null") as unknown;
}

function assertNoExternalAssets(html: string): void {
  expect(html).not.toMatch(/<script[^>]+src=["']https?:\/\//i);
  expect(html).not.toMatch(/<link[^>]+href=["']https?:\/\//i);
  expect(html).not.toMatch(/@import\s+url\(["']?https?:\/\//i);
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

describe("export-html", () => {
  it("writes a self-contained explorer from the harbor-market vault", async () => {
    const { vaultDir } = await ingestFixture();
    const outFile = path.join(await mkdtemp(path.join(os.tmpdir(), "repo-atlas-html-")), "atlas.html");
    const io = captureIo();
    const code = await runCli(["node", "repo-atlas", "export-html", vaultDir, "--out", outFile], io.io);
    expect(code).toBe(0);
    expect(io.stdout).toContain("Wrote Atlas Explorer");

    const html = await readFile(outFile, "utf8");
    expect(html).toContain("<title>Harbor Market · Atlas Explorer</title>");
    expect(html).toContain("id=\"atlas-payload\"");
    expect(html).toContain("First-week guide");
    expect(html).toContain("Architecture drift");
    assertNoExternalAssets(html);

    const payload = extractPayload(html) as {
      graph: AtlasGraph;
      driftMarkdown: string | null;
      serviceDocs: Record<string, { firstWeekGuide: string | null }>;
    };
    expect(payload.graph.firm).toBe("Harbor Market");
    expect(payload.graph.services.some((service) => service.name === "orders")).toBe(true);
    expect(payload.driftMarkdown).toContain("Architecture drift");
    expect(payload.serviceDocs["service:orders"]?.firstWeekGuide).toContain("First-week guide");
  });

  it("defaults --out to <vault-dir>/atlas.html and supports --graph alone", async () => {
    const { vaultDir } = await ingestFixture();
    const defaultIo = captureIo();
    const defaultCode = await runCli(["node", "repo-atlas", "export-html", vaultDir], defaultIo.io);
    expect(defaultCode).toBe(0);
    const defaultHtml = await readFile(path.join(vaultDir, "atlas.html"), "utf8");
    expect(defaultHtml).toContain("Harbor Market");
    const rewriteIo = captureIo();
    const rewriteCode = await runCli(["node", "repo-atlas", "export-html", vaultDir], rewriteIo.io);
    expect(rewriteCode).toBe(0);

    const graphOnlyDir = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-graph-"));
    const graphPath = path.join(graphOnlyDir, "atlas-graph.json");
    await writeFile(graphPath, await readFile(path.join(vaultDir, "atlas-graph.json"), "utf8"), "utf8");
    const graphOut = path.join(graphOnlyDir, "explorer.html");
    const graphIo = captureIo();
    const graphCode = await runCli(
      ["node", "repo-atlas", "export-html", "--graph", graphPath, "--out", graphOut],
      graphIo.io,
    );
    expect(graphCode).toBe(0);
    const graphHtml = await readFile(graphOut, "utf8");
    const payload = extractPayload(graphHtml) as { graph: AtlasGraph; driftMarkdown: string | null };
    expect(payload.graph.services.length).toBeGreaterThan(0);
    expect(payload.driftMarkdown).toBeNull();
  });

  it("escapes adversarial service and endpoint names in the embedded payload", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-xss-"));
    const attack = "</script><img src=x onerror=alert(1)>";
    const graph = emptyGraph({
      firm: attack,
      services: [
        {
          id: "service:xss",
          kind: "service",
          name: attack,
          folderName: "xss",
          repoPath: "xss",
          language: "typescript",
          ports: [],
          endpoints: [
            {
              id: "endpoint:xss",
              serviceId: "service:xss",
              protocol: "http",
              method: "GET",
              path: attack,
              evidence: [],
            },
          ],
          evidence: [],
        },
      ],
    });
    const graphPath = path.join(dir, "atlas-graph.json");
    await writeFile(graphPath, `${JSON.stringify(graph, null, 2)}\n`, "utf8");
    const outFile = path.join(dir, "atlas.html");
    const io = captureIo();
    const code = await runCli(["node", "repo-atlas", "export-html", "--graph", graphPath, "--out", outFile], io.io);
    expect(code).toBe(0);

    const html = await readFile(outFile, "utf8");
    expect(html).not.toContain("</script><img src=x onerror=alert(1)>");
    expect(html).toContain("\\u003c/script\\u003e");
    expect(html).toContain("&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;");
    const payload = extractPayload(html) as { graph: AtlasGraph };
    expect(payload.graph.firm).toBe(attack);
    expect(payload.graph.services[0]?.name).toBe(attack);
    expect(payload.graph.services[0]?.endpoints[0]?.path).toBe(attack);
    expect(serializeForHtml({ name: attack })).not.toContain("<");
  });

  it("rejects missing and corrupt graphs", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-bad-"));
    const missingIo = captureIo();
    const missingCode = await runCli(
      ["node", "repo-atlas", "export-html", dir, "--out", path.join(dir, "out.html")],
      missingIo.io,
    );
    expect(missingCode).toBe(1);
    expect(missingIo.stderr.length).toBeGreaterThan(0);

    const corruptPath = path.join(dir, "atlas-graph.json");
    await writeFile(corruptPath, "{not-json", "utf8");
    const corruptIo = captureIo();
    const corruptCode = await runCli(
      ["node", "repo-atlas", "export-html", "--graph", corruptPath, "--out", path.join(dir, "out.html")],
      corruptIo.io,
    );
    expect(corruptCode).toBe(1);
    expect(corruptIo.stderr).toMatch(/Invalid export graph JSON|Could not read export graph/);

    const invalidPath = path.join(dir, "invalid.json");
    await writeFile(invalidPath, `${JSON.stringify({ version: "1" })}\n`, "utf8");
    const invalidIo = captureIo();
    const invalidCode = await runCli(
      ["node", "repo-atlas", "export-html", "--graph", invalidPath, "--out", path.join(dir, "out.html")],
      invalidIo.io,
    );
    expect(invalidCode).toBe(1);
    expect(invalidIo.stderr).toContain("Invalid export atlas graph");
  });

  it("refuses to overwrite graph or vault files, including symlink and hardlink aliases", async () => {
    const { vaultDir } = await ingestFixture();
    const graphPath = path.join(vaultDir, "atlas-graph.json");
    const readmePath = path.join(vaultDir, "README.md");

    const graphIo = captureIo();
    const graphCode = await runCli(["node", "repo-atlas", "export-html", vaultDir, "--out", graphPath], graphIo.io);
    expect(graphCode).toBe(1);
    expect(graphIo.stderr).toContain("Refusing to overwrite");

    const readmeIo = captureIo();
    const readmeCode = await runCli(["node", "repo-atlas", "export-html", vaultDir, "--out", readmePath], readmeIo.io);
    expect(readmeCode).toBe(1);
    expect(readmeIo.stderr).toContain("Refusing to overwrite");

    const aliasDir = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-alias-"));
    const symlinkOut = path.join(aliasDir, "alias.html");
    await symlink(graphPath, symlinkOut);
    const symlinkIo = captureIo();
    const symlinkCode = await runCli(
      ["node", "repo-atlas", "export-html", vaultDir, "--out", symlinkOut],
      symlinkIo.io,
    );
    expect(symlinkCode).toBe(1);
    expect(symlinkIo.stderr).toContain("Refusing to overwrite");

    const hardlinkOut = path.join(aliasDir, "hard.html");
    await link(graphPath, hardlinkOut);
    const hardIo = captureIo();
    const hardCode = await runCli(["node", "repo-atlas", "export-html", vaultDir, "--out", hardlinkOut], hardIo.io);
    expect(hardCode).toBe(1);
    expect(hardIo.stderr).toContain("Refusing to overwrite");
  });

  it("prints help and rejects missing --out values and unknown flags", async () => {
    const helpIo = captureIo();
    const helpCode = await runCli(["node", "repo-atlas", "export-html", "--help"], helpIo.io);
    expect(helpCode).toBe(0);
    expect(helpIo.stdout).toContain("repo-atlas export-html");
    expect(helpIo.stderr).toBe("");

    const shortHelpIo = captureIo();
    const shortHelpCode = await runCli(["node", "repo-atlas", "export-html", "-h"], shortHelpIo.io);
    expect(shortHelpCode).toBe(0);
    expect(shortHelpIo.stdout).toContain("Atlas Explorer");

    const rootHelpIo = captureIo();
    const rootHelpCode = await runCli(["node", "repo-atlas", "--help"], rootHelpIo.io);
    expect(rootHelpCode).toBe(0);
    expect(rootHelpIo.stdout).toContain("export-html");

    const missingOutIo = captureIo();
    const missingOutCode = await runCli(["node", "repo-atlas", "export-html", "vault", "--out"], missingOutIo.io);
    expect(missingOutCode).toBe(1);
    expect(missingOutIo.stderr).toContain("Missing value for --out");

    const unknownIo = captureIo();
    const unknownCode = await runCli(["node", "repo-atlas", "export-html", "vault", "--nope"], unknownIo.io);
    expect(unknownCode).toBe(1);
    expect(unknownIo.stderr).toContain("Unknown flag: --nope");
  });

  it("embeds vault markdown without requiring a services directory to exist", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-partial-"));
    await mkdir(path.join(dir, "services", "orders"), { recursive: true });
    await writeFile(path.join(dir, "atlas-graph.json"), `${JSON.stringify(emptyGraph({
      services: [
        {
          id: "service:orders",
          kind: "service",
          name: "orders",
          folderName: "orders",
          repoPath: "orders",
          language: "python",
          ports: [],
          endpoints: [],
          evidence: [],
        },
      ],
    }), null, 2)}\n`, "utf8");
    await writeFile(path.join(dir, "services", "orders", "README.md"), "# orders\n", "utf8");
    const outFile = path.join(dir, "atlas.html");
    const io = captureIo();
    const code = await runCli(["node", "repo-atlas", "export-html", dir, "--out", outFile], io.io);
    expect(code).toBe(0);
    const payload = extractPayload(await readFile(outFile, "utf8")) as {
      serviceDocs: Record<string, { readme: string | null; firstWeekGuide: string | null }>;
    };
    expect(payload.serviceDocs["service:orders"]?.readme).toContain("# orders");
    expect(payload.serviceDocs["service:orders"]?.firstWeekGuide).toBeNull();
  });

  it("embeds GraphQL and gRPC contracts and explorer filters from cedar-relay", async () => {
    const { vaultDir, graph } = await ingestWorkspaceFixture(path.join(repoRoot, "examples", "cedar-relay"));
    const outFile = path.join(await mkdtemp(path.join(os.tmpdir(), "repo-atlas-cedar-html-")), "atlas.html");
    const io = captureIo();
    const code = await runCli(["node", "repo-atlas", "export-html", vaultDir, "--out", outFile], io.io);
    expect(code).toBe(0);

    const html = await readFile(outFile, "utf8");
    expect(html).toContain('data-protocol="grpc"');
    expect(html).toContain('data-protocol="graphql"');
    expect(html).toContain('<option value="grpc">gRPC</option>');
    expect(html).toContain('<option value="graphql">GraphQL</option>');
    expect(html).toContain("Math.max(0.2, Math.min(1.45, fit))");
    expect(html).toContain('id="legend"');
    assertNoExternalAssets(html);

    const payload = extractPayload(html) as { graph: AtlasGraph };
    expect(payload.graph.services.some((service) =>
      service.endpoints.some((endpoint) => endpoint.protocol === "grpc" && endpoint.path === "CatalogService/GetItem"),
    )).toBe(true);
    expect(payload.graph.services.some((service) =>
      service.endpoints.some((endpoint) => endpoint.protocol === "graphql" && endpoint.path === "featured"),
    )).toBe(true);
    expect(graph.edges.some((edge) => edge.kind === "grpc")).toBe(true);
  });
});
