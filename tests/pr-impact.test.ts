import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { analyzePrImpact } from "../src/pr-impact/analyze.js";
import { parseUnifiedDiffPaths } from "../src/pr-impact/parse.js";
import { ingestFixture, repoRoot } from "./helpers.js";

describe("pr-impact", () => {
  it("maps --files to owning services and reports blast radius", async () => {
    const { vaultDir } = await ingestFixture();
    const graphPath = path.join(vaultDir, "atlas-graph.json");
    const io = captureIo();
    const code = await runCli(
      ["node", "repo-atlas", "pr-impact", graphPath, "--files", "orders/app/main.py,gateway/src/server.ts"],
      io.io,
    );
    expect(code).toBe(0);
    expect(io.stdout).toContain("## RepoAtlas PR impact");
    expect(io.stdout).toContain("orders");
    expect(io.stdout).toContain("gateway");
    expect(io.stdout).toContain("notifications");
    expect(io.stdout).toMatch(/\*\*Risk:\*\* (medium|high)/);
  });

  it("parses a unified diff fixture and detects contract files", async () => {
    const diffPath = path.join(repoRoot, "tests", "fixtures", "pr-impact.diff");
    const parsed = parseUnifiedDiffPaths(await readFile(diffPath, "utf8"));
    expect(parsed).toEqual(expect.arrayContaining(["orders/openapi.yaml", "orders/app/main.py", "README.md"]));

    const { graph, vaultDir } = await ingestFixture();
    const report = analyzePrImpact(graph, parsed);
    expect(report.touchedServices).toContain("orders");
    expect(report.contractFiles).toContain("orders/openapi.yaml");
    expect(report.unmatchedFiles).toContain("README.md");
    expect(report.downstreamServices.length + report.transitiveDownstreamServices.length).toBeGreaterThan(0);

    const io = captureIo();
    const code = await runCli(
      ["node", "repo-atlas", "pr-impact", path.join(vaultDir, "atlas-graph.json"), "--diff", diffPath, "--json"],
      io.io,
    );
    expect(code).toBe(0);
    const json = JSON.parse(io.stdout) as { contractFiles: string[]; unmatchedFiles: string[]; risk: string };
    expect(json.contractFiles).toContain("orders/openapi.yaml");
    expect(json.unmatchedFiles).toContain("README.md");
    expect(["medium", "high"]).toContain(json.risk);
    expect(io.stderr).toContain("unmatched files");
  });

  it("aggregates multi-service blast radius and supports repeated --files", async () => {
    const { vaultDir } = await ingestFixture();
    const io = captureIo();
    const code = await runCli(
      [
        "node",
        "repo-atlas",
        "pr-impact",
        path.join(vaultDir, "atlas-graph.json"),
        "--files",
        "orders/app/clients.py",
        "--files",
        "payments/src/server.ts",
        "--markdown",
      ],
      io.io,
    );
    expect(code).toBe(0);
    expect(io.stdout).toContain("orders");
    expect(io.stdout).toContain("payments");
    expect(io.stdout).toContain("gateway");
  });

  it("reads changed files from --git-range without invoking a shell", async () => {
    const { vaultDir } = await ingestFixture();
    const repo = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-git-"));
    execFileSync("git", ["init"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "atlas@example.test"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "RepoAtlas"], { cwd: repo });
    await writeFile(path.join(repo, "orders-placeholder.txt"), "one\n", "utf8");
    execFileSync("git", ["add", "orders-placeholder.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "base"], { cwd: repo });
    await writeFile(path.join(repo, "changed.txt"), "two\n", "utf8");
    execFileSync("git", ["add", "changed.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "head"], { cwd: repo });

    const io = captureIo();
    const code = await runCli(
      [
        "node",
        "repo-atlas",
        "pr-impact",
        path.join(vaultDir, "atlas-graph.json"),
        "--git-range",
        "HEAD~1..HEAD",
        "--repo-root",
        repo,
        "--json",
      ],
      io.io,
    );
    expect(code).toBe(0);
    const json = JSON.parse(io.stdout) as { changedFiles: string[]; unmatchedFiles: string[] };
    expect(json.changedFiles).toContain("changed.txt");
    expect(json.unmatchedFiles).toContain("changed.txt");
  });

  it("writes --out and refuses to overwrite the input graph", async () => {
    const { vaultDir } = await ingestFixture();
    const graphPath = path.join(vaultDir, "atlas-graph.json");
    const outPath = path.join(vaultDir, "pr-impact.md");
    const io = captureIo();
    const code = await runCli(
      ["node", "repo-atlas", "pr-impact", graphPath, "--files", "notifications/src/worker.ts", "--out", outPath],
      io.io,
    );
    expect(code).toBe(0);
    const written = await readFile(outPath, "utf8");
    expect(written).toContain("notifications");

    const refuse = captureIo();
    const refused = await runCli(
      ["node", "repo-atlas", "pr-impact", graphPath, "--files", "notifications/src/worker.ts", "--out", graphPath],
      refuse.io,
    );
    expect(refused).toBe(1);
    expect(refuse.stderr).toContain("Refusing to overwrite the input graph file");
    const graphText = await readFile(graphPath, "utf8");
    expect(graphText).toContain("service:orders");
  });

  it("rejects bad inputs", async () => {
    const { vaultDir } = await ingestFixture();
    const graphPath = path.join(vaultDir, "atlas-graph.json");

    const missing = captureIo();
    expect(await runCli(["node", "repo-atlas", "pr-impact", graphPath], missing.io)).toBe(1);
    expect(missing.stderr).toContain("Usage: repo-atlas pr-impact");

    const badGraph = captureIo();
    expect(
      await runCli(["node", "repo-atlas", "pr-impact", path.join(vaultDir, "missing.json"), "--files", "a.ts"], badGraph.io),
    ).toBe(1);
    expect(badGraph.stderr).toMatch(/Could not read pr-impact graph/);

    const badRange = captureIo();
    expect(
      await runCli(
        ["node", "repo-atlas", "pr-impact", graphPath, "--git-range", "HEAD; rm -rf /", "--repo-root", vaultDir],
        badRange.io,
      ),
    ).toBe(1);
    expect(badRange.stderr).toContain("Invalid --git-range value");
  });
});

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
