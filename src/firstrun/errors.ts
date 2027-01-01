export class FirstRunError extends Error {
  readonly hint: string;

  constructor(message: string, hint: string) {
    super(`${message}\n${hint}`);
    this.name = "FirstRunError";
    this.hint = hint;
  }
}

export function missingGithubTokenError(): FirstRunError {
  return new FirstRunError(
    "GitHub org/user scan requires a token.",
    "Set GITHUB_TOKEN, GH_TOKEN, or REPO_ATLAS_GITHUB_TOKEN, or pass --token. Create a token with repo read access at https://github.com/settings/tokens.",
  );
}

export function githubRateLimitError(resetAt?: string): FirstRunError {
  const when = resetAt ? ` Retry after ${resetAt}.` : "";
  return new FirstRunError(
    `GitHub API rate limit exceeded.${when}`,
    "Wait for the limit to reset, or pass a token with --token / GITHUB_TOKEN so the request is authenticated.",
  );
}

export function githubAuthError(): FirstRunError {
  return new FirstRunError(
    "GitHub rejected the token.",
    "Check that GITHUB_TOKEN (or --token) is valid and can read the requested organization or user.",
  );
}

export function githubNotFoundError(owner: string): FirstRunError {
  return new FirstRunError(
    `GitHub organization or user not found: ${owner}`,
    "Check the --github name. Private organizations require a token that can see them.",
  );
}

export function privateRepoError(name: string): FirstRunError {
  return new FirstRunError(
    `Could not clone private or inaccessible repository: ${name}`,
    "Pass a GitHub token with repo read access via --token or GITHUB_TOKEN, and confirm the repository name.",
  );
}

export function noManifestsError(workspace: string): FirstRunError {
  return new FirstRunError(
    `No service manifests found in ${workspace}.`,
    "RepoAtlas looks for package.json, pyproject.toml, go.mod, requirements.txt, Dockerfile, dbt_project.yml, Compose files, and similar manifests. Point at a repository, a folder of repositories, or run repo-atlas init after adding a manifest.",
  );
}

export function mapCloneError(name: string, message: string): Error {
  const lowered = message.toLowerCase();
  if (
    lowered.includes("authentication failed") ||
    lowered.includes("could not read username") ||
    lowered.includes("403") ||
    lowered.includes("access denied") ||
    lowered.includes("repository not found") ||
    lowered.includes("not found")
  ) {
    return privateRepoError(name);
  }
  return new Error(`Failed to clone ${name}: ${message}`);
}
