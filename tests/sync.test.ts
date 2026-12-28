import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";

const execFileAsync = promisify(execFile);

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

async function git(args: string[], cwd: string): Promise<string> {
  const result = await execFileAsync("git", ["-c", "commit.gpgsign=false", "-c", "tag.gpgSign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "RepoAtlas Test",
      GIT_AUTHOR_EMAIL: "atlas@example.test",
      GIT_COMMITTER_NAME: "RepoAtlas Test",
      GIT_COMMITTER_EMAIL: "atlas@example.test",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return result.stdout.trim();
}

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, contents, "utf8");
  }
}

async function createBareRepo(
  files: Record<string, string>,
  options: { branch?: string; tag?: string } = {},
): Promise<{ root: string; work: string; bare: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-src-"));
  const work = path.join(root, "work");
  const bare = path.join(root, "repo.git");
  await mkdir(work, { recursive: true });
  const branch = options.branch ?? "main";
  await git(["init", "-b", branch], work);
  await git(["config", "user.name", "RepoAtlas Test"], work);
  await git(["config", "user.email", "atlas@example.test"], work);
  await writeTree(work, files);
  await git(["add", "."], work);
  await git(["commit", "-m", "initial"], work);
  if (options.tag) {
    await git(["tag", options.tag], work);
  }
  await git(["clone", "--bare", work, bare], root);
  await git(["remote", "add", "origin", bare], work);
  return { root, work, bare };
}

async function pushCommit(work: string, files: Record<string, string>, message: string): Promise<void> {
  await writeTree(work, files);
  await git(["add", "."], work);
  await git(["commit", "-m", message], work);
  await git(["push", "origin", "HEAD"], work);
}

async function writeConfig(dir: string, body: string, filename = "repo-atlas.yaml"): Promise<string> {
  const configPath = path.join(dir, filename);
  await writeFile(configPath, body, "utf8");
  return configPath;
}

async function listRelative(root: string): Promise<string[]> {
  const out: string[] = [];
  async function visit(current: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(current, entry.name);
      const rel = path.relative(root, abs);
      out.push(rel);
      if (entry.isDirectory()) {
        await visit(abs);
      }
    }
  }
  await visit(root);
  return out.sort();
}

