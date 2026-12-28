import { redactSecrets } from "./redact.js";
import { STICKY_MARKER, USER_AGENT, type FetchLike, type GithubComment } from "./types.js";

const PAGE_SIZE = 100;
const MAX_PAGES = 50;

export class GitHubApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
  }
}

export interface GitHubClientOptions {
  token: string;
  fetchImpl?: FetchLike;
  apiBaseUrl?: string;
}

export class GitHubCommentClient {
  private readonly token: string;
  private readonly fetchImpl: FetchLike;
  private readonly apiBaseUrl: string;

  constructor(options: GitHubClientOptions) {
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/$/, "");
  }

  async listIssueComments(owner: string, repo: string, issueNumber: number): Promise<GithubComment[]> {
    const comments: GithubComment[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const url = `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/comments?per_page=${PAGE_SIZE}&page=${page}`;
      const payload = await this.requestJson("GET", url);
      if (!Array.isArray(payload)) {
        throw new GitHubApiError("GitHub API returned a non-array comment list", 500);
      }
      for (const item of payload) {
        const comment = asComment(item);
        if (comment) {
          comments.push(comment);
        }
      }
      if (payload.length < PAGE_SIZE) {
        break;
      }
    }
    return comments;
  }

  async findStickyComment(owner: string, repo: string, issueNumber: number): Promise<GithubComment | undefined> {
    const comments = await this.listIssueComments(owner, repo, issueNumber);
    return comments.find((comment) => isStickyCommentBody(comment.body));
  }

  async createIssueComment(owner: string, repo: string, issueNumber: number, body: string): Promise<GithubComment> {
    const url = `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/comments`;
    const payload = await this.requestJson("POST", url, { body });
    const comment = asComment(payload);
    if (!comment) {
      throw new GitHubApiError("GitHub API created a comment without an id", 500);
    }
    return comment;
  }

  async updateIssueComment(owner: string, repo: string, commentId: number, body: string): Promise<GithubComment> {
    const url = `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/comments/${commentId}`;
    const payload = await this.requestJson("PATCH", url, { body });
    const comment = asComment(payload);
    if (!comment) {
      throw new GitHubApiError("GitHub API updated a comment without an id", 500);
    }
    return comment;
  }

  private async requestJson(method: string, url: string, body?: { body: string }): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${this.token}`,
          "User-Agent": USER_AGENT,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new GitHubApiError(this.safe(`GitHub API ${method} request failed: ${message}`), 0);
    }

    const raw = await response.text();
    if (!response.ok) {
      throw new GitHubApiError(this.safe(permissionMessage(method, response.status, raw)), response.status);
    }
    if (!raw) {
      return {};
    }
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      throw new GitHubApiError(this.safe(`GitHub API ${method} returned invalid JSON`), response.status);
    }
  }

  private safe(message: string): string {
    return redactSecrets(message, [this.token]);
  }
}

export function isStickyCommentBody(body: string): boolean {
  return body.trimStart().startsWith(STICKY_MARKER);
}

function asComment(value: unknown): GithubComment | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as { id?: unknown; body?: unknown };
  if (typeof record.id !== "number") {
    return undefined;
  }
  return {
    id: record.id,
    body: typeof record.body === "string" ? record.body : "",
  };
}

function permissionMessage(method: string, status: number, raw: string): string {
  const detail = summarizeBody(raw);
  if (status === 401) {
    return `GitHub API ${method} failed with HTTP 401. Check that github-token is set and still valid.${detail}`;
  }
  if (status === 403) {
    return `GitHub API ${method} failed with HTTP 403. Grant pull-requests: write (contents: read is not enough to comment). Fork pull requests cannot comment with the default GITHUB_TOKEN.${detail}`;
  }
  if (status === 404) {
    return `GitHub API ${method} failed with HTTP 404. Confirm the repository, pull request number, and token scopes.${detail}`;
  }
  return `GitHub API ${method} failed with HTTP ${status}.${detail}`;
}

function summarizeBody(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }
  try {
    const parsed = JSON.parse(trimmed) as { message?: unknown };
    if (typeof parsed.message === "string" && parsed.message) {
      return ` ${parsed.message}`;
    }
  } catch {
    // Fall through to a short raw snippet.
  }
  return ` ${trimmed.slice(0, 200)}`;
}
