import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

export async function collectVaultFiles(vaultDir: string): Promise<string[]> {
  const files: string[] = [];
  const visited = new Set<string>();

  async function visit(current: string): Promise<void> {
    let real: string;
    try {
      real = await realpath(current);
    } catch {
      real = path.resolve(current);
    }
    if (visited.has(real)) {
      return;
    }
    visited.add(real);

    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await visit(abs);
        continue;
      }
      if (entry.isFile() || entry.isSymbolicLink()) {
        files.push(abs);
      }
    }
  }

  await visit(vaultDir);
  files.sort();
  return files;
}

export async function pathsReferToSameFile(left: string, right: string): Promise<boolean> {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  if (resolvedLeft === resolvedRight) {
    return true;
  }

  const realLeft = await tryRealpath(resolvedLeft);
  const realRight = await tryRealpath(resolvedRight);
  if (realLeft && realRight && realLeft === realRight) {
    return true;
  }

  const statLeft = await tryStat(resolvedLeft);
  const statRight = await tryStat(resolvedRight);
  if (statLeft && statRight && statLeft.dev === statRight.dev && statLeft.ino === statRight.ino) {
    return true;
  }

  return false;
}

export async function findOverwriteConflict(outPath: string, inputs: string[]): Promise<string | undefined> {
  for (const input of inputs) {
    if (await pathsReferToSameFile(outPath, input)) {
      return input;
    }
  }
  return undefined;
}

async function tryRealpath(target: string): Promise<string | undefined> {
  try {
    return await realpath(target);
  } catch {
    return undefined;
  }
}

async function tryStat(target: string): Promise<{ dev: number; ino: number } | undefined> {
  try {
    const info = await stat(target);
    return { dev: info.dev, ino: info.ino };
  } catch {
    return undefined;
  }
}
