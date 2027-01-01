import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { hostFromUrl } from "../src/util/classify.js";
import { discoverRepos } from "../src/ingest/discover.js";
import { buildGraph } from "../src/graph/build.js";
import { ingestWorkspace } from "../src/ingest/pipeline.js";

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

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, contents, "utf8");
  }
}

describe("first-run CLI", () => {
  it("scans a single repo with no command and prints a summary", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-first-single-"));
    await writeTree(workspace, {
      "package.json": JSON.stringify({ name: "solo" }),
      "index.js": "export const ok = true;\n",
    });
    const io = captureIo();
    const previous = process.cwd();
    process.chdir(workspace);
    try {
      const code = await runCli(["node", "repo-atlas"], io.io);
      expect(code).toBe(0);
    } finally {
      process.chdir(previous);
    }
    expect(io.stdout).toContain("RepoAtlas summary");
    expect(io.stdout).toContain("single repository");
    expect(io.stdout).toContain("HTML:");
    expect(io.stderr).toContain("Detected single repository");
    const html = await readFile(path.join(workspace, ".repo-atlas", "vault", "atlas.html"), "utf8");
    expect(html).toContain("Atlas Explorer");
  });

  it("detects a folder of many repos", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-first-multi-"));
    await mkdir(path.join(workspace, "orders", ".git"), { recursive: true });
    await mkdir(path.join(workspace, "payments", ".git"), { recursive: true });
    await writeTree(workspace, {
      "orders/package.json": JSON.stringify({ name: "orders" }),
      "payments/package.json": JSON.stringify({ name: "payments" }),
    });
    const io = captureIo();
    const code = await runCli(["node", "repo-atlas", "--workspace", workspace, "--out", path.join(workspace, "vault"), "--no-html"], io.io);
    expect(code).toBe(0);
    expect(io.stdout).toContain("folder of repositories");
    expect(io.stdout).toContain("Services:   2");
  });

  it("writes a commented repo-atlas.yaml from init", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-init-"));
    await writeTree(workspace, {
      "package.json": JSON.stringify({ name: "solo" }),
    });
    const io = captureIo();
    const previous = process.cwd();
    process.chdir(workspace);
    try {
      const code = await runCli(["node", "repo-atlas", "init"], io.io);
      expect(code).toBe(0);
    } finally {
      process.chdir(previous);
    }
    const yaml = await readFile(path.join(workspace, "repo-atlas.yaml"), "utf8");
    expect(yaml).toContain("Detected layout: single-repo");
    expect(yaml).toContain("repos: []");
    expect(io.stdout).toContain("Wrote");
  });

  it("explains a missing GitHub token", async () => {
    const io = captureIo();
    const previous = {
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      GH_TOKEN: process.env.GH_TOKEN,
      REPO_ATLAS_GITHUB_TOKEN: process.env.REPO_ATLAS_GITHUB_TOKEN,
    };
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    delete process.env.REPO_ATLAS_GITHUB_TOKEN;
    try {
      const code = await runCli(["node", "repo-atlas", "--github", "example-org"], io.io);
      expect(code).toBe(1);
      expect(io.stderr).toMatch(/token/i);
      expect(io.stderr).toContain("GITHUB_TOKEN");
    } finally {
      if (previous.GITHUB_TOKEN !== undefined) process.env.GITHUB_TOKEN = previous.GITHUB_TOKEN;
      if (previous.GH_TOKEN !== undefined) process.env.GH_TOKEN = previous.GH_TOKEN;
      if (previous.REPO_ATLAS_GITHUB_TOKEN !== undefined) process.env.REPO_ATLAS_GITHUB_TOKEN = previous.REPO_ATLAS_GITHUB_TOKEN;
    }
  });

  it("explains when no manifests are found", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-empty-"));
    await writeTree(workspace, { "README.md": "nothing to scan\n" });
    const io = captureIo();
    const code = await runCli(["node", "repo-atlas", "--workspace", workspace, "--no-html"], io.io);
    expect(code).toBe(1);
    expect(io.stderr).toContain("No service manifests found");
    expect(io.stderr).toContain("package.json");
  });
});

describe("general discovery and attribution", () => {
  it("splits a git monorepo whose services live under src/", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-polyglot-"));
    await mkdir(path.join(workspace, ".git"), { recursive: true });
    await writeTree(workspace, {
      "src/adservice/Dockerfile": "FROM golang:1.22\n",
      "src/cartservice/Dockerfile": "FROM python:3.12\n",
      "src/frontend/package.json": JSON.stringify({ name: "frontend" }),
    });
    const discovered = await discoverRepos(workspace);
    expect(discovered.repos.map((repo) => repo.relPath).sort()).toEqual(["src/adservice", "src/cartservice", "src/frontend"]);
  });

  it("does not treat bare Compose env values as service hosts", async () => {
    expect(hostFromUrl("app")).toBeUndefined();
    expect(hostFromUrl("pepa-linha-dark")).toBeUndefined();
    expect(hostFromUrl("redis-cart:6379")).toBe("redis-cart");
    expect(hostFromUrl("postgresql://postgres:secret@db:5432/app")).toBe("db");

    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-compose-env-"));
    await writeTree(workspace, {
      "compose.yml": `services:
  db:
    image: postgres:18
    environment:
      POSTGRES_DB: app
  backend:
    build: ./backend
    depends_on:
      - db
    environment:
      DATABASE_URL: postgresql://postgres:secret@db:5432/app
`,
      "backend/pyproject.toml": "[project]\nname = \"app\"\n",
    });
    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(graph.edges.some((edge) => edge.from === "datastore:db" && edge.to === "service:backend")).toBe(false);
    expect(graph.edges.some((edge) => edge.from === "service:backend" && edge.to === "datastore:db")).toBe(true);
  });

  it("reads Kubernetes manifests in kubernetes-manifests directories", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-k8s-dir-"));
    await writeTree(workspace, {
      "frontend/package.json": JSON.stringify({ name: "frontend" }),
      "frontend/index.js": "export const ok = true;\n",
      "catalog/package.json": JSON.stringify({ name: "catalog" }),
      "catalog/index.js": "export const ok = true;\n",
      "kubernetes-manifests/frontend.yaml": `apiVersion: apps/v1
kind: Deployment
metadata:
  name: frontend
spec:
  template:
    spec:
      containers:
        - name: server
          image: frontend
          env:
            - name: CATALOG_ADDR
              value: "catalog:3550"
`,
    });
    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(graph.edges.some((edge) => edge.from === "service:frontend" && edge.to === "service:catalog")).toBe(true);
  });
});
