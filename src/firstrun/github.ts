import { githubAuthError, githubNotFoundError, githubRateLimitError, missingGithubTokenError } from "./errors.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface GithubRepoRef {
  name: string;
  cloneUrl: string;
  private: boolean;
  archived: boolean;
}

export interface ListGithubReposOptions {
  owner: string;
  token?: string;
  fetchImpl?: FetchLike;
  apiBaseUrl?: string;
}

const PAGE_SIZE = 100;
const MAX_PAGES = 20;

export function resolveGithubToken(explicit?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const token = explicit ?? env.REPO_ATLAS_GITHUB_TOKEN ?? env.GITHUB_TOKEN ?? env.GH_TOKEN;
  const trimmed = token?.trim();
  return trimmed ? trimmed : undefined;
}

export function authenticatedCloneUrl(cloneUrl: string, token: string | undefined): string {
  if (!token) {
    return cloneUrl;
  }
  try {
    const parsed = new URL(cloneUrl);
    if (parsed.protocol !== "https:") {
      return cloneUrl;
    }
    parsed.username = "x-access-token";
    parsed.password = token;
    return parsed.toString();
  } catch {
    return cloneUrl;
  }
}

export async function listGithubRepos(options: ListGithubReposOptions): Promise<GithubRepoRef[]> {
  const token = options.token;
  if (!token) {
    throw missingGithubTokenError();
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiBaseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/$/, "");
  const owner = options.owner.trim();
  if (!owner) {
    throw new Error("GitHub owner must be a non-empty organization or user name");
  }

  const orgRepos = await listPagedRepos(`${apiBaseUrl}/orgs/${encodeURIComponent(owner)}/repos`, token, fetchImpl);
  if (orgRepos !== "not-found") {
    return orgRepos.filter((repo) => !repo.archived);
  }
  const userRepos = await listPagedRepos(`${apiBaseUrl}/users/${encodeURIComponent(owner)}/repos`, token, fetchImpl);
  if (userRepos === "not-found") {
    throw githubNotFoundError(owner);
  }
  return userRepos.filter((repo) => !repo.archived);
}

async function listPagedRepos(
  baseUrl: string,
  token: string,
  fetchImpl: FetchLike,
): Promise<GithubRepoRef[] | "not-found"> {
  const repos: GithubRepoRef[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = `${baseUrl}?per_page=${PAGE_SIZE}&page=${page}&type=all`;
    const response = await fetchImpl(url, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "repo-atlas",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (response.status === 404) {
      return "not-found";
    }
    if (response.status === 401) {
      throw githubAuthError();
    }
    if (response.status === 403 || response.status === 429) {
      const remaining = response.headers.get("x-ratelimit-remaining");
      if (remaining === "0" || response.status === 429) {
        const reset = response.headers.get("x-ratelimit-reset");
        const resetAt = reset ? new Date(Number(reset) * 1000).toISOString() : undefined;
        throw githubRateLimitError(resetAt);
      }
      throw githubAuthError();
    }
    if (!response.ok) {
      throw new Error(`GitHub API request failed (${response.status}) for ${url}`);
    }
    const payload: unknown = await response.json();
    if (!Array.isArray(payload)) {
      throw new Error("GitHub API returned a non-array repository list");
    }
    for (const item of payload) {
      const repo = asRepo(item);
      if (repo) {
        repos.push(repo);
      }
    }
    if (payload.length < PAGE_SIZE) {
      break;
    }
  }
  return repos;
}

function asRepo(value: unknown): GithubRepoRef | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  if (typeof rec.name !== "string" || typeof rec.clone_url !== "string") {
    return undefined;
  }
  return {
    name: rec.name,
    cloneUrl: rec.clone_url,
    private: rec.private === true,
    archived: rec.archived === true,
  };
}
