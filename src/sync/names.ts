import path from "node:path";

const UNSAFE_NAME = /[\\/\0]/;

export function deriveRepoName(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");
  const withoutGit = trimmed.replace(/\.git$/i, "");
  let base = withoutGit;

  const scp = withoutGit.match(/^[^@]+@[^:]+:(.+)$/);
  if (scp?.[1]) {
    base = scp[1];
  } else {
    try {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(withoutGit)) {
        const parsed = new URL(withoutGit);
        base = parsed.pathname;
      }
    } catch {
      base = withoutGit;
    }
  }

  const normalized = base.replace(/\\/g, "/").replace(/\/+$/, "");
  const name = path.posix.basename(normalized);
  return name;
}

export function assertSafeRepoName(name: string, label = "repo name"): string {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error(`Invalid ${label}: name is empty`);
  }
  if (trimmed === "." || trimmed === "..") {
    throw new Error(`Invalid ${label} "${trimmed}": path traversal is not allowed`);
  }
  if (trimmed.includes("..")) {
    throw new Error(`Invalid ${label} "${trimmed}": path traversal is not allowed`);
  }
  if (UNSAFE_NAME.test(trimmed) || path.isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed)) {
    throw new Error(`Invalid ${label} "${trimmed}": must be a single folder name under the workspace`);
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`Invalid ${label} "${trimmed}": must not start with "-"`);
  }
  if (trimmed.toLowerCase() === ".git") {
    throw new Error(`Invalid ${label} "${trimmed}": reserved folder name`);
  }
  return trimmed;
}

export function assertSafeGitArg(value: string, label: string): string {
  if (!value) {
    throw new Error(`Invalid ${label}: value is empty`);
  }
  if (value.startsWith("-")) {
    throw new Error(`Invalid ${label} "${value}": must not start with "-"`);
  }
  if (value.includes("\0") || value.includes("\n") || value.includes("\r")) {
    throw new Error(`Invalid ${label}: control characters are not allowed`);
  }
  return value;
}