describe("repo-atlas sync", { timeout: 20_000 }, () => {
  it("clones local bare repos and fast-forwards when upstream gets a new commit", async () => {
    const gateway = await createBareRepo({
      "package.json": JSON.stringify({ name: "harbor-gateway", version: "1.0.0" }),
      "README.md": "gateway v1\n",
    });
    const orders = await createBareRepo({
      "package.json": JSON.stringify({ name: "harbor-orders", version: "1.0.0" }),
      "README.md": "orders v1\n",
    });
    const dir = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-sync-"));
    const workspace = path.join(dir, "workspace");
    const configPath = await writeConfig(
      dir,
      `version: 1
workspace: ${JSON.stringify(workspace)}
repos:
  - name: gateway
    url: ${JSON.stringify(gateway.bare)}
  - name: orders
    url: ${JSON.stringify(orders.bare)}
`,
    );

    const first = captureIo();
    expect(await runCli(["node", "repo-atlas", "sync", "--config", configPath], first.io)).toBe(0);
    expect(await readFile(path.join(workspace, "gateway", "README.md"), "utf8")).toContain("gateway v1");
    expect(await readFile(path.join(workspace, "orders", "README.md"), "utf8")).toContain("orders v1");

    await pushCommit(gateway.work, { "README.md": "gateway v2\n" }, "gateway v2");
    const second = captureIo();
    const secondCode = await runCli(["node", "repo-atlas", "sync", "--config", configPath], second.io);
    expect(secondCode, second.stderr || second.stdout).toBe(0);
    expect(await readFile(path.join(workspace, "gateway", "README.md"), "utf8")).toContain("gateway v2");
    expect(second.stdout).toContain("update gateway");
  });

  it("checks out a pinned branch or tag", async () => {
    const repo = await createBareRepo(
      {
        "package.json": JSON.stringify({ name: "harbor-payments", version: "1.0.0" }),
        "README.md": "payments main\n",
      },
      { tag: "v1.0.0" },
    );
    await git(["checkout", "-b", "release"], repo.work);
    await writeTree(repo.work, { "README.md": "payments release\n" });
    await git(["add", "."], repo.work);
    await git(["commit", "-m", "release"], repo.work);
    await git(["push", "origin", "release"], repo.work);

    const dir = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-ref-"));
    const workspace = path.join(dir, "workspace");
    const configPath = await writeConfig(
      dir,
      `repos:
  - name: payments
    url: ${JSON.stringify(repo.bare)}
    ref: release
  - name: payments-tag
    url: ${JSON.stringify(repo.bare)}
    ref: v1.0.0
`,
    );
    const io = captureIo();
    expect(await runCli(["node", "repo-atlas", "sync", "--config", configPath, "--workspace", workspace], io.io)).toBe(0);
    expect(await readFile(path.join(workspace, "payments", "README.md"), "utf8")).toContain("payments release");
    expect(await readFile(path.join(workspace, "payments-tag", "README.md"), "utf8")).toContain("payments main");
  });

  it("makes zero filesystem changes during --dry-run", async () => {
    const repo = await createBareRepo({
      "package.json": JSON.stringify({ name: "harbor-gateway", version: "1.0.0" }),
    });
    const dir = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-dry-"));
    const workspace = path.join(dir, "workspace");
    const configPath = await writeConfig(
      dir,
      `workspace: ${JSON.stringify(workspace)}
repos:
  - name: gateway
    url: ${JSON.stringify(repo.bare)}
`,
    );
    const before = await listRelative(dir);
    const io = captureIo();
    expect(await runCli(["node", "repo-atlas", "sync", "--config", configPath, "--dry-run", "--json"], io.io)).toBe(0);
    const after = await listRelative(dir);
    expect(after).toEqual(before);
    expect(io.stdout).toContain('"dryRun": true');
    expect(io.stdout).toContain('"action": "clone"');
    await expect(stat(workspace)).rejects.toThrow();
  });

  it("filters repositories with --only", async () => {
    const gateway = await createBareRepo({ "package.json": JSON.stringify({ name: "harbor-gateway" }) });
    const orders = await createBareRepo({ "package.json": JSON.stringify({ name: "harbor-orders" }) });
    const dir = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-only-"));
    const workspace = path.join(dir, "workspace");
    const configPath = await writeConfig(
      dir,
      `workspace: ${JSON.stringify(workspace)}
repos:
  - name: gateway
    url: ${JSON.stringify(gateway.bare)}
  - name: orders
    url: ${JSON.stringify(orders.bare)}
`,
    );
    const io = captureIo();
    expect(await runCli(["node", "repo-atlas", "sync", "--config", configPath, "--only", "orders"], io.io)).toBe(0);
    await expect(stat(path.join(workspace, "orders", "package.json"))).resolves.toBeTruthy();
    await expect(stat(path.join(workspace, "gateway"))).rejects.toThrow();
  });

  it("chains ingest and export-html from Harbor-style local repos", async () => {
    const gateway = await createBareRepo({
      "package.json": JSON.stringify({ name: "harbor-gateway", version: "1.0.0" }),
      "openapi.yaml": "openapi: 3.0.0\ninfo:\n  title: Gateway\n  version: 1.0.0\npaths:\n  /health:\n    get:\n      responses:\n        '200':\n          description: ok\n",
    });
    const orders = await createBareRepo({
      "package.json": JSON.stringify({ name: "harbor-orders", version: "1.0.0" }),
      "openapi.yaml": "openapi: 3.0.0\ninfo:\n  title: Orders\n  version: 1.0.0\npaths:\n  /v1/orders:\n    get:\n      responses:\n        '200':\n          description: ok\n",
    });
    const dir = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-chain-"));
    const workspace = path.join(dir, "workspace");
    const vault = path.join(dir, "vault");
    const html = path.join(dir, "atlas.html");
    const configPath = await writeConfig(
      dir,
      `workspace: ${JSON.stringify(workspace)}
vault: ${JSON.stringify(vault)}
html: ${JSON.stringify(html)}
repos:
  - name: gateway
    url: ${JSON.stringify(gateway.bare)}
  - name: orders
    url: ${JSON.stringify(orders.bare)}
`,
    );
    const io = captureIo();
    const code = await runCli(
      ["node", "repo-atlas", "sync", "--config", configPath, "--ingest", "--export-html", "--json"],
      io.io,
    );
    expect(code).toBe(0);
    const report = JSON.parse(io.stdout) as { ok: boolean; ingest?: { services?: number }; exportHtml?: { html: string } };
    expect(report.ok).toBe(true);
    expect(report.ingest?.services).toBeGreaterThanOrEqual(2);
    const graph = JSON.parse(await readFile(path.join(vault, "atlas-graph.json"), "utf8")) as {
      services: Array<{ name: string }>;
    };
    expect(graph.services.map((service) => service.name).sort()).toEqual(["gateway", "orders"]);
    const explorer = await readFile(html, "utf8");
    expect(explorer).toContain("Atlas Explorer");
    expect(explorer).toContain("orders");
  });

  it("refuses path traversal, dirty trees, and non-git directory collisions", async () => {
    const repo = await createBareRepo({
      "package.json": JSON.stringify({ name: "harbor-gateway", version: "1.0.0" }),
      "README.md": "original\n",
    });
    const dir = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-safe-"));
    const workspace = path.join(dir, "workspace");

    const traversal = await writeConfig(
      dir,
      `workspace: ${JSON.stringify(workspace)}
repos:
  - name: ../evil
    url: ${JSON.stringify(repo.bare)}
`,
      "traversal.yaml",
    );
    const traversalIo = captureIo();
    expect(await runCli(["node", "repo-atlas", "sync", "--config", traversal], traversalIo.io)).toBe(1);
    expect(traversalIo.stderr).toMatch(/path traversal/);

    const configPath = await writeConfig(
      dir,
      `workspace: ${JSON.stringify(workspace)}
repos:
  - name: gateway
    url: ${JSON.stringify(repo.bare)}
`,
    );
    expect(await runCli(["node", "repo-atlas", "sync", "--config", configPath], captureIo().io)).toBe(0);
    await writeFile(path.join(workspace, "gateway", "README.md"), "local edit\n", "utf8");
    const dirty = captureIo();
    expect(await runCli(["node", "repo-atlas", "sync", "--config", configPath], dirty.io)).toBe(1);
    expect(dirty.stderr).toMatch(/dirty working tree/);
    expect(await readFile(path.join(workspace, "gateway", "README.md"), "utf8")).toBe("local edit\n");

    const collideDir = path.join(dir, "collide");
    const collideWorkspace = path.join(collideDir, "workspace");
    await mkdir(path.join(collideWorkspace, "gateway"), { recursive: true });
    await writeFile(path.join(collideWorkspace, "gateway", "keep.txt"), "do not delete\n", "utf8");
    const collideConfig = await writeConfig(
      collideDir,
      `workspace: ${JSON.stringify(collideWorkspace)}
repos:
  - name: gateway
    url: ${JSON.stringify(repo.bare)}
`,
    );
    const collide = captureIo();
    expect(await runCli(["node", "repo-atlas", "sync", "--config", collideConfig], collide.io)).toBe(1);
    expect(collide.stderr).toMatch(/non-git directory/);
    expect(await readFile(path.join(collideWorkspace, "gateway", "keep.txt"), "utf8")).toBe("do not delete\n");
  });

  it("checks out a pinned non-tip commit SHA from a shallow file:// clone", async () => {
    const repo = await createBareRepo({
      "package.json": JSON.stringify({ name: "harbor-orders", version: "1.0.0" }),
      "README.md": "orders v1\n",
    });
    const pinned = await git(["rev-parse", "HEAD"], repo.work);
    await pushCommit(repo.work, { "README.md": "orders v2\n" }, "orders v2");

    const dir = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-sha-"));
    const workspace = path.join(dir, "workspace");
    const configPath = await writeConfig(
      dir,
      `workspace: ${JSON.stringify(workspace)}
repos:
  - name: orders
    url: ${JSON.stringify(`file://${repo.bare}`)}
    ref: ${pinned}
    depth: 1
`,
    );
    const io = captureIo();
    const code = await runCli(["node", "repo-atlas", "sync", "--config", configPath], io.io);
    expect(code, io.stderr || io.stdout).toBe(0);
    expect(await readFile(path.join(workspace, "orders", "README.md"), "utf8")).toContain("orders v1");
    expect(await git(["rev-parse", "HEAD"], path.join(workspace, "orders"))).toBe(pinned);
  });

  it("removes a partial clone when a requested SHA cannot be checked out", async () => {
    const repo = await createBareRepo({
      "package.json": JSON.stringify({ name: "harbor-orders", version: "1.0.0" }),
    });
    const dir = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-bad-sha-"));
    const workspace = path.join(dir, "workspace");
    const missing = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const configPath = await writeConfig(
      dir,
      `workspace: ${JSON.stringify(workspace)}
repos:
  - name: orders
    url: ${JSON.stringify(`file://${repo.bare}`)}
    ref: ${missing}
`,
    );
    const io = captureIo();
    expect(await runCli(["node", "repo-atlas", "sync", "--config", configPath], io.io)).toBe(1);
    await expect(stat(path.join(workspace, "orders"))).rejects.toThrow();
  });

  it("refuses a symlinked repo folder that escapes the workspace", async () => {
    const repo = await createBareRepo({
      "package.json": JSON.stringify({ name: "harbor-gateway", version: "1.0.0" }),
      "README.md": "outside checkout\n",
    });
    const dir = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-symlink-"));
    const outside = path.join(dir, "outside-gateway");
    const workspace = path.join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    await git(["clone", repo.bare, outside], dir);
    await symlink(outside, path.join(workspace, "gateway"));
    const before = await readFile(path.join(outside, "README.md"), "utf8");
    const configPath = await writeConfig(
      dir,
      `workspace: ${JSON.stringify(workspace)}
repos:
  - name: gateway
    url: ${JSON.stringify(repo.bare)}
`,
    );
    const io = captureIo();
    expect(await runCli(["node", "repo-atlas", "sync", "--config", configPath], io.io)).toBe(1);
    expect(io.stderr).toMatch(/symlink/i);
    expect((await lstat(path.join(workspace, "gateway"))).isSymbolicLink()).toBe(true);
    expect(await readFile(path.join(outside, "README.md"), "utf8")).toBe(before);
  });

  it("does not refresh .git/index during --dry-run", async () => {
    const repo = await createBareRepo({
      "package.json": JSON.stringify({ name: "harbor-gateway", version: "1.0.0" }),
    });
    const dir = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-dry-index-"));
    const workspace = path.join(dir, "workspace");
    const configPath = await writeConfig(
      dir,
      `workspace: ${JSON.stringify(workspace)}
repos:
  - name: gateway
    url: ${JSON.stringify(repo.bare)}
`,
    );
    expect(await runCli(["node", "repo-atlas", "sync", "--config", configPath], captureIo().io)).toBe(0);
    const indexPath = path.join(workspace, "gateway", ".git", "index");
    const old = new Date("2020-01-02T03:04:05.000Z");
    await utimes(indexPath, old, old);
    const before = await stat(indexPath);
    const io = captureIo();
    expect(await runCli(["node", "repo-atlas", "sync", "--config", configPath, "--dry-run"], io.io)).toBe(0);
    const after = await stat(indexPath);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it("redacts credentials in dry-run JSON and text output", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-redact-"));
    const configPath = await writeConfig(
      dir,
      `workspace: ${JSON.stringify(path.join(dir, "workspace"))}
repos:
  - name: gateway
    url: https://alice:s3cret-token@git.example/harbor-market/gateway.git?token=query-secret&access_token=query-access
`,
    );
    const jsonIo = captureIo();
    expect(await runCli(["node", "repo-atlas", "sync", "--config", configPath, "--dry-run", "--json"], jsonIo.io)).toBe(0);
    expect(jsonIo.stdout).not.toContain("s3cret-token");
    expect(jsonIo.stdout).not.toContain("query-secret");
    expect(jsonIo.stdout).not.toContain("query-access");
    expect(jsonIo.stdout).toContain("https://***@git.example/harbor-market/gateway.git?token=***&access_token=***");

    const textIo = captureIo();
    expect(await runCli(["node", "repo-atlas", "sync", "--config", configPath, "--dry-run"], textIo.io)).toBe(0);
    expect(textIo.stdout + textIo.stderr).not.toContain("s3cret-token");
    expect(textIo.stdout + textIo.stderr).not.toContain("query-secret");
  });
});
