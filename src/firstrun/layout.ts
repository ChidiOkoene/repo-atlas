import path from "node:path";
import { discoverRepos } from "../ingest/discover.js";
import { listDirEntries, pathExists } from "../util/fs.js";

export type WorkspaceLayout = "single-repo" | "monorepo" | "multi-repo" | "github";

export interface LayoutDetection {
  layout: WorkspaceLayout;
  workspace: string;
  serviceCount: number;
  services: string[];
}

export async function detectLayout(workspaceInput: string): Promise<LayoutDetection> {
  const workspace = path.resolve(workspaceInput);
  if (!(await pathExists(workspace))) {
    throw new Error(`Workspace not found: ${workspace}`);
  }

  const gitChildren = await countGitChildren(workspace);
  const discovered = await discoverRepos(workspace);
  const services = discovered.repos.map((repo) => repo.relPath);

  if (gitChildren > 0) {
    return { layout: "multi-repo", workspace, serviceCount: discovered.repos.length, services };
  }
  if (discovered.repos.length >= 2 || discovered.repos.some((repo) => repo.relPath !== ".")) {
    return { layout: "monorepo", workspace, serviceCount: discovered.repos.length, services };
  }
  return { layout: "single-repo", workspace, serviceCount: discovered.repos.length, services };
}

async function countGitChildren(dir: string): Promise<number> {
  let entries: Array<{ name: string; isDirectory: boolean }>;
  try {
    entries = await listDirEntries(dir);
  } catch {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (!entry.isDirectory || entry.name.startsWith(".")) {
      continue;
    }
    if (await pathExists(path.join(dir, entry.name, ".git"))) {
      count += 1;
    }
  }
  return count;
}
