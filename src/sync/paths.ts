import { stat } from "node:fs/promises";
import path from "node:path";
import { isInside, isStrictlyInside, pathExists } from "../util/fs.js";

export async function assertWorkspacePath(workspace: string): Promise<void> {
  if (await pathExists(workspace)) {
    const info = await stat(workspace);
    if (!info.isDirectory()) {
      throw new Error(`Workspace path is not a directory: ${workspace}`);
    }
  }
}

export function assertRepoDestInsideWorkspace(workspace: string, dest: string, name: string): void {
  if (!isStrictlyInside(workspace, dest)) {
    throw new Error(`Repo destination for "${name}" escapes the workspace: ${dest}`);
  }
}

export function assertSafeOutputPath(label: string, target: string, workspace: string, repoDests: string[]): void {
  const resolved = path.resolve(target);
  if (resolved === path.resolve(workspace)) {
    throw new Error(`Refusing to write ${label} onto the workspace itself: ${resolved}`);
  }
  for (const dest of repoDests) {
    if (isInside(dest, resolved)) {
      throw new Error(`Refusing to write ${label} inside synced repo ${dest}`);
    }
  }
}
