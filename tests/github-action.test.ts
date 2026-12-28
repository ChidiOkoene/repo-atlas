import { execFileSync } from "node:child_process";
import { link, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { diffGraphs } from "../src/drift/diff.js";
import { formatGithubPrComment, riskMeetsThreshold } from "../src/github-action/comment.js";
import { changedFilesFromGitRefs, isSafeGitRef } from "../src/github-action/git.js";
import { GitHubCommentClient, isStickyCommentBody } from "../src/github-action/github.js";
import { runGithubAction } from "../src/github-action/run.js";
import { GITHUB_COMMENT_MAX_CHARS, STICKY_MARKER, type FetchLike } from "../src/github-action/types.js";
import type { PrImpactReport, RiskLevel } from "../src/pr-impact/analyze.js";
import { ingestFixture, repoRoot } from "./helpers.js";

const TOKEN = "ghp_testTokenValueDoNotLeak123456";

describe("github action comment formatting", () => {
  it("formats low, medium, and high risk comments with the sticky marker", () => {
    for (const risk of ["low", "medium", "high"] as const) {
      const markdown = formatGithubPrComment({ report: sampleReport({ risk }) });
      expect(markdown.startsWith(STICKY_MARKER)).toBe(true);
      expect(markdown).toContain(`**Risk:** \`${risk.toUpperCase()}\``);
      expect(markdown).toContain("### Touched services");
      expect(markdown).toContain("`orders`");
      expect(markdown).toContain("### Downstream services");
      expect(markdown).toContain("### Shared datastores and queues");
      expect(markdown).toContain("### Changed contract and infra files");
      expect(markdown.length).toBeLessThanOrEqual(GITHUB_COMMENT_MAX_CHARS);
    }
  });

  it("includes an architecture drift summary when a previous graph is compared", async () => {
    const { graph } = await ingestFixture();
    const previous = structuredClone(graph);
    previous.services = previous.services.filter((service) => service.name !== "notifications");
    const drift = diffGraphs(previous, graph);
    const markdown = formatGithubPrComment({ report: sampleReport({ risk: "medium" }), drift });
    expect(markdown).toContain("### Architecture drift");
    expect(markdown).toContain("Architecture drift detected");
    expect(markdown).toContain("notifications");
  });

  it("truncates giant pull requests below GitHub's 65,536 character comment limit", () => {
    const files = Array.from({ length: 800 }, (_, index) => `services/orders/generated/file-${index}-${"x".repeat(80)}.ts`);
    const contracts = Array.from({ length: 400 }, (_, index) => `orders exposes GET /v1/generated/${index}/${"y".repeat(60)}`);
    const markdown = formatGithubPrComment({
      report: sampleReport({
        risk: "high",
        changedFiles: files,
        contractFiles: files.slice(0, 400),
        infraFiles: files.slice(400, 500),
        contracts,
        reasons: files.map((file) => `changed ${file}`),
        unmatchedFiles: files,
        touchedServices: Array.from({ length: 200 }, (_, index) => `service-${index}`),
        downstreamServices: Array.from({ length: 200 }, (_, index) => `downstream-${index}`),
        transitiveDownstreamServices: Array.from({ length: 200 }, (_, index) => `transitive-${index}`),
      }),
    });
    expect(markdown.startsWith(STICKY_MARKER)).toBe(true);
    expect(markdown.length).toBeLessThanOrEqual(GITHUB_COMMENT_MAX_CHARS);
    expect(markdown).toMatch(/and \d+ more|truncated/i);
  });
});

describe("github action sticky comments", () => {
  it("creates a sticky comment when none exists", async () => {
    const api = mockGithubApi();
    const result = await runAction({ fetchImpl: api.fetchImpl, commentMode: "sticky" });
    expect(result.code).toBe(0);
    expect(api.calls.some((call) => call.method === "POST")).toBe(true);
    expect(api.calls.some((call) => call.method === "PATCH")).toBe(false);
    expect(result.outputs["comment-id"]).toBe("101");
    expect(api.comments[0]?.body).toContain(STICKY_MARKER);
  });

  it("updates an existing sticky comment, including paginated comment lists", async () => {
    const api = mockGithubApi();
    for (let index = 0; index < 100; index += 1) {
      api.comments.push({ id: index + 1, body: `other comment ${index}` });
    }
    api.comments.push({ id: 250, body: `${STICKY_MARKER}\nold report` });
    const result = await runAction({ fetchImpl: api.fetchImpl, commentMode: "sticky" });
    expect(result.code).toBe(0);
    expect(api.calls.filter((call) => call.method === "GET").length).toBeGreaterThanOrEqual(2);
    expect(api.calls.some((call) => call.url.includes("per_page=100"))).toBe(true);
    expect(api.calls.some((call) => call.method === "PATCH" && call.url.includes("/comments/250"))).toBe(true);
    expect(api.calls.some((call) => call.method === "POST")).toBe(false);
    expect(result.outputs["comment-id"]).toBe("250");
    expect(api.comments.find((comment) => comment.id === 250)?.body).toContain("RepoAtlas blast radius");
  });

  it("does not overwrite a human comment that only quotes the sticky marker", async () => {
    const api = mockGithubApi();
    api.comments.push({
      id: 44,
      body: `Please keep the marker ${STICKY_MARKER} in this review note.`,
    });
    expect(isStickyCommentBody(api.comments[0]?.body ?? "")).toBe(false);
    expect(isStickyCommentBody(`\n  ${STICKY_MARKER}\nreport`)).toBe(true);

    const result = await runAction({ fetchImpl: api.fetchImpl, commentMode: "sticky" });
    expect(result.code).toBe(0);
    expect(api.calls.some((call) => call.method === "PATCH")).toBe(false);
    expect(api.calls.some((call) => call.method === "POST")).toBe(true);
    expect(api.comments.find((comment) => comment.id === 44)?.body).toContain("review note");
    expect(result.outputs["comment-id"]).toBe("101");
  });

  it("skips GitHub comment APIs when comment-mode is none", async () => {
    const api = mockGithubApi();
    const result = await runAction({ fetchImpl: api.fetchImpl, commentMode: "none" });
    expect(result.code).toBe(0);
    expect(api.calls).toEqual([]);
    expect(result.outputs["comment-id"]).toBe("");
    expect(result.stderr).toContain("comment-mode=none");
    expect(result.outputs.risk).toMatch(/low|medium|high/);
  });

  it("handles non-PR events with an actionable message", async () => {
    const api = mockGithubApi();
    const result = await runAction({
      fetchImpl: api.fetchImpl,
      commentMode: "sticky",
      eventName: "push",
      skipPullRequest: true,
    });
    expect(result.code).toBe(0);
    expect(api.calls).toEqual([]);
    expect(result.stderr).toContain("No pull request context found");
    expect(result.stderr).toContain("comment-mode to none");
  });
});

describe("github action fail-on-risk and API errors", () => {
  it("returns exit code 2 when risk meets fail-on-risk", async () => {
    const high = await runAction({
      commentMode: "none",
      failOnRisk: "high",
      files: ["orders/openapi.yaml"],
    });
    expect(high.outputs.risk).toBe("high");
    expect(high.code).toBe(2);

    const mediumGate = await runAction({
      commentMode: "none",
      failOnRisk: "medium",
      files: ["orders/openapi.yaml"],
    });
    expect(mediumGate.code).toBe(2);

    const low = await runAction({
      commentMode: "none",
      failOnRisk: "high",
      files: ["notifications/src/worker.ts"],
    });
    expect(["low", "medium"]).toContain(low.outputs.risk);
    if (low.outputs.risk === "low") {
      expect(low.code).toBe(0);
    }

    expect(riskMeetsThreshold("high", "high")).toBe(true);
    expect(riskMeetsThreshold("medium", "high")).toBe(false);
    expect(riskMeetsThreshold("medium", "medium")).toBe(true);
    expect(riskMeetsThreshold("low", "medium")).toBe(false);
    expect(riskMeetsThreshold("high", "")).toBe(false);
  });

  it("never leaks GITHUB_TOKEN in API error text", async () => {
    const fetchImpl: FetchLike = async () =>
      new Response(JSON.stringify({ message: `bad credentials ${TOKEN}` }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    const client = new GitHubCommentClient({ token: TOKEN, fetchImpl });
    await expect(client.listIssueComments("acme", "atlas", 7)).rejects.toThrow(/HTTP 500/);
    try {
      await client.listIssueComments("acme", "atlas", 7);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).not.toContain(TOKEN);
      expect(message).toContain("***");
    }

    const result = await runAction({ fetchImpl, commentMode: "sticky" });
    expect(result.code).toBe(1);
    expect(result.stderr).not.toContain(TOKEN);
    expect(result.stdout).not.toContain(TOKEN);
  });

  it("continues with outputs when comment permissions are missing", async () => {
    const fetchImpl: FetchLike = async () =>
      new Response(JSON.stringify({ message: "Resource not accessible by integration" }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      });
    const result = await runAction({ fetchImpl, commentMode: "sticky" });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("HTTP 403");
    expect(result.stderr).toContain("pull-requests: write");
    expect(result.outputs.risk).toMatch(/low|medium|high/);
    expect(result.stderr).not.toContain(TOKEN);
  });
});

describe("github action schema, git refs, and CLI", () => {
  it("declares the required composite action inputs and outputs", async () => {
    const raw = await readFile(path.join(repoRoot, "action.yml"), "utf8");
    const parsed = parseYaml(raw) as {
      inputs: Record<string, { default?: string; required?: boolean }>;
      outputs: Record<string, { value?: string }>;
      runs: { using: string; steps: Array<{ id?: string; run?: string; env?: Record<string, string> }> };
    };
    expect(parsed.runs.using).toBe("composite");
    for (const name of [
      "graph",
      "workspace",
      "base-ref",
      "head-ref",
      "previous-graph",
      "fail-on-risk",
      "comment-mode",
      "github-token",
    ]) {
      expect(parsed.inputs[name]).toBeDefined();
    }
    expect(parsed.inputs["comment-mode"]?.default).toBe("sticky");
    expect(parsed.inputs["base-ref"]?.default).toContain("github.event.pull_request.base.sha");
    expect(parsed.inputs["head-ref"]?.default).toContain("github.event.pull_request.head.sha");
    expect(parsed.inputs["github-token"]?.default).toContain("github.token");
    for (const name of ["risk", "touched-services", "downstream-services", "comment-id", "report-path"]) {
      expect(parsed.outputs[name]?.value).toContain("steps.repo-atlas.outputs");
    }
    const analyze = parsed.runs.steps.find((step) => step.id === "repo-atlas");
    expect(analyze?.run).toContain("dist/github-action/main.js");
    expect(analyze?.env?.REPO_ATLAS_GRAPH).toContain("inputs.graph");
    expect(analyze?.run).not.toContain("${{ inputs.");
    expect(analyze?.run).not.toContain("github.event.pull_request.title");
    expect(raw).not.toContain("npm install");
  });

  it("rejects unsafe git refs and diffs without a shell", async () => {
    expect(isSafeGitRef("origin/main")).toBe(true);
    expect(isSafeGitRef("HEAD; rm -rf /")).toBe(false);
    expect(isSafeGitRef("-evil")).toBe(false);

    const repo = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-action-git-"));
    execFileSync("git", ["init"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "atlas@example.test"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "RepoAtlas"], { cwd: repo });
    await writeFile(path.join(repo, "base.txt"), "one\n", "utf8");
    execFileSync("git", ["add", "base.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "base"], { cwd: repo });
    await writeFile(path.join(repo, "orders-openapi.yaml"), "changed\n", "utf8");
    execFileSync("git", ["add", "orders-openapi.yaml"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "head"], { cwd: repo });
    expect(changedFilesFromGitRefs("HEAD~1", "HEAD", repo)).toEqual(["orders-openapi.yaml"]);
    expect(() => changedFilesFromGitRefs("HEAD;id", "HEAD", repo)).toThrow(/Invalid base-ref/);
  });

  it("runs pr-comment from the CLI without posting", async () => {
    const { vaultDir } = await ingestFixture();
    const repo = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-action-cli-"));
    execFileSync("git", ["init"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "atlas@example.test"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "RepoAtlas"], { cwd: repo });
    await writeFile(path.join(repo, "README.md"), "base\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "base"], { cwd: repo });
    await writeFile(path.join(repo, "orders-openapi.yaml"), "changed\n", "utf8");
    execFileSync("git", ["add", "orders-openapi.yaml"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "head"], { cwd: repo });

    const outPath = path.join(repo, "pr-comment.md");
    const io = captureIo();
    const code = await runCli(
      [
        "node",
        "repo-atlas",
        "pr-comment",
        "--graph",
        path.join(vaultDir, "atlas-graph.json"),
        "--base-ref",
        "HEAD~1",
        "--head-ref",
        "HEAD",
        "--repo-root",
        repo,
        "--comment-mode",
        "none",
        "--out",
        outPath,
      ],
      io.io,
    );
    expect(code).toBe(0);
    expect(io.stdout).toContain(STICKY_MARKER);
    expect(await readFile(outPath, "utf8")).toContain("RepoAtlas blast radius");

    const help = captureIo();
    expect(await runCli(["node", "repo-atlas", "pr-comment", "--help"], help.io)).toBe(0);
    expect(help.stdout).toContain("repo-atlas pr-comment");
  });

  it("rejects unknown pr-comment flags and missing flag values", async () => {
    const { vaultDir } = await ingestFixture();
    const graphPath = path.join(vaultDir, "atlas-graph.json");

    const unknown = captureIo();
    expect(
      await runCli(["node", "repo-atlas", "pr-comment", "--graph", graphPath, "--bogus"], unknown.io),
    ).toBe(1);
    expect(unknown.stderr).toContain("Unknown flag: --bogus");

    for (const flag of [
      "--out",
      "--graph",
      "--previous-graph",
      "--repo-root",
      "--base-ref",
      "--head-ref",
      "--workspace",
      "--comment-mode",
      "--fail-on-risk",
    ]) {
      const missing = captureIo();
      expect(await runCli(["node", "repo-atlas", "pr-comment", flag], missing.io)).toBe(1);
      expect(missing.stderr).toContain(`Missing value for ${flag}`);

      const empty = captureIo();
      expect(await runCli(["node", "repo-atlas", "pr-comment", `${flag}=`], empty.io)).toBe(1);
      expect(empty.stderr).toContain(`Missing value for ${flag}`);
    }
  });

  it("refuses to overwrite graph or previous-graph with --out, including aliases", async () => {
    const { vaultDir } = await ingestFixture();
    const graphPath = path.join(vaultDir, "atlas-graph.json");
    const previousPath = path.join(vaultDir, "previous.json");
    const originalGraph = await readFile(graphPath, "utf8");
    await writeFile(previousPath, originalGraph, "utf8");

    const repo = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-action-overwrite-"));
    execFileSync("git", ["init"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "atlas@example.test"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "RepoAtlas"], { cwd: repo });
    await writeFile(path.join(repo, "README.md"), "base\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "base"], { cwd: repo });
    await writeFile(path.join(repo, "changed.txt"), "head\n", "utf8");
    execFileSync("git", ["add", "changed.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "head"], { cwd: repo });

    const baseArgs = [
      "node",
      "repo-atlas",
      "pr-comment",
      "--graph",
      graphPath,
      "--previous-graph",
      previousPath,
      "--base-ref",
      "HEAD~1",
      "--head-ref",
      "HEAD",
      "--repo-root",
      repo,
      "--comment-mode",
      "none",
    ];

    const direct = captureIo();
    expect(await runCli([...baseArgs, "--out", graphPath], direct.io)).toBe(1);
    expect(direct.stderr).toContain("Refusing to overwrite the input graph file");
    expect(await readFile(graphPath, "utf8")).toBe(originalGraph);

    const previous = captureIo();
    expect(await runCli([...baseArgs, "--out", previousPath], previous.io)).toBe(1);
    expect(previous.stderr).toContain("Refusing to overwrite the previous graph file");
    expect(await readFile(previousPath, "utf8")).toBe(originalGraph);

    const symlinkOut = path.join(vaultDir, "graph-link.json");
    await symlink(graphPath, symlinkOut);
    const linked = captureIo();
    expect(await runCli([...baseArgs, "--out", symlinkOut], linked.io)).toBe(1);
    expect(linked.stderr).toContain("Refusing to overwrite the input graph file");
    expect(await readFile(graphPath, "utf8")).toBe(originalGraph);

    const hardOut = path.join(vaultDir, "graph-hard.json");
    await link(graphPath, hardOut);
    const hard = captureIo();
    expect(await runCli([...baseArgs, "--out", hardOut], hard.io)).toBe(1);
    expect(hard.stderr).toContain("Refusing to overwrite the input graph file");
    expect(await readFile(graphPath, "utf8")).toBe(originalGraph);
  });

  it("refuses REPO_ATLAS_REPORT_PATH overwrite of the input graph", async () => {
    const { vaultDir } = await ingestFixture();
    const graphPath = path.join(vaultDir, "atlas-graph.json");
    const originalGraph = await readFile(graphPath, "utf8");
    const io = captureIo();
    const code = await runGithubAction({
      io: io.io,
      env: {
        REPO_ATLAS_GRAPH: graphPath,
        REPO_ATLAS_REPORT_PATH: graphPath,
        REPO_ATLAS_COMMENT_MODE: "none",
        REPO_ATLAS_BASE_REF: "HEAD~1",
        REPO_ATLAS_HEAD_REF: "HEAD",
      },
      listChangedFiles: () => ["orders/openapi.yaml"],
    });
    expect(code).toBe(1);
    expect(io.stderr).toContain("Refusing to overwrite the input graph file");
    expect(await readFile(graphPath, "utf8")).toBe(originalGraph);
  });

  it("ingests a workspace and includes drift from previous-graph", async () => {
    const { graph, vaultDir } = await ingestFixture();
    const previousPath = path.join(vaultDir, "previous.json");
    const previous = structuredClone(graph);
    previous.services = previous.services.filter((service) => service.name !== "payments");
    await writeFile(previousPath, `${JSON.stringify(previous, null, 2)}\n`, "utf8");
    const result = await runAction({
      commentMode: "none",
      workspace: path.join(repoRoot, "examples", "harbor-market"),
      graph: "",
      previousGraph: previousPath,
      files: ["payments/src/server.ts"],
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("### Architecture drift");
    expect(result.stdout).toContain("payments");
  });
});

async function runAction(options: {
  fetchImpl?: FetchLike;
  commentMode?: "sticky" | "new" | "none";
  failOnRisk?: "" | "high" | "medium";
  files?: string[];
  eventName?: string;
  pullRequest?: { owner: string; repo: string; pullNumber: number; eventName: string };
  skipPullRequest?: boolean;
  workspace?: string;
  graph?: string;
  previousGraph?: string;
}): Promise<{
  code: number;
  stdout: string;
  stderr: string;
  outputs: Record<string, string>;
}> {
  const { vaultDir } = await ingestFixture();
  const temp = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-action-"));
  const outputPath = path.join(temp, "github-output.txt");
  const reportPath = path.join(temp, "report.md");
  await writeFile(outputPath, "", "utf8");
  const io = captureIo();
  const pullRequest = options.skipPullRequest
    ? undefined
    : (options.pullRequest ?? { owner: "acme", repo: "atlas", pullNumber: 7, eventName: "pull_request" });
  const code = await runGithubAction({
    io: io.io,
    cwd: temp,
    env: {
      GITHUB_OUTPUT: outputPath,
      GITHUB_EVENT_NAME: options.eventName ?? "pull_request",
      GITHUB_REPOSITORY: "acme/atlas",
      GITHUB_TOKEN: TOKEN,
    },
    inputs: {
      graph: options.graph ?? path.join(vaultDir, "atlas-graph.json"),
      workspace: options.workspace ?? "",
      previousGraph: options.previousGraph ?? "",
      baseRef: "HEAD~1",
      headRef: "HEAD",
      failOnRisk: options.failOnRisk ?? "",
      commentMode: options.commentMode ?? "sticky",
      githubToken: TOKEN,
      repoRoot: temp,
      reportPath,
    },
    listChangedFiles: () => options.files ?? ["orders/openapi.yaml"],
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(pullRequest ? { pullRequest } : {}),
  });
  return {
    code,
    stdout: io.stdout,
    stderr: io.stderr,
    outputs: parseOutputs(await readFile(outputPath, "utf8")),
  };
}

function mockGithubApi(): {
  comments: Array<{ id: number; body: string }>;
  calls: Array<{ method: string; url: string; body?: string }>;
  fetchImpl: FetchLike;
} {
  const comments: Array<{ id: number; body: string }> = [];
  const calls: Array<{ method: string; url: string; body?: string }> = [];
  let nextId = 101;
  const fetchImpl: FetchLike = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ method, url, ...(body ? { body } : {}) });
    const headers = new Headers(init?.headers);
    expect(headers.get("User-Agent")).toBe("repo-atlas-github-action");
    expect(headers.get("Authorization")).toBe(`Bearer ${TOKEN}`);

    if (method === "GET" && url.includes("/issues/") && url.includes("/comments")) {
      const parsed = new URL(url);
      const page = Number(parsed.searchParams.get("page") ?? "1");
      const perPage = Number(parsed.searchParams.get("per_page") ?? "100");
      const start = (page - 1) * perPage;
      return jsonResponse(comments.slice(start, start + perPage));
    }
    if (method === "POST" && url.endsWith("/comments")) {
      const payload = JSON.parse(body ?? "{}") as { body?: string };
      const created = { id: nextId, body: payload.body ?? "" };
      nextId += 1;
      comments.push(created);
      return jsonResponse(created, 201);
    }
    const patch = url.match(/\/issues\/comments\/(\d+)$/);
    if (method === "PATCH" && patch?.[1]) {
      const payload = JSON.parse(body ?? "{}") as { body?: string };
      const id = Number(patch[1]);
      const existing = comments.find((comment) => comment.id === id);
      if (!existing) {
        return jsonResponse({ message: "Not Found" }, 404);
      }
      existing.body = payload.body ?? "";
      return jsonResponse(existing);
    }
    return jsonResponse({ message: `unhandled ${method} ${url}` }, 500);
  };
  return { comments, calls, fetchImpl };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function parseOutputs(text: string): Record<string, string> {
  const outputs: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line) {
      continue;
    }
    const index = line.indexOf("=");
    outputs[line.slice(0, index)] = line.slice(index + 1);
  }
  return outputs;
}

function sampleReport(overrides: Partial<PrImpactReport> & { risk: RiskLevel }): PrImpactReport {
  return {
    graph: "atlas-graph.json",
    changedFiles: ["orders/openapi.yaml"],
    unmatchedFiles: [],
    files: [],
    touchedServices: ["orders"],
    contractFiles: ["orders/openapi.yaml"],
    infraFiles: [],
    evidenceFiles: ["orders/openapi.yaml"],
    downstreamServices: ["gateway"],
    transitiveDownstreamServices: [],
    sharedDatastores: ["postgres"],
    sharedQueues: ["order.created"],
    contracts: ["orders exposes GET /v1/orders"],
    reasons: ["contract files changed: orders/openapi.yaml"],
    ...overrides,
  };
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
