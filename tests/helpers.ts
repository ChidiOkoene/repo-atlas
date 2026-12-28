import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AtlasGraph } from "../src/domain/types.js";
import { buildGraph } from "../src/graph/build.js";
import { ingestWorkspace } from "../src/ingest/pipeline.js";
import { writeVault } from "../src/vault/render.js";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const fixtureWorkspace = path.join(repoRoot, "examples", "harbor-market");

export async function ingestFixture(): Promise<{ graph: AtlasGraph; vaultDir: string }> {
  return ingestWorkspaceFixture(fixtureWorkspace);
}

export async function ingestWorkspaceFixture(workspace: string): Promise<{ graph: AtlasGraph; vaultDir: string }> {
  const inventory = await ingestWorkspace(workspace);
  const graph = buildGraph(inventory);
  const vaultDir = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-"));
  await writeVault(graph, vaultDir);
  return { graph, vaultDir };
}

export async function readVaultFile(vaultDir: string, relPath: string): Promise<string> {
  return readFile(path.join(vaultDir, relPath), "utf8");
}
