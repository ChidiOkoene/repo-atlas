import { readFile } from "node:fs/promises";
import type { AtlasGraph } from "../domain/types.js";
import { isAtlasGraph } from "../graph/build.js";

export async function loadAtlasGraphFile(filePath: string, label: string): Promise<AtlasGraph> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not read ${label} graph ${filePath}: ${message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid ${label} graph JSON in ${filePath}: ${message}`);
  }

  if (!isAtlasGraph(parsed)) {
    throw new Error(
      `Invalid ${label} atlas graph in ${filePath}: expected version 1 with services, edges, datastores, queues, and externals arrays`,
    );
  }
  return parsed;
}
