import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { normalizeRepoPath, uniqueSorted } from "../graph/paths.js";

const GIT_RANGE_PATTERN = /^[A-Za-z0-9._/~^@{}+-]+(?:\.\.\.?[A-Za-z0-9._/~^@{}+-]+)?$/;

export function parseFilesFlag(values: string[]): string[] {
  return uniqueSorted(
    values.flatMap((value) => value.split(",").map((item) => normalizeRepoPath(item))).filter(Boolean),
  );
}

export async function readDiffFiles(diffPath: string, stdinText?: string): Promise<string[]> {
  const text = diffPath === "-" ? (stdinText ?? (await readStdin())) : await readFile(diffPath, "utf8");
  return parseUnifiedDiffPaths(text);
}

export function parseUnifiedDiffPaths(diffText: string): string[] {
  const files: string[] = [];
  for (const rawLine of diffText.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const plus = line.match(/^\+\+\+\s+(?:b\/)?(.+)$/);
    if (plus?.[1] && plus[1] !== "/dev/null") {
      files.push(stripDiffPrefix(plus[1]));
      continue;
    }
    const minus = line.match(/^---\s+(?:a\/)?(.+)$/);
    if (minus?.[1] && minus[1] !== "/dev/null") {
      files.push(stripDiffPrefix(minus[1]));
      continue;
    }
    const rename = line.match(/^rename (?:from|to) (.+)$/);
    if (rename?.[1]) {
      files.push(normalizeRepoPath(unquoteDiffPath(rename[1])));
      continue;
    }
    const binary = line.match(/^Binary files (.+) and (.+) differ$/);
    if (binary?.[1] && stripDiffPrefix(binary[1]) !== "/dev/null") {
      files.push(stripDiffPrefix(binary[1]));
    }
    if (binary?.[2] && stripDiffPrefix(binary[2]) !== "/dev/null") {
      files.push(stripDiffPrefix(binary[2]));
    }
  }
  return uniqueSorted(files.map(normalizeRepoPath).filter((file) => file !== "/dev/null"));
}

export function changedFilesFromGitRange(range: string, repoRoot: string): string[] {
  if (!GIT_RANGE_PATTERN.test(range)) {
    throw new Error(`Invalid --git-range value: ${range}`);
  }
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
    throw new Error(`git diff --name-only ${range} failed: ${detail}`);
  }
}

function stripDiffPrefix(value: string): string {
  const withoutTab = value.split("\t")[0] ?? value;
  const unquoted = unquoteDiffPath(withoutTab);
  return normalizeRepoPath(unquoted.replace(/^[ab]\//, ""));
}

function unquoteDiffPath(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\t/g, "\t")
      .replace(/\\n/g, "\n")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  return trimmed;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
