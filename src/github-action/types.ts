import type { DriftReport } from "../domain/types.js";
import type { PrImpactReport, RiskLevel } from "../pr-impact/analyze.js";

export const STICKY_MARKER = "<!-- repo-atlas:pr-impact -->";
export const GITHUB_COMMENT_MAX_CHARS = 65_536;
export const USER_AGENT = "repo-atlas-github-action";

export type CommentMode = "sticky" | "new" | "none";
export type FailOnRisk = "" | "high" | "medium";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ActionIo {
  stdout: { write(chunk: string): void };
  stderr: { write(chunk: string): void };
}

export interface ActionInputs {
  graph: string;
  workspace: string;
  baseRef: string;
  headRef: string;
  previousGraph: string;
  failOnRisk: FailOnRisk;
  commentMode: CommentMode;
  githubToken: string;
  repoRoot: string;
  reportPath: string;
}

export interface PullRequestContext {
  owner: string;
  repo: string;
  pullNumber: number;
  eventName: string;
}

export interface GithubComment {
  id: number;
  body: string;
}

export interface CommentFormatInput {
  report: PrImpactReport;
  drift?: DriftReport;
}

export interface ActionResult {
  risk: RiskLevel;
  touchedServices: string[];
  downstreamServices: string[];
  commentId: string;
  reportPath: string;
  markdown: string;
  exitCode: number;
}
