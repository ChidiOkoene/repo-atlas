import path from "node:path";
import type { AtlasGraph, DriftReport } from "../domain/types.js";
import { diffGraphs } from "../drift/diff.js";
import { loadAtlasGraphFile } from "../drift/load.js";
import { buildGraph } from "../graph/build.js";
import { uniqueSorted } from "../graph/paths.js";
import { ingestWorkspace } from "../ingest/pipeline.js";
import { analyzePrImpact } from "../pr-impact/analyze.js";
import { sameFile } from "../util/fs.js";
import { formatGithubPrComment, riskMeetsThreshold } from "./comment.js";
import { changedFilesFromGitRefs } from "./git.js";
import { GitHubApiError, GitHubCommentClient } from "./github.js";
import { resolveActionInputs, resolvePullRequestContext } from "./inputs.js";
import { writeActionOutputs, writeReportFile } from "./outputs.js";
import { collectSecrets, redactSecrets } from "./redact.js";
import type { ActionInputs, ActionIo, ActionResult, FetchLike, PullRequestContext } from "./types.js";

export interface RunGithubActionOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  io?: ActionIo;
  fetchImpl?: FetchLike;
  inputs?: Partial<ActionInputs>;
  listChangedFiles?: (baseRef: string, headRef: string, repoRoot: string) => string[];
  pullRequest?: PullRequestContext;
}

const defaultIo: ActionIo = {
  stdout: process.stdout,
  stderr: process.stderr,
};

export async function runGithubAction(options: RunGithubActionOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const io = options.io ?? defaultIo;
  const secrets = collectSecrets(env, options.inputs?.githubToken ? [options.inputs.githubToken] : []);

  try {
    const result = await executeGithubAction(options, env, cwd, io);
    return result.exitCode;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr.write(`${redactSecrets(message, secrets)}\n`);
    return 1;
  }
}

async function executeGithubAction(
  options: RunGithubActionOptions,
  env: NodeJS.ProcessEnv,
  cwd: string,
  io: ActionIo,
): Promise<ActionResult> {
  const inputs = resolveActionInputs(env, cwd, options.inputs ?? {});
  assertReportPathSafe(inputs);
  const graph = await loadCurrentGraph(inputs, io);
  const listChangedFiles = options.listChangedFiles ?? changedFilesFromGitRefs;
  const changedFiles = listChangedFiles(inputs.baseRef, inputs.headRef, inputs.repoRoot);
  const report = analyzePrImpact(graph, changedFiles, graphLabel(inputs));
  const drift = await loadDrift(inputs, graph);
  const markdown = formatGithubPrComment(drift ? { report, drift } : { report });
  await writeReportFile(inputs.reportPath, markdown);

  const downstreamServices = uniqueSorted([...report.downstreamServices, ...report.transitiveDownstreamServices]);
  let commentId = "";
  const pullRequest = options.pullRequest ?? (await resolvePullRequestContext(env));
  commentId = await publishComment({
    inputs,
    markdown,
    pullRequest,
    io,
    env,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });

  const result: ActionResult = {
    risk: report.risk,
    touchedServices: report.touchedServices,
    downstreamServices,
    commentId,
    reportPath: inputs.reportPath,
    markdown,
    exitCode: 0,
  };

  io.stdout.write(markdown);
  await writeActionOutputs(env, result);

  if (riskMeetsThreshold(report.risk, inputs.failOnRisk)) {
    io.stderr.write(
      `RepoAtlas fail-on-risk=${inputs.failOnRisk}: pull request impact risk is ${report.risk}.\n`,
    );
    result.exitCode = 2;
  }
  return result;
}

async function loadCurrentGraph(inputs: ActionInputs, io: ActionIo): Promise<AtlasGraph> {
  if (inputs.workspace) {
    const workspace = path.resolve(inputs.repoRoot, inputs.workspace);
    io.stderr.write(`Ingesting workspace ${workspace}\n`);
    return buildGraph(await ingestWorkspace(workspace));
  }
  const graphPath = path.resolve(inputs.repoRoot, inputs.graph);
  return loadAtlasGraphFile(graphPath, "github-action");
}

async function loadDrift(inputs: ActionInputs, graph: AtlasGraph): Promise<DriftReport | undefined> {
  if (!inputs.previousGraph) {
    return undefined;
  }
  const previous = await loadAtlasGraphFile(path.resolve(inputs.repoRoot, inputs.previousGraph), "previous");
  return diffGraphs(previous, graph);
}

function assertReportPathSafe(inputs: ActionInputs): void {
  const reportPath = path.resolve(inputs.reportPath);
  if (inputs.graph) {
    const graphPath = path.resolve(inputs.repoRoot, inputs.graph);
    if (sameFile(graphPath, reportPath)) {
      throw new Error("Refusing to overwrite the input graph file with the report path");
    }
  }
  if (inputs.previousGraph) {
    const previousPath = path.resolve(inputs.repoRoot, inputs.previousGraph);
    if (sameFile(previousPath, reportPath)) {
      throw new Error("Refusing to overwrite the previous graph file with the report path");
    }
  }
}

function graphLabel(inputs: ActionInputs): string {
  if (inputs.workspace) {
    return path.resolve(inputs.repoRoot, inputs.workspace);
  }
  return path.resolve(inputs.repoRoot, inputs.graph);
}

async function publishComment(args: {
  inputs: ActionInputs;
  markdown: string;
  pullRequest: PullRequestContext | undefined;
  io: ActionIo;
  env: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
}): Promise<string> {
  const { inputs, markdown, pullRequest, io, env } = args;
  switch (inputs.commentMode) {
    case "none":
      io.stderr.write("comment-mode=none: skipped pull request comment.\n");
      return "";
    case "sticky":
    case "new":
      break;
    default: {
      const exhaustive: never = inputs.commentMode;
      return exhaustive;
    }
  }

  if (!pullRequest) {
    io.stderr.write(
      "No pull request context found. Skipping comment. Run this action on pull_request, or set comment-mode to none for summary/outputs only.\n",
    );
    return "";
  }
  if (!inputs.githubToken) {
    throw new Error(
      "github-token is required to comment on a pull request. Pass github-token or set comment-mode to none.",
    );
  }

  const client = new GitHubCommentClient({
    token: inputs.githubToken,
    apiBaseUrl: env.GITHUB_API_URL || "https://api.github.com",
    ...(args.fetchImpl ? { fetchImpl: args.fetchImpl } : {}),
  });

  try {
    if (inputs.commentMode === "sticky") {
      const existing = await client.findStickyComment(pullRequest.owner, pullRequest.repo, pullRequest.pullNumber);
      if (existing) {
        const updated = await client.updateIssueComment(pullRequest.owner, pullRequest.repo, existing.id, markdown);
        io.stderr.write(`Updated sticky RepoAtlas comment ${updated.id}.\n`);
        return String(updated.id);
      }
    }
    const created = await client.createIssueComment(
      pullRequest.owner,
      pullRequest.repo,
      pullRequest.pullNumber,
      markdown,
    );
    io.stderr.write(`Created RepoAtlas comment ${created.id}.\n`);
    return String(created.id);
  } catch (error) {
    if (error instanceof GitHubApiError && (error.status === 401 || error.status === 403 || error.status === 404)) {
      io.stderr.write(`${error.message}\n`);
      io.stderr.write("Continuing without a pull request comment. Analysis outputs and the report file are still available.\n");
      return "";
    }
    throw error;
  }
}
