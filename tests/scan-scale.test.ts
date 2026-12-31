import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { discoverRepos } from "../src/ingest/discover.js";
import { ingestWorkspace } from "../src/ingest/pipeline.js";
import { clearWalkCache, walkFiles } from "../src/util/fs.js";

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, contents, "utf8");
  }
}

describe("scan scale and discovery", () => {
  it("skips gitignored paths, data directories, parquet, and jsonl files", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-scan-skip-"));
    await writeTree(workspace, {
      "app/.gitignore": "ignored-cache/\n*.tmp\n",
      "app/package.json": JSON.stringify({ name: "app" }),
      "app/index.js": "export const ok = true;\n",
      "app/ignored-cache/secret.js": "fetch('http://orders:8081')\n",
      "app/data/events.json": "{}\n",
      "app/datasets/train.csv": "id\n",
      "app/raw/blob.bin": "raw\n",
      "app/outputs/result.txt": "done\n",
      "app/table.parquet": "parquet\n",
      "app/rows.jsonl": "{}\n",
      "app/.ipynb_checkpoints/notes.py": "print(1)\n",
      "app/scratch.tmp": "tmp\n",
    });

    clearWalkCache();
    const files = await walkFiles(path.join(workspace, "app"));
    const rels = files.map((file) => path.relative(path.join(workspace, "app"), file).split(path.sep).join("/"));
    expect(rels).toEqual(expect.arrayContaining(["index.js", "package.json"]));
    expect(rels.some((file) => file.includes("ignored-cache") || file.startsWith("data/") || file.endsWith(".parquet") || file.endsWith(".jsonl"))).toBe(
      false,
    );
  });

  it("caches directory walks", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-scan-cache-"));
    await writeTree(workspace, {
      "svc/package.json": JSON.stringify({ name: "svc" }),
      "svc/index.js": "export const ok = true;\n",
    });
    clearWalkCache();
    const first = await walkFiles(path.join(workspace, "svc"));
    const cached = await walkFiles(path.join(workspace, "svc"));
    expect(cached).toEqual(first);
    await writeFile(path.join(workspace, "svc", "later.js"), "export const later = true;\n", "utf8");
    const stale = await walkFiles(path.join(workspace, "svc"));
    expect(stale).toEqual(first);
    clearWalkCache();
    const refreshed = await walkFiles(path.join(workspace, "svc"));
    expect(refreshed.some((file) => file.endsWith("later.js"))).toBe(true);
  });

  it("treats a git repo root with no manifest as one service", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-git-root-"));
    await mkdir(path.join(workspace, ".git"), { recursive: true });
    await writeTree(workspace, {
      "lib/util.py": "VALUE = 1\n",
      "pkg/pyproject.toml": "[project]\nname = \"nested\"\n",
    });
    const discovered = await discoverRepos(workspace);
    expect(discovered.repos).toHaveLength(1);
    expect(discovered.repos[0]?.relPath).toBe(".");
    expect(discovered.repos[0]?.language).toBe("python");
  });

  it("recognizes requirements variants and Dockerfile suffixes", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-manifests-"));
    await writeTree(workspace, {
      "worker/requirements-dev.txt": "pytest\n",
      "worker/app.py": "print('ok')\n",
      "api/Dockerfile.prod": "FROM python:3.12\n",
      "api/main.py": "print('api')\n",
    });
    const discovered = await discoverRepos(workspace);
    expect(discovered.repos.map((repo) => repo.id).sort()).toEqual(["api", "worker"]);
    expect(discovered.repos.find((repo) => repo.id === "worker")?.language).toBe("python");
  });

  it("skips oversized files using atlas.config.json maxFileBytes", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-max-bytes-"));
    await writeTree(workspace, {
      "atlas.config.json": JSON.stringify({ firm: "Scan Fixture", maxFileBytes: 32 }),
      "svc/package.json": JSON.stringify({ name: "svc" }),
      "svc/index.js": "export const ok = true;\n",
    });
    await writeFile(path.join(workspace, "svc", "huge.js"), "x".repeat(64), "utf8");
    const inventory = await ingestWorkspace(workspace);
    expect(inventory.warnings.some((item) => item.code === "file-too-large" && item.file?.includes("huge.js"))).toBe(true);
  });

  it("finishes quickly when a data directory holds many ignored files", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-scan-fast-"));
    await writeTree(workspace, {
      ".gitignore": "data/\n",
      "svc/package.json": JSON.stringify({ name: "svc" }),
      "svc/index.js": "export const ok = true;\n",
    });
    const dataDir = path.join(workspace, "svc", "data");
    await mkdir(dataDir, { recursive: true });
    await Promise.all(
      Array.from({ length: 400 }, (_, index) => writeFile(path.join(dataDir, `part-${index}.jsonl`), "{}\n", "utf8")),
    );
    const started = Date.now();
    const inventory = await ingestWorkspace(workspace);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(inventory.repos.map((repo) => repo.id)).toEqual(["svc"]);
  });
});
