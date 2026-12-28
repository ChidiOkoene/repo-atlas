import { readFile } from "node:fs/promises";
import path from "node:path";
import type { ActionInputs, CommentMode, FailOnRisk, PullRequestContext } from "./types.js";

export function readEnvValue(env: NodeJS.ProcessEnv, names: string[]): string {
  for (const name of names) {
    const value = env[name];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return "";
}

export function parseCommentMode(value: string): CommentMode {
  const normalized = value.trim().toLowerCase();
  if (!normalized || normalized === "sticky") {
    return "sticky";
  }
  if (normalized === "new" || normalized === "none") {
    return normalized;
  }
  throw new Error(`Invalid comment-mode "${value}". Use sticky, new, or none.`);
}

export function parseFailOnRisk(value: string): FailOnRisk {
  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    return "";
  }
  if (normalized === "high" || normalized === "medium") {
    return normalized;
  }
  throw new Error(`Invalid fail-on-risk "${value}". Use high, medium, or leave it empty.`);
}

export function resolveActionInputs(env: NodeJS.ProcessEnv, cwd: string, overrides: Partial<ActionInputs> = {}): ActionInputs {
  const graph = overrides.graph ?? readEnvValue(env, ["REPO_ATLAS_GRAPH", "INPUT_GRAPH"]);
  const workspace = overrides.workspace ?? readEnvValue(env, ["REPO_ATLAS_WORKSPACE", "INPUT_WORKSPACE"]);
  const previousGraph =
    overrides.previousGraph ?? readEnvValue(env, ["REPO_ATLAS_PREVIOUS_GRAPH", "INPUT_PREVIOUS_GRAPH", "INPUT_PREVIOUS-GRAPH"]);
  const failOnRisk = overrides.failOnRisk ?? parseFailOnRisk(readEnvValue(env, ["REPO_ATLAS_FAIL_ON_RISK", "INPUT_FAIL_ON_RISK", "INPUT_FAIL-ON-RISK"]));
  const commentMode =
    overrides.commentMode ?? parseCommentMode(readEnvValue(env, ["REPO_ATLAS_COMMENT_MODE", "INPUT_COMMENT_MODE", "INPUT_COMMENT-MODE"]));
  const githubToken =
    overrides.githubToken ??
    readEnvValue(env, ["REPO_ATLAS_GITHUB_TOKEN", "INPUT_GITHUB_TOKEN", "INPUT_GITHUB-TOKEN", "GITHUB_TOKEN"]);
  const repoRoot = path.resolve(overrides.repoRoot ?? (readEnvValue(env, ["REPO_ATLAS_REPO_ROOT", "GITHUB_WORKSPACE"]) || cwd));
  const reportPath =
    overrides.reportPath ??
    (readEnvValue(env, ["REPO_ATLAS_REPORT_PATH"]) ||
      path.join(readEnvValue(env, ["RUNNER_TEMP"]) || repoRoot, "repo-atlas-pr-impact.md"));

  const baseRef =
    overrides.baseRef ??
    (readEnvValue(env, ["REPO_ATLAS_BASE_REF", "INPUT_BASE_REF", "INPUT_BASE-REF"]) || fallbackBaseRef(env));
  const headRef =
    overrides.headRef ??
    (readEnvValue(env, ["REPO_ATLAS_HEAD_REF", "INPUT_HEAD_REF", "INPUT_HEAD-REF"]) || fallbackHeadRef(env));

  if (!graph && !workspace) {
    throw new Error("Provide graph (atlas-graph.json) or workspace to ingest before analyzing.");
  }

  return {
    graph,
    workspace,
    baseRef,
    headRef,
    previousGraph,
    failOnRisk,
    commentMode,
    githubToken,
    repoRoot,
    reportPath,
  };
}

export async function resolvePullRequestContext(env: NodeJS.ProcessEnv): Promise<PullRequestContext | undefined> {
  const eventName = env.GITHUB_EVENT_NAME ?? "";
  const repository = env.GITHUB_REPOSITORY ?? "";
  const [owner, repo] = repository.split("/");
  if (!owner || !repo) {
    return undefined;
  }

  const eventPath = env.GITHUB_EVENT_PATH;
  if (eventPath) {
    try {
      const parsed = JSON.parse(await readFile(eventPath, "utf8")) as {
        pull_request?: { number?: unknown };
        number?: unknown;
      };
      const pullNumber = numberFrom(parsed.pull_request?.number) ?? numberFrom(parsed.number);
      if (pullNumber) {
        return { owner, repo, pullNumber, eventName };
      }
    } catch {
      // Fall through to env-based detection.
    }
  }

  const pullNumber = numberFrom(env.REPO_ATLAS_PR_NUMBER);
  if (pullNumber && (eventName === "pull_request" || eventName === "pull_request_target" || !eventName)) {
    return { owner, repo, pullNumber, eventName };
  }
  return undefined;
}

function fallbackBaseRef(env: NodeJS.ProcessEnv): string {
  if (env.GITHUB_BASE_REF) {
    return env.GITHUB_BASE_REF.includes("/") ? env.GITHUB_BASE_REF : `origin/${env.GITHUB_BASE_REF}`;
  }
  return "HEAD~1";
}

function fallbackHeadRef(env: NodeJS.ProcessEnv): string {
  return env.GITHUB_SHA || "HEAD";
}

function numberFrom(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^[0-9]+$/.test(value)) {
    const parsed = Number(value);
    return parsed > 0 ? parsed : undefined;
  }
  return undefined;
}
