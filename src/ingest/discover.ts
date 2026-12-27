import path from "node:path";
import type { DiscoveredRepo, Language, WorkspaceConfig } from "../domain/types.js";
import { languageFromManifest, refineJsLanguage } from "../util/classify.js";
import { listDir, pathExists, readText } from "../util/fs.js";

const MANIFESTS = ["package.json", "pyproject.toml", "go.mod", "requirements.txt", "Dockerfile"] as const;

export async function readWorkspaceConfig(workspace: string): Promise<WorkspaceConfig> {
  const configPath = path.join(workspace, "atlas.config.json");
  if (!(await pathExists(configPath))) {
    return {};
  }
  const raw = await readText(configPath);
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) {
    return {};
  }
  const firm = "firm" in parsed && typeof parsed.firm === "string" ? parsed.firm : undefined;
  return firm ? { firm } : {};
}

export async function discoverRepos(workspace: string): Promise<DiscoveredRepo[]> {
  const entries = await listDir(workspace);
  const repos: DiscoveredRepo[] = [];

  for (const entry of entries.sort()) {
    if (entry.startsWith(".")) {
      continue;
    }
    const absPath = path.join(workspace, entry);
    const manifest = await findManifest(absPath);
    if (!manifest) {
      continue;
    }
    const language = await detectLanguage(absPath, manifest);
    const name = await readRepoName(absPath, manifest, entry);
    repos.push({
      id: entry,
      name,
      absPath,
      relPath: entry,
      language,
    });
  }

  return repos;
}

async function findManifest(repoPath: string): Promise<(typeof MANIFESTS)[number] | undefined> {
  for (const manifest of MANIFESTS) {
    if (await pathExists(path.join(repoPath, manifest))) {
      return manifest;
    }
  }
  return undefined;
}

async function detectLanguage(
  repoPath: string,
  manifest: (typeof MANIFESTS)[number],
): Promise<Language> {
  const base = languageFromManifest(manifest);
  if (base !== "javascript") {
    return base;
  }
  const packageJsonPath = path.join(repoPath, "package.json");
  if (!(await pathExists(packageJsonPath))) {
    return (await pathExists(path.join(repoPath, "tsconfig.json"))) ? "typescript" : "javascript";
  }
  const text = await readText(packageJsonPath);
  const hasTs = await pathExists(path.join(repoPath, "tsconfig.json"));
  return refineJsLanguage(hasTs, text);
}

async function readRepoName(
  repoPath: string,
  manifest: (typeof MANIFESTS)[number],
  fallback: string,
): Promise<string> {
  const manifestPath = path.join(repoPath, manifest);
  if (!(await pathExists(manifestPath))) {
    return fallback;
  }
  const text = await readText(manifestPath);
  switch (manifest) {
    case "package.json": {
      try {
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed === "object" && parsed !== null && "name" in parsed) {
          const name = parsed.name;
          if (typeof name === "string" && name.length > 0) {
            return name;
          }
        }
      } catch {
        return fallback;
      }
      return fallback;
    }
    case "pyproject.toml": {
      const match = text.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
      return match?.[1] ?? fallback;
    }
    case "go.mod": {
      const match = text.match(/^module\s+(\S+)/m);
      const modulePath = match?.[1];
      if (!modulePath) {
        return fallback;
      }
      const parts = modulePath.split("/");
      return parts[parts.length - 1] ?? fallback;
    }
    case "requirements.txt":
    case "Dockerfile":
      return fallback;
    default: {
      const exhaustive: never = manifest;
      return exhaustive;
    }
  }
}
