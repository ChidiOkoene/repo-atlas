import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { buildGraph } from "../src/graph/build.js";
import { ingestWorkspace } from "../src/ingest/pipeline.js";
import { findLineNumber, LineIndex } from "../src/util/fs.js";
import { writeVault } from "../src/vault/render.js";
import { fixtureWorkspace } from "./helpers.js";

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

describe("path traversal protection", () => {
  it("keeps sanitized service folders inside the vault services directory", async () => {
    const workspace = await tempDir("atlas-escape-ws-");
    await writeTree(workspace, {
      "docker-compose.yml": `services:
  "../escaped":
    image: nginx
  "..":
    image: nginx
  "svc/slash":
    image: nginx
  safe:
    build: ./safe
`,
      "safe/package.json": JSON.stringify({ name: "safe", scripts: { start: "node index.js" } }),
    });
    const out = await tempDir("atlas-escape-out-");
    const inventory = await ingestWorkspace(workspace);
    const graph = buildGraph(inventory);
    await writeVault(graph, out);

    const readme = await readFile(path.join(out, "README.md"), "utf8");
    expect(readme).toContain("architecture vault");
    expect(graph.warnings.some((item) => item.code === "sanitized-name")).toBe(true);

    for (const service of graph.services) {
      expect(service.folderName.includes("..")).toBe(false);
      expect(service.folderName.includes("/")).toBe(false);
      expect(service.id).not.toBe("service:");
      const overview = await readFile(path.join(out, "services", service.folderName, "README.md"), "utf8");
      expect(overview.length).toBeGreaterThan(0);
    }

    await expect(readFile(path.join(out, "escaped", "README.md"), "utf8")).rejects.toThrow();
  });
});

describe("line index performance", () => {
  it("computes line numbers without quadratic rescans and skips binary files", async () => {
    const lines = Array.from({ length: 40000 }, (_, index) =>
      index === 39999 ? 'fetch("http://orders:8081/v1/orders")' : `const x${index} = ${index};`,
    );
    const source = `${lines.join("\n")}\n`;
    const started = Date.now();
    const index = new LineIndex(source);
    expect(index.lineAt(source.lastIndexOf("fetch"))).toBe(40000);
    expect(findLineNumber(source, source.lastIndexOf("fetch"))).toBe(40000);
    expect(Date.now() - started).toBeLessThan(2000);

    const workspace = await tempDir("atlas-bin-");
    await writeTree(workspace, {
      "svc/package.json": JSON.stringify({ name: "svc" }),
      "svc/src/app.ts": 'fetch("http://orders:8081/health")\n',
    });
    await writeFile(path.join(workspace, "svc/src/blob.ts"), Buffer.from([0, 1, 2, 3, 4]));
    const inventory = await ingestWorkspace(workspace);
    expect(inventory.warnings.some((item) => item.code === "binary-skip")).toBe(true);
    expect(inventory.calls.some((call) => call.targetHint === "orders")).toBe(true);
  });
});

describe("resilient parsing", () => {
  it("continues ingest when compose, openapi, k8s, or config files are malformed", async () => {
    const workspace = await tempDir("atlas-bad-");
    await writeTree(workspace, {
      "atlas.config.json": "\uFEFF{not json",
      "docker-compose.yml": "services: [\n  - broken",
      "k8s/bad.yaml": "kind: Deployment\nmetadata: [\n",
      "ok/package.json": JSON.stringify({ name: "ok" }),
      "ok/openapi.yaml": "openapi: 3.0.3\npaths: [\n",
      "ok/src/index.ts": 'fetch("http://example.internal/health")\n',
    });
    const inventory = await ingestWorkspace(workspace);
    const graph = buildGraph(inventory);
    expect(graph.services.some((service) => service.name === "ok")).toBe(true);
    expect(graph.warnings.some((item) => item.code === "config-parse")).toBe(true);
    expect(graph.warnings.some((item) => item.code === "compose-parse")).toBe(true);
    expect(graph.warnings.some((item) => item.code === "openapi-parse")).toBe(true);
    expect(graph.warnings.some((item) => item.code === "k8s-parse")).toBe(true);

    const out = await tempDir("atlas-bad-out-");
    const io = captureIo();
    const code = await runCli(["node", "repo-atlas", "ingest", workspace, `--out=${out}`], io.io);
    expect(code).toBe(0);
    expect(io.stderr).toContain("Warnings:");
    const vaultReadme = await readFile(path.join(out, "README.md"), "utf8");
    expect(vaultReadme).toContain("## Warnings");
  });
});

