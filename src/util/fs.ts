import { realpathSync, statSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

/** Skip extractable files larger than this to keep ingest bounded and linear. */
export const MAX_EXTRACT_BYTES = 2 * 1024 * 1024;

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  ".tox",
  ".mypy_cache",
  ".pytest_cache",
  "target",
  ".idea",
  ".vscode",
]);

export async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function isBinaryBuffer(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, 8192);
  for (let i = 0; i < limit; i += 1) {
    if (buffer[i] === 0) {
      return true;
    }
  }
  return false;
}

export async function readText(filePath: string): Promise<string> {
  const buffer = await readFile(filePath);
  return stripBom(buffer.toString("utf8"));
}

export async function readTextIfSource(filePath: string): Promise<string | undefined> {
  const buffer = await readFile(filePath);
  if (isBinaryBuffer(buffer)) {
    return undefined;
  }
  return stripBom(buffer.toString("utf8"));
}

export async function readExtractableText(
  filePath: string,
): Promise<{ text: string } | { skip: "binary" | "too-large" }> {
  const info = await stat(filePath);
  if (info.size > MAX_EXTRACT_BYTES) {
    return { skip: "too-large" };
  }
  const buffer = await readFile(filePath);
  if (isBinaryBuffer(buffer)) {
    return { skip: "binary" };
  }
  return { text: stripBom(buffer.toString("utf8")) };
}

export async function listDir(dir: string): Promise<string[]> {
  return readdir(dir);
}

export async function listDirEntries(dir: string): Promise<Array<{ name: string; isDirectory: boolean }>> {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }));
}

export async function walkFiles(root: string): Promise<string[]> {
  const files: string[] = [];

  async function visit(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) {
          continue;
        }
        await visit(abs);
        continue;
      }
      if (entry.isFile()) {
        files.push(abs);
      }
    }
  }

  await visit(root);
  files.sort();
  return files;
}

export function toPosix(relPath: string): string {
  return relPath.split(path.sep).join("/");
}

export function relativePosix(from: string, to: string): string {
  return toPosix(path.relative(from, to));
}

export class LineIndex {
  private readonly starts: number[];
  private readonly lines: string[];

  constructor(private readonly source: string) {
    this.starts = [0];
    this.lines = source.split(/\r?\n/);
    for (let i = 0; i < source.length; i += 1) {
      if (source.charCodeAt(i) === 10) {
        this.starts.push(i + 1);
      }
    }
  }

  lineAt(index: number): number {
    const clamped = Math.max(0, Math.min(index, this.source.length));
    let low = 0;
    let high = this.starts.length - 1;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const start = this.starts[mid] ?? 0;
      const next = this.starts[mid + 1] ?? this.source.length + 1;
      if (clamped < start) {
        high = mid - 1;
      } else if (clamped >= next) {
        low = mid + 1;
      } else {
        return mid + 1;
      }
    }
    return this.starts.length;
  }

  snippet(line: number): string {
    const text = this.lines[line - 1] ?? "";
    return text.trim().slice(0, 240);
  }
}

export function lineSnippet(source: string, line: number): string {
  return new LineIndex(source).snippet(line);
}

export function findLineNumber(source: string, index: number): number {
  return new LineIndex(source).lineAt(index);
}

export function sameFile(left: string, right: string): boolean {
  const leftAbs = path.resolve(left);
  const rightAbs = path.resolve(right);
  if (leftAbs === rightAbs) {
    return true;
  }
  try {
    if (realpathSync(leftAbs) === realpathSync(rightAbs)) {
      return true;
    }
  } catch {
    // One of the paths may not exist yet; fall through to inode comparison.
  }
  try {
    const leftStat = statSync(leftAbs);
    const rightStat = statSync(rightAbs);
    return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
  } catch {
    return false;
  }
}

export function isInside(parent: string, child: string): boolean {
  const resolvedParent = path.resolve(parent);
  const resolvedChild = path.resolve(child);
  const rel = path.relative(resolvedParent, resolvedChild);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isStrictlyInside(parent: string, child: string): boolean {
  const resolvedParent = path.resolve(parent);
  const resolvedChild = path.resolve(child);
  if (resolvedParent === resolvedChild) {
    return false;
  }
  return isInside(resolvedParent, resolvedChild);
}
