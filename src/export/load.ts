import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { AtlasGraph } from "../domain/types.js";
import { loadAtlasGraphFile } from "../drift/load.js";
import { pathExists } from "../util/fs.js";
import { collectVaultFiles } from "./paths.js";

export interface ServiceVaultDocs {
  firstWeekGuide: string | null;
  readme: string | null;
}

export interface ExportSource {
  graph: AtlasGraph;
  graphPath: string;
  vaultDir: string | null;
  driftMarkdown: string | null;
  serviceDocs: Record<string, ServiceVaultDocs>;
  protectedPaths: string[];
}

export interface LoadExportOptions {
  vaultDir?: string;
  graphPath?: string;
}

export async function loadExportSource(options: LoadExportOptions): Promise<ExportSource> {
  const vaultDir = options.vaultDir ? path.resolve(options.vaultDir) : undefined;
  if (vaultDir) {
    await assertDirectory(vaultDir, "vault");
  }

  const graphPath = path.resolve(options.graphPath ?? (vaultDir ? path.join(vaultDir, "atlas-graph.json") : ""));
  if (!graphPath) {
    throw new Error("export-html requires a vault directory or --graph <atlas-graph.json>");
  }

  const graph = await loadAtlasGraphFile(graphPath, "export");
  const serviceDocs: Record<string, ServiceVaultDocs> = {};
  let driftMarkdown: string | null = null;
  const protectedPaths = new Set<string>([graphPath]);

  if (vaultDir) {
    for (const file of await collectVaultFiles(vaultDir)) {
      protectedPaths.add(file);
    }
    driftMarkdown = await readOptionalText(path.join(vaultDir, "DRIFT.md"));
    for (const service of graph.services) {
      const folder = service.folderName || service.name;
      const serviceDir = path.join(vaultDir, "services", folder);
      serviceDocs[service.id] = {
        firstWeekGuide: await readOptionalText(path.join(serviceDir, "FIRST-WEEK-GUIDE.md")),
        readme: await readOptionalText(path.join(serviceDir, "README.md")),
      };
    }
  } else {
    for (const service of graph.services) {
      serviceDocs[service.id] = { firstWeekGuide: null, readme: null };
    }
  }

  return {
    graph,
    graphPath,
    vaultDir: vaultDir ?? null,
    driftMarkdown,
    serviceDocs,
    protectedPaths: [...protectedPaths],
  };
}

async function assertDirectory(dir: string, label: string): Promise<void> {
  try {
    const info = await stat(dir);
    if (!info.isDirectory()) {
      throw new Error(`Expected ${label} directory at ${dir}`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Expected ")) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not read ${label} directory ${dir}: ${message}`);
  }
}

async function readOptionalText(filePath: string): Promise<string | null> {
  if (!(await pathExists(filePath))) {
    return null;
  }
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}