describe("id collisions", () => {
  it("disambiguates colliding service and topic ids", async () => {
    const workspace = await tempDir("atlas-collide-");
    await writeTree(workspace, {
      "Orders/package.json": JSON.stringify({ name: "Orders" }),
      "Orders/src/index.ts": 'producer.send({ topic: "a.b" })\n',
      "orders/package.json": JSON.stringify({ name: "orders-dup" }),
      "svc-under/package.json": JSON.stringify({ name: "svc-under" }),
      "svc_under/package.json": JSON.stringify({ name: "svc_under" }),
      "svc_under/src/index.ts": 'producer.send({ topic: "a-b" })\n',
    });
    const graph = buildGraph(await ingestWorkspace(workspace));
    const ids = graph.services.map((service) => service.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(graph.warnings.some((item) => item.code === "id-collision")).toBe(true);
    const topicIds = graph.queues.map((queue) => queue.id);
    expect(topicIds).toEqual(expect.arrayContaining(["queue:a.b", "queue:a-b"]));
  });
});

describe("workspace protection and stale folders", () => {
  it("refuses vault output inside the workspace service tree and prunes removed services", async () => {
    const io = captureIo();
    const refused = await runCli(
      ["node", "repo-atlas", "ingest", fixtureWorkspace, "--out", fixtureWorkspace],
      io.io,
    );
    expect(refused).toBe(1);
    expect(io.stderr).toContain("Refusing to write vault");

    const workspace = await tempDir("atlas-prune-ws-");
    await writeTree(workspace, {
      "alpha/package.json": JSON.stringify({ name: "alpha" }),
      "beta/package.json": JSON.stringify({ name: "beta" }),
    });
    const out = await tempDir("atlas-prune-out-");
    expect(await runCli(["node", "repo-atlas", "ingest", workspace, "--out", out], captureIo().io)).toBe(0);
    await writeFile(path.join(out, "services", "beta", "README.md"), "stale", "utf8");
    await mkdir(path.join(workspace, "beta"), { recursive: true });
    const { rm } = await import("node:fs/promises");
    await rm(path.join(workspace, "beta"), { recursive: true, force: true });
    expect(await runCli(["node", "repo-atlas", "ingest", workspace, "--out", out], captureIo().io)).toBe(0);
    await expect(readFile(path.join(out, "services", "beta", "README.md"), "utf8")).rejects.toThrow();
    const alpha = await readFile(path.join(out, "services", "alpha", "README.md"), "utf8");
    expect(alpha).toContain("# alpha");
  });
});

describe("discovery", () => {
  it("finds nested manifests, java/rust repos, monorepo packages, and reports skipped folders", async () => {
    const workspace = await tempDir("atlas-discover-");
    await writeTree(workspace, {
      "pnpm-workspace.yaml": "packages:\n  - apps/*\n  - packages/*\n",
      "apps/web/package.json": JSON.stringify({ name: "web" }),
      "packages/ui/package.json": JSON.stringify({ name: "ui" }),
      "prototype/requirements.txt": "fastapi\n",
      "billing/pom.xml": "<project><artifactId>billing</artifactId></project>\n",
      "worker/Cargo.toml": "[package]\nname = \"worker\"\n",
      "notes/README.md": "not a service\n",
      "orders/package.json": JSON.stringify({ name: "orders" }),
      "orders/docker-compose.yml": "services:\n  orders:\n    build: .\n    ports: ['8081:8081']\n",
    });
    const inventory = await ingestWorkspace(workspace);
    const ids = inventory.repos.map((repo) => repo.id).sort();
    expect(ids).toEqual(expect.arrayContaining(["apps/web", "packages/ui", "prototype", "billing", "worker", "orders"]));
    expect(inventory.warnings.some((item) => item.code === "skipped-folder" && item.message.includes("notes"))).toBe(true);
    expect(inventory.portsByService.orders).toEqual(expect.arrayContaining([8081]));
  });
});

describe("setup commands and datastore dedup", () => {
  it("uses lockfile package managers and real scripts, and links DATABASE_URL to postgres", async () => {
    const workspace = await tempDir("atlas-setup-");
    await writeTree(workspace, {
      "docker-compose.yml": `services:
  api:
    build: ./api
    environment:
      DATABASE_URL: postgres://api:api@postgres:5432/api
  postgres:
    image: postgres:16
`,
      "api/package.json": JSON.stringify({ name: "api", scripts: { test: "vitest", dev: "vite" } }),
      "api/pnpm-lock.yaml": "lockfileVersion: 9\n",
      "api/src/index.ts": "const url = process.env.DATABASE_URL;\n",
    });
    const out = await tempDir("atlas-setup-out-");
    const graph = buildGraph(await ingestWorkspace(workspace));
    await writeVault(graph, out);
    const guide = await readFile(path.join(out, "services", "api", "FIRST-WEEK-GUIDE.md"), "utf8");
    expect(guide).toContain("pnpm install");
    expect(guide).toContain("pnpm test");
    expect(guide).toContain("pnpm dev");
    expect(guide).not.toContain("npm start");
    expect(graph.datastores.map((node) => node.name)).toEqual(["postgres"]);
    expect(graph.datastores.some((node) => node.name === "DATABASE_URL")).toBe(false);
  });
});

describe("escaping and CLI hygiene", () => {
  it("escapes mermaid/markdown, validates graph JSON, and ignores localhost externals", async () => {
    const workspace = await tempDir("atlas-escape-md-");
    await writeTree(workspace, {
      "quote\"svc/package.json": JSON.stringify({ name: 'quote"svc' }),
      "quote\"svc/src/index.ts":
        'fetch("http://localhost:3000/health")\nfetch("http://orders:8081/v1", { method: "PUT" })\n',
      "orders/package.json": JSON.stringify({ name: "orders" }),
      "go-svc/go.mod": "module example.com/go-svc\n",
      "go-svc/main.go": 'package main\nfunc main() { http.Get("http://orders:8081/health"); http.NewRequest("PATCH", "http://orders:8081/v1", nil) }\n',
    });
    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(graph.externals.some((node) => node.name === "localhost")).toBe(false);
    const put = graph.edges.find((edge) => edge.contract?.startsWith("PUT "));
    expect(put).toBeDefined();
    expect(graph.edges.some((edge) => edge.from.includes("go-svc") && edge.to === "service:orders")).toBe(true);

    const out = await tempDir("atlas-escape-md-out-");
    await writeVault(graph, out);
    const ard = await readFile(path.join(out, "ARD.md"), "utf8");
    const mermaid = ard.split("```mermaid")[1] ?? "";
    expect(mermaid).not.toContain('quote"svc');
    expect(ard).toContain("quote'svc");

    const badGraph = path.join(out, "bad.json");
    await writeFile(badGraph, "{}\n", "utf8");
    const io = captureIo();
    const code = await runCli(["node", "repo-atlas", "blast-radius", badGraph, "orders"], io.io);
    expect(code).toBe(1);
    expect(io.stderr).toContain("Invalid atlas graph");

    const good = path.join(out, "atlas-graph.json");
    const filesIo = captureIo();
    const filesCode = await runCli(
      ["node", "repo-atlas", "blast-radius", good, "orders", "--files", "does-not-exist.ts"],
      filesIo.io,
    );
    expect(filesCode).toBe(0);
    expect(filesIo.stderr).toContain("--files matched no evidence");
  });
});

describe("compose evidence scoping", () => {
  it("records depends_on and env lines from the matching service block", async () => {
    const workspace = await tempDir("atlas-compose-lines-");
    await writeTree(workspace, {
      "docker-compose.yml": `services:
  alpha:
    build: ./alpha
    environment:
      SHARED: http://orders:8081
    depends_on:
      - orders
  beta:
    build: ./beta
    environment:
      SHARED: http://orders:8081
    depends_on:
      - orders
  orders:
    image: nginx
`,
      "alpha/package.json": JSON.stringify({ name: "alpha" }),
      "beta/package.json": JSON.stringify({ name: "beta" }),
    });
    const inventory = await ingestWorkspace(workspace);
    const betaDep = inventory.dependsOn.find((dep) => dep.from === "beta" && dep.to === "orders" && dep.evidence.extractor === "compose");
    expect(betaDep?.evidence.line).toBeGreaterThan(8);
  });
});
