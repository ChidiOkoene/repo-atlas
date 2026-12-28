import path from "node:path";

export function normalizeRepoPath(value: string): string {
  const posix = value.trim().replace(/\\/g, "/");
  if (!posix) {
    return "";
  }
  const normalized = path.posix.normalize(posix).replace(/^\/+/, "");
  if (!normalized || normalized === ".") {
    return normalized === "." ? "." : "";
  }
  return normalized.replace(/^\.\//, "");
}

export function pathsMatch(left: string, right: string): boolean {
  const a = normalizeRepoPath(left);
  const b = normalizeRepoPath(right);
  if (!a || !b || a === "." || b === ".") {
    return a === b && Boolean(a);
  }
  if (a === b) {
    return true;
  }
  // Suffix matching is only safe when both sides include a directory segment.
  // Bare filenames such as "openapi.yaml" must not match every service copy.
  if (!a.includes("/") || !b.includes("/")) {
    return false;
  }
  return a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

export function pathOwnedByRepo(file: string, repoPath: string): boolean {
  const normalizedFile = normalizeRepoPath(file);
  const rawRepo = repoPath.trim().replace(/\\/g, "/");
  if (!normalizedFile) {
    return false;
  }
  if (rawRepo === "." || rawRepo === "./") {
    return true;
  }
  const normalizedRepo = normalizeRepoPath(repoPath);
  if (!normalizedRepo || normalizedRepo === ".") {
    return normalizedRepo === ".";
  }
  return normalizedFile === normalizedRepo || normalizedFile.startsWith(`${normalizedRepo}/`);
}

export function uniqueSorted(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))].sort((a, b) => a.localeCompare(b));
}
