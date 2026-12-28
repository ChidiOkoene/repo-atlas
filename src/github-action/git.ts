import { execFileSync } from "node:child_process";
import { normalizeRepoPath, uniqueSorted } from "../graph/paths.js";

const GIT_REF_PATTERN = /^[A-Za-z0-9._/~^@{}+-]+$/;

export function isSafeGitRef(ref: string): boolean {
  return ref.length > 0 && !ref.startsWith("-") && GIT_REF_PATTERN.test(ref);
}

export function assertSafeGitRef(ref: string, label: string): void {
  if (!isSafeGitRef(ref)) {
    throw new Error(`Invalid ${label}: expected a git ref containing only letters, digits, and ._/~^@{}+-`);
  }
}

export function changedFilesFromGitRefs(baseRef: string, headRef: string, repoRoot: string): string[] {
  assertSafeGitRef(baseRef, "base-ref");
  assertSafeGitRef(headRef, "head-ref");
  try {
    return diffNameOnly(repoRoot, `${baseRef}...${headRef}`);
  } catch (threeDotError) {
    try {
      return diffNameOnly(repoRoot, `${baseRef}..${headRef}`);
    } catch {
      const message = threeDotError instanceof Error ? threeDotError.message : String(threeDotError);
      throw new Error(`git diff --name-only ${baseRef}...${headRef} failed: ${message}`);
    }
  }
}

function diffNameOnly(repoRoot: string, range: string): string[] {
  try {
    const output = execFileSync("git", ["diff", "--name-only", range], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return uniqueSorted(
      output
        .split(/\r?\n/)
        .map((line) => normalizeRepoPath(line))
        .filter(Boolean),
    );
  } catch (error) {
    const err = error as { stderr?: string; message?: string };
    const detail = (err.stderr ?? err.message ?? String(error)).trim();
    throw new Error(detail || `git diff --name-only ${range} failed`);
  }
}
