const BEARER_PATTERN = /Bearer\s+\S+/gi;
const TOKEN_PATTERN = /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]+/g;

export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let redacted = text.replace(BEARER_PATTERN, "Bearer ***").replace(TOKEN_PATTERN, "***");
  for (const secret of secrets) {
    if (!secret) {
      continue;
    }
    redacted = redacted.split(secret).join("***");
  }
  return redacted;
}

export function collectSecrets(env: NodeJS.ProcessEnv, extra: readonly string[] = []): string[] {
  const values = [
    env.REPO_ATLAS_GITHUB_TOKEN,
    env.GITHUB_TOKEN,
    env.INPUT_GITHUB_TOKEN,
    env["INPUT_GITHUB-TOKEN"],
    ...extra,
  ];
  return values.filter((value): value is string => Boolean(value && value.length > 0));
}
