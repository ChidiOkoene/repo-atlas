import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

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

export async function readText(filePath: string): Promise<string> {
  return readFile(filePath, "utf8");
}

export async function listDir(dir: string): Promise<string[]> {
  return readdir(dir);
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

export function lineSnippet(source: string, line: number): string {
  const lines = source.split(/\r?\n/);
  const text = lines[line - 1] ?? "";
  return text.trim().slice(0, 240);
}

export function findLineNumber(source: string, index: number): number {
  return source.slice(0, index).split(/\r?\n/).length;
}
