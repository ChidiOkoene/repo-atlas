export function normalizeRepoPath(value: string): string {
  return value
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
}

export function pathsMatch(left: string, right: string): boolean {
  const a = normalizeRepoPath(left);
  const b = normalizeRepoPath(right);
  if (!a || !b) {
    return false;
  }
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

export function pathOwnedByRepo(file: string, repoPath: string): boolean {
  const normalizedFile = normalizeRepoPath(file);
  const normalizedRepo = normalizeRepoPath(repoPath);
  if (!normalizedFile || !normalizedRepo) {
    return false;
  }
  return normalizedFile === normalizedRepo || normalizedFile.startsWith(`${normalizedRepo}/`);
}

export function uniqueSorted(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))].sort((a, b) => a.localeCompare(b));
}
