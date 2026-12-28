import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { link, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { normalizeRepoPath, pathOwnedByRepo } from "../src/graph/paths.js";
import { analyzePrImpact } from "../src/pr-impact/analyze.js";
import { parseUnifiedDiffPaths } from "../src/pr-impact/parse.js";
import { buildGraph } from "../src/graph/build.js";
import { ingestWorkspace } from "../src/ingest/pipeline.js";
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

  it("reads a unified diff from stdin when --diff is -", async () => {
    const { vaultDir } = await ingestFixture();
    const graphPath = path.join(vaultDir, "atlas-graph.json");
    const diffText = await readFile(path.join(repoRoot, "tests", "fixtures", "pr-impact.diff"), "utf8");
    const result = await runBuiltCli(["pr-impact", graphPath, "--diff", "-", "--json"], diffText);
    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain("Missing value for --diff");
    const json = JSON.parse(result.stdout) as { contractFiles: string[]; unmatchedFiles: string[]; touchedServices: string[] };
    expect(json.contractFiles).toContain("orders/openapi.yaml");
    expect(json.unmatchedFiles).toContain("README.md");
    expect(json.touchedServices).toContain("orders");

    const missing = captureIo();
    expect(await runCli(["node", "repo-atlas", "pr-impact", graphPath, "--diff", "--json"], missing.io)).toBe(1);
    expect(missing.stderr).toContain("Missing value for --diff");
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

  it("attributes a service file only to the owning service", async () => {
    const { graph } = await ingestFixture();

    const payments = analyzePrImpact(graph, ["payments/src/server.ts"]);
    expect(payments.touchedServices).toEqual(["payments"]);
    expect(payments.files[0]?.services).toEqual(["payments"]);
    expect(payments.downstreamServices).toEqual(expect.arrayContaining(["notifications"]));
    expect(payments.contracts.some((line) => line.includes("payments publishes payment.completed"))).toBe(true);
    expect(payments.contracts.some((line) => line.includes("payments exposes POST /v1/charges"))).toBe(true);
    expect(payments.contracts.some((line) => line.includes("payments consumes payment.completed"))).toBe(false);

    const gateway = analyzePrImpact(graph, ["gateway/src/server.ts"]);
    expect(gateway.touchedServices).toEqual(["gateway"]);
    expect(gateway.downstreamServices).not.toContain("gateway");

    const both = analyzePrImpact(graph, ["payments/src/server.ts", "gateway/src/server.ts"]);
    expect(both.touchedServices).toEqual(["gateway", "payments"]);
    expect(both.downstreamServices).toEqual(expect.arrayContaining(["orders", "notifications"]));
    expect(both.touchedServices).not.toContain("orders");
    expect(both.touchedServices).not.toContain("notifications");
  });

  it("recognizes proto, GraphQL, and Terraform files on Cedar Relay", async () => {
    const graph = buildGraph(await ingestWorkspace(path.join(repoRoot, "examples", "cedar-relay")));

    const proto = analyzePrImpact(graph, ["catalog/proto/catalog.proto"]);
    expect(proto.touchedServices).toEqual(["catalog"]);
    expect(proto.contractFiles).toEqual(["catalog/proto/catalog.proto"]);
    expect(proto.downstreamServices).toEqual(expect.arrayContaining(["storefront"]));
    expect(proto.contracts.some((line) => line.includes("catalog exposes GetItem CatalogService/GetItem"))).toBe(true);

    const graphql = analyzePrImpact(graph, ["catalog/schema/catalog.graphql"]);
    expect(graphql.touchedServices).toEqual(["catalog"]);
    expect(graphql.contractFiles).toEqual(["catalog/schema/catalog.graphql"]);

    const gql = analyzePrImpact(graph, ["catalog/schema/extra.gql"]);
    expect(gql.contractFiles).toEqual(["catalog/schema/extra.gql"]);

    const terraform = analyzePrImpact(graph, ["infra/main.tf"]);
    expect(terraform.infraFiles).toEqual(["infra/main.tf"]);
    expect(terraform.touchedServices).toEqual(["catalog"]);
    expect(terraform.evidenceFiles).toEqual(["infra/main.tf"]);
  });

  it("maps shared infra files only to services that file defines", async () => {
    const { graph } = await ingestFixture();
    const compose = analyzePrImpact(graph, ["docker-compose.yml"]);
    expect(compose.touchedServices).toEqual(["gateway", "notifications", "orders", "payments"]);

    const paymentsK8s = analyzePrImpact(graph, ["k8s/payments.yaml"]);
    expect(paymentsK8s.touchedServices).toEqual(["payments"]);
    expect(paymentsK8s.downstreamServices).toEqual(expect.arrayContaining(["notifications"]));
  });

  it("normalizes parent segments and does not suffix-match bare filenames", async () => {
    expect(normalizeRepoPath("payments/../orders/openapi.yaml")).toBe("orders/openapi.yaml");
    expect(normalizeRepoPath("apps/api/../web/package.json")).toBe("apps/web/package.json");
    expect(pathOwnedByRepo("apps/web/package.json", "apps/web")).toBe(true);
    expect(pathOwnedByRepo("apps/web/package.json", "apps/api")).toBe(false);
    expect(pathOwnedByRepo("orders/openapi.yaml", ".")).toBe(true);

    const { graph } = await ingestFixture();
    const traversed = analyzePrImpact(graph, ["payments/../orders/openapi.yaml"]);
    expect(traversed.changedFiles).toEqual(["orders/openapi.yaml"]);
    expect(traversed.touchedServices).toEqual(["orders"]);

    const bareOpenapi = analyzePrImpact(graph, ["openapi.yaml"]);
    expect(bareOpenapi.touchedServices).toEqual([]);
    expect(bareOpenapi.unmatchedFiles).toEqual(["openapi.yaml"]);

    const bareServer = analyzePrImpact(graph, ["server.ts"]);
    expect(bareServer.touchedServices).toEqual([]);
    expect(bareServer.unmatchedFiles).toEqual(["server.ts"]);
  });

  it("unquotes quoted paths in unified diffs", () => {
    const parsed = parseUnifiedDiffPaths(
      ['diff --git a/payments/my spec.yaml b/payments/my spec.yaml', '--- "a/payments/my spec.yaml"', '+++ "b/payments/my spec.yaml"', "@@ -1 +1 @@"].join(
        "\n",
      ),
    );
    expect(parsed).toEqual(["payments/my spec.yaml"]);
  });

  it("refuses to overwrite the --diff file, including hard links and symlinks", async () => {
    const { vaultDir } = await ingestFixture();
    const graphPath = path.join(vaultDir, "atlas-graph.json");
    const diffPath = path.join(repoRoot, "tests", "fixtures", "pr-impact.diff");
    const originalDiff = await readFile(diffPath, "utf8");

    const overwriteDiff = captureIo();
    expect(
      await runCli(
        ["node", "repo-atlas", "pr-impact", graphPath, "--diff", diffPath, "--out", diffPath],
        overwriteDiff.io,
      ),
    ).toBe(1);
    expect(overwriteDiff.stderr).toContain("Refusing to overwrite the --diff file");
    expect(await readFile(diffPath, "utf8")).toBe(originalDiff);

    const hardGraph = path.join(vaultDir, "graph-hard.json");
    await link(graphPath, hardGraph);
    const hard = captureIo();
    expect(
      await runCli(
        ["node", "repo-atlas", "pr-impact", graphPath, "--files", "notifications/src/worker.ts", "--out", hardGraph],
        hard.io,
      ),
    ).toBe(1);
    expect(hard.stderr).toContain("Refusing to overwrite the input graph file");
    expect(await readFile(graphPath, "utf8")).toContain("service:orders");

    const symlinkOut = path.join(vaultDir, "graph-link.json");
    await symlink(graphPath, symlinkOut);
    const linked = captureIo();
    expect(
      await runCli(
        ["node", "repo-atlas", "pr-impact", graphPath, "--files", "notifications/src/worker.ts", "--out", symlinkOut],
        linked.io,
      ),
    ).toBe(1);
    expect(linked.stderr).toContain("Refusing to overwrite the input graph file");
    expect(await readFile(graphPath, "utf8")).toContain("service:orders");
  });

  it("rejects missing --out values, unknown flags, and prints help", async () => {
    const { vaultDir } = await ingestFixture();
    const graphPath = path.join(vaultDir, "atlas-graph.json");

    for (const argv of [
      ["node", "repo-atlas", "pr-impact", graphPath, "--files", "orders/app/main.py", "--out"],
      ["node", "repo-atlas", "pr-impact", graphPath, "--files", "orders/app/main.py", "--out="],
      ["node", "repo-atlas", "pr-impact", graphPath, "--files", "orders/app/main.py", "--out", "--json"],
    ]) {
      const io = captureIo();
      expect(await runCli(argv, io.io)).toBe(1);
      expect(io.stderr).toMatch(/Missing value for --out/);
      expect(io.stdout).toBe("");
    }

    const unknown = captureIo();
    expect(
      await runCli(
        ["node", "repo-atlas", "pr-impact", graphPath, "--files", "orders/app/main.py", "--nope"],
        unknown.io,
      ),
    ).toBe(1);
    expect(unknown.stderr).toContain("Unknown flag: --nope");

    for (const flag of ["--help", "-h"]) {
      const help = captureIo();
      expect(await runCli(["node", "repo-atlas", "pr-impact", flag], help.io)).toBe(0);
      expect(help.stdout).toContain("repo-atlas pr-impact");
      expect(help.stderr).toBe("");
    }

    for (const flag of ["--help", "-h"]) {
      const help = captureIo();
      expect(await runCli(["node", "repo-atlas", "mcp", flag], help.io)).toBe(0);
      expect(help.stdout).toContain("repo-atlas mcp");
      expect(help.stderr).toBe("");
    }
  });
});

async function runBuiltCli(
  args: string[],
  stdinText: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const cliPath = path.join(repoRoot, "dist", "cli.js");
  if (!existsSync(cliPath)) {
    execFileSync("npm", ["run", "build"], { cwd: repoRoot, stdio: "pipe" });
  }
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.end(stdinText);
  });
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
