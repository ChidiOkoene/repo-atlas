import path from "node:path";
import type {
  DiscoveredRepo,
  Language,
  PackageManager,
  PythonInstall,
  TestEvidenceMode,
  WorkspaceConfig,
} from "../domain/types.js";
import { warning, type IngestWarning } from "../domain/warnings.js";
import { languageFromManifest, refineJsLanguage } from "../util/classify.js";
import { isInside, listDirEntries, pathExists, readText } from "../util/fs.js";
import { readWorkspaceAliases, readWorkspaceOverrides } from "./overrides.js";
import { asRecord, asStringArray, tryParseJson, tryParseYamlDocument } from "./yaml.js";

const MANIFESTS = [
  "package.json",
  "pyproject.toml",
  "go.mod",
  "requirements.txt",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "Cargo.toml",
  "Dockerfile",
  "dbt_project.yml",
  "dbt_project.yaml",
  "app.json",
  "app.config.js",
  "app.config.ts",
  "pubspec.yaml",
  "Podfile",
  "settings.gradle",
  "AndroidManifest.xml",
] as const;

const DOTNET_MANIFEST = /\.(?:sln|csproj)$/i;

const MOBILE_ROOT_FILES = [
  "app.json",
  "app.config.js",
  "app.config.ts",
  "pubspec.yaml",
  "Podfile",
  "settings.gradle",
  "AndroidManifest.xml",
] as const;

const TEST_EVIDENCE_MODES = new Set<TestEvidenceMode>(["exclude", "downweight", "include"]);

const INFRA_DIRS = new Set(["k8s", "kubernetes", "manifests", "deploy", "infra"]);
const MONOREPO_PARENTS = ["apps", "packages", "services"];

export interface DiscoverResult {
  repos: DiscoveredRepo[];
  warnings: IngestWarning[];
}

export async function readWorkspaceConfig(
  workspace: string,
  warnings: IngestWarning[],
): Promise<WorkspaceConfig> {
  const overrides = await readWorkspaceOverrides(workspace, warnings);
  const aliases = await readWorkspaceAliases(workspace, warnings);
  const config: WorkspaceConfig = {};
  if (overrides) {
    config.overrides = overrides;
  }
  if (aliases) {
    config.aliases = aliases;
  }

  const configPath = path.join(workspace, "atlas.config.json");
  if (!(await pathExists(configPath))) {
    return config;
  }
  const raw = await readText(configPath);
  const parsed = tryParseJson(raw);
  if (parsed.error) {
    warnings.push(warning("config-parse", `Could not parse atlas.config.json: ${parsed.error}`, "atlas.config.json"));
    return config;
  }
  const rec = asRecord(parsed.value);
  if (!rec) {
    warnings.push(warning("config-parse", "atlas.config.json must be a JSON object", "atlas.config.json"));
    return config;
  }
  if (typeof rec.firm === "string") {
    config.firm = rec.firm;
  }
  if (typeof rec.testEvidence === "string" && TEST_EVIDENCE_MODES.has(rec.testEvidence as TestEvidenceMode)) {
    config.testEvidence = rec.testEvidence as TestEvidenceMode;
  } else if (rec.testEvidence !== undefined) {
    warnings.push(
      warning("config-parse", "atlas.config.json testEvidence must be exclude, downweight, or include", "atlas.config.json"),
    );
  }
  if (typeof rec.maxFileBytes === "number" && Number.isFinite(rec.maxFileBytes) && rec.maxFileBytes > 0) {
    config.maxFileBytes = rec.maxFileBytes;
  }
  const dbt = asRecord(rec.dbt);
  if (dbt && typeof dbt.includeGenerated === "boolean") {
    config.dbt = { includeGenerated: dbt.includeGenerated };
  } else if (rec.dbt !== undefined && !dbt) {
    warnings.push(warning("config-parse", "atlas.config.json dbt must be an object", "atlas.config.json"));
  }
  if (typeof rec.includeTooling === "boolean") {
    config.includeTooling = rec.includeTooling;
  } else if (rec.includeTooling !== undefined) {
    warnings.push(warning("config-parse", "atlas.config.json includeTooling must be a boolean", "atlas.config.json"));
  }
  return config;
}

export async function discoverRepos(workspace: string): Promise<DiscoverResult> {
  const warnings: IngestWarning[] = [];
  const repos: DiscoveredRepo[] = [];
  const seen = new Set<string>();

  const rootManifest = await findManifest(workspace);
  const monorepo = await detectMonorepo(workspace);
  if (monorepo) {
    for (const rel of monorepo.packageDirs) {
      await addRepo(workspace, rel, repos, seen, warnings);
    }
  }

  if (!monorepo && (await isGitRepo(workspace)) && !(await hasGitRepoChildren(workspace))) {
    const units = await findPolyglotServiceUnits(workspace);
    if (units.length >= 2) {
      for (const rel of units) {
        await addRepo(workspace, rel, repos, seen, warnings);
      }
      return { repos, warnings };
    }
    await addRepo(workspace, ".", repos, seen, warnings, { allowMissingManifest: true });
    return { repos, warnings };
  }

  const entries = await listDirEntries(workspace);
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".") || !entry.isDirectory) {
      continue;
    }
    if (INFRA_DIRS.has(entry.name)) {
      continue;
    }
    if (monorepo && MONOREPO_PARENTS.includes(entry.name)) {
      continue;
    }
    const absPath = path.join(workspace, entry.name);
    const manifest = await findManifest(absPath);
    if (manifest) {
      await addRepo(workspace, entry.name, repos, seen, warnings);
      continue;
    }
    const nested = await findNestedRepo(absPath);
    if (nested) {
      await addRepo(workspace, path.posix.join(entry.name, nested), repos, seen, warnings);
      continue;
    }
    if (!seen.has(entry.name)) {
      warnings.push(warning("skipped-folder", `Skipped folder with no recognized service manifest: ${entry.name}`));
    }
  }

  if (!monorepo && repos.length === 0 && (rootManifest || (await findNestedManifest(workspace)))) {
    await addRepo(workspace, ".", repos, seen, warnings, { allowMissingManifest: true });
  }

  if (repos.length === 0 && (await looksLikeAirflowProject(workspace))) {
    await addRepo(workspace, ".", repos, seen, warnings, { allowMissingManifest: true });
  }

  return { repos, warnings };
}

async function addRepo(
  workspace: string,
  relPath: string,
  repos: DiscoveredRepo[],
  seen: Set<string>,
  warnings: IngestWarning[],
  options: { allowMissingManifest?: boolean } = {},
): Promise<void> {
  const normalized = relPath === "." ? "." : relPath.split(path.sep).join("/");
  if (seen.has(normalized)) {
    return;
  }
  const absPath = path.resolve(workspace, normalized);
  const manifest = (await findManifestShallow(absPath)) ?? (await findNestedManifestEntry(absPath));
  if (!manifest && !options.allowMissingManifest) {
    return;
  }
  const language = manifest ? await detectLanguage(absPath, manifest.file) : "unknown";
  const name = manifest
    ? await readRepoName(absPath, manifest.file, path.basename(absPath === workspace ? workspace : absPath))
    : path.basename(absPath);
  const packageMeta = await readPackageMeta(absPath, workspace);
  const pythonInstall = language === "python" ? await detectPythonInstall(absPath) : undefined;
  const id = normalized === "." ? path.basename(workspace) : normalized;
  const repo: DiscoveredRepo = {
    id,
    name,
    absPath,
    relPath: normalized === "." ? "." : normalized,
    language,
  };
  if (packageMeta.packageManager) {
    repo.packageManager = packageMeta.packageManager;
  }
  if (packageMeta.scripts) {
    repo.scripts = packageMeta.scripts;
  }
  if (pythonInstall) {
    repo.pythonInstall = pythonInstall;
  }
  if (await detectMobileApp(absPath)) {
    repo.mobile = true;
  }
  repos.push(repo);
  seen.add(normalized);
  if (manifest?.nested) {
    warnings.push(
      warning("nested-manifest", `Discovered nested manifest ${manifest.file} under ${normalized}`, normalized),
    );
  }
}

const SERVICE_UNIT_PARENTS = ["", "src", "apps", "services", "packages", "cmd"];
const SKIP_SERVICE_DIRS = new Set([
  ...INFRA_DIRS,
  "node_modules",
  "dist",
  "build",
  "coverage",
  "docs",
  "doc",
  "tests",
  "test",
  "scripts",
  "script",
  "vendor",
  "target",
  "protos",
  "proto",
  "release",
  "helm",
  "charts",
  "helm-chart",
  "examples",
  "example",
  ".git",
]);

async function findPolyglotServiceUnits(workspace: string): Promise<string[]> {
  const units: string[] = [];
  const seen = new Set<string>();
  for (const parent of SERVICE_UNIT_PARENTS) {
    const absParent = parent ? path.join(workspace, parent) : workspace;
    if (!(await pathExists(absParent))) {
      continue;
    }
    let entries: Array<{ name: string; isDirectory: boolean }>;
    try {
      entries = await listDirEntries(absParent);
    } catch {
      continue;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory || entry.name.startsWith(".") || SKIP_SERVICE_DIRS.has(entry.name)) {
        continue;
      }
      const rel = parent ? path.posix.join(parent, entry.name) : entry.name;
      if (seen.has(rel)) {
        continue;
      }
      if ((await findManifest(path.join(workspace, rel))) || (await findNestedManifest(path.join(workspace, rel)))) {
        units.push(rel);
        seen.add(rel);
      }
    }
  }
  return units.filter((unit) => !units.some((other) => other !== unit && other.startsWith(`${unit}/`)));
}

async function detectMonorepo(
  workspace: string,
): Promise<{ packageDirs: string[] } | undefined> {
  const globs: string[] = [];
  const pnpmPath = path.join(workspace, "pnpm-workspace.yaml");
  if (await pathExists(pnpmPath)) {
    const parsed = tryParseYamlDocument(await readText(pnpmPath));
    const rec = asRecord(parsed.value);
    globs.push(...(rec ? asStringArray(rec.packages) : []));
  }
  const packageJsonPath = path.join(workspace, "package.json");
  if (await pathExists(packageJsonPath)) {
    const parsed = tryParseJson(await readText(packageJsonPath));
    const rec = asRecord(parsed.value);
    if (rec && "workspaces" in rec) {
      if (Array.isArray(rec.workspaces)) {
        globs.push(...asStringArray(rec.workspaces));
      } else {
        const workspaces = asRecord(rec.workspaces);
        if (workspaces) {
          globs.push(...asStringArray(workspaces.packages));
        }
      }
    }
  }
  const turbo = await pathExists(path.join(workspace, "turbo.json"));
  if (globs.length === 0 && turbo) {
    globs.push("apps/*", "packages/*", "services/*");
  }
  if (globs.length === 0) {
    return undefined;
  }
  const packageDirs: string[] = [];
  for (const glob of globs) {
    packageDirs.push(...(await expandWorkspaceGlob(workspace, glob)));
  }
  return { packageDirs: [...new Set(packageDirs)].sort() };
}

async function expandWorkspaceGlob(workspace: string, glob: string): Promise<string[]> {
  const cleaned = glob.replace(/^\.\//, "");
  if (cleaned.endsWith("/*")) {
    const parent = cleaned.slice(0, -2);
    const absParent = path.join(workspace, parent);
    if (!(await pathExists(absParent))) {
      return [];
    }
    const entries = await listDirEntries(absParent);
    const dirs: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory || entry.name.startsWith(".")) {
        continue;
      }
      const rel = path.posix.join(parent, entry.name);
      if (await findManifest(path.join(workspace, rel))) {
        dirs.push(rel);
      }
    }
    return dirs;
  }
  if (await findManifest(path.join(workspace, cleaned))) {
    return [cleaned];
  }
  return [];
}

async function findNestedRepo(dir: string): Promise<string | undefined> {
  const entries = await listDirEntries(dir);
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory || entry.name.startsWith(".")) {
      continue;
    }
    if (await findManifest(path.join(dir, entry.name))) {
      return entry.name;
    }
  }
  return undefined;
}

async function findManifest(repoPath: string): Promise<string | undefined> {
  for (const manifest of MANIFESTS) {
    if (await pathExists(path.join(repoPath, manifest))) {
      return manifest;
    }
  }
  let entries: Array<{ name: string; isDirectory: boolean }>;
  try {
    entries = await listDirEntries(repoPath);
  } catch {
    return undefined;
  }
  const variant = entries
    .filter((entry) => !entry.isDirectory)
    .map((entry) => entry.name)
    .sort()
    .find(
      (name) =>
        /^requirements-.+\.txt$/i.test(name) || /^Dockerfile\..+/i.test(name) || DOTNET_MANIFEST.test(name),
    );
  return variant;
}

async function looksLikeAirflowProject(workspace: string): Promise<boolean> {
  let entries: Array<{ name: string; isDirectory: boolean }>;
  try {
    entries = await listDirEntries(workspace);
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isDirectory || !entry.name.endsWith(".py")) {
      continue;
    }
    const text = await readText(path.join(workspace, entry.name));
    if (/\bfrom\s+airflow\b/.test(text) || /\bDAG\s*\(/.test(text) || /@dag\b/.test(text)) {
      return true;
    }
  }
  return false;
}

async function findManifestShallow(
  repoPath: string,
): Promise<{ file: string; nested: boolean } | undefined> {
  const direct = await findManifest(repoPath);
  if (direct) {
    return { file: direct, nested: false };
  }
  const nested = await findNestedRepo(repoPath);
  if (!nested) {
    return undefined;
  }
  const file = await findManifest(path.join(repoPath, nested));
  return file ? { file, nested: true } : undefined;
}

async function findNestedManifest(repoPath: string): Promise<boolean> {
  return (await findNestedManifestEntry(repoPath)) !== undefined;
}

async function findNestedManifestEntry(
  repoPath: string,
): Promise<{ file: string; nested: boolean } | undefined> {
  const nested = await findNestedRepo(repoPath);
  if (nested) {
    const file = await findManifest(path.join(repoPath, nested));
    if (file) {
      return { file, nested: true };
    }
  }
  const entries = await listDirEntries(repoPath);
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory || entry.name.startsWith(".")) {
      continue;
    }
    const child = path.join(repoPath, entry.name);
    const file = await findManifest(child);
    if (file) {
      return { file, nested: true };
    }
    const deeper = await findNestedRepo(child);
    if (deeper) {
      const nestedFile = await findManifest(path.join(child, deeper));
      if (nestedFile) {
        return { file: nestedFile, nested: true };
      }
    }
  }
  return undefined;
}

async function isGitRepo(dir: string): Promise<boolean> {
  return pathExists(path.join(dir, ".git"));
}

async function hasGitRepoChildren(dir: string): Promise<boolean> {
  const entries = await listDirEntries(dir);
  for (const entry of entries) {
    if (!entry.isDirectory || entry.name.startsWith(".")) {
      continue;
    }
    if (await isGitRepo(path.join(dir, entry.name))) {
      return true;
    }
  }
  return false;
}

async function detectLanguage(
  repoPath: string,
  manifest: string,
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

async function readPackageMeta(
  repoPath: string,
  workspace: string,
): Promise<{ packageManager?: PackageManager; scripts?: Record<string, string> }> {
  const result: { packageManager?: PackageManager; scripts?: Record<string, string> } = {};
  const detected = await detectPackageManager(repoPath, workspace);
  if (detected) {
    result.packageManager = detected;
  } else if (await pathExists(path.join(repoPath, "package.json"))) {
    result.packageManager = "npm";
  }

  const packageJsonPath = path.join(repoPath, "package.json");
  if (await pathExists(packageJsonPath)) {
    const parsed = tryParseJson(await readText(packageJsonPath));
    const rec = asRecord(parsed.value);
    const scripts = rec ? asRecord(rec.scripts) : undefined;
    if (scripts) {
      const mapped: Record<string, string> = {};
      for (const [key, value] of Object.entries(scripts)) {
        if (typeof value === "string") {
          mapped[key] = value;
        }
      }
      result.scripts = mapped;
    }
  }
  return result;
}

async function detectPackageManager(repoPath: string, workspace: string): Promise<PackageManager | undefined> {
  const workspaceRoot = path.resolve(workspace);
  let current = path.resolve(repoPath);
  while (true) {
    const manager = await lockfileManager(current);
    if (manager) {
      return manager;
    }
    if (current === workspaceRoot) {
      return undefined;
    }
    const parent = path.dirname(current);
    if (parent === current || (!isInside(workspaceRoot, parent) && parent !== workspaceRoot)) {
      return undefined;
    }
    current = parent;
  }
}

async function lockfileManager(dir: string): Promise<PackageManager | undefined> {
  if (await pathExists(path.join(dir, "pnpm-lock.yaml"))) {
    return "pnpm";
  }
  if (await pathExists(path.join(dir, "yarn.lock"))) {
    return "yarn";
  }
  if ((await pathExists(path.join(dir, "bun.lockb"))) || (await pathExists(path.join(dir, "bun.lock")))) {
    return "bun";
  }
  if (await pathExists(path.join(dir, "package-lock.json"))) {
    return "npm";
  }
  return undefined;
}

async function detectPythonInstall(repoPath: string): Promise<PythonInstall> {
  if ((await pathExists(path.join(repoPath, "pyproject.toml"))) || (await pathExists(path.join(repoPath, "setup.py")))) {
    return "editable";
  }
  if (await pathExists(path.join(repoPath, "requirements.txt"))) {
    return "requirements";
  }
  try {
    const entries = await listDirEntries(repoPath);
    if (entries.some((entry) => !entry.isDirectory && /^requirements-.+\.txt$/i.test(entry.name))) {
      return "requirements";
    }
  } catch {
    return "editable";
  }
  return "editable";
}

async function readRepoName(
  repoPath: string,
  manifest: string,
  fallback: string,
): Promise<string> {
  const manifestPath = path.join(repoPath, manifest);
  if (!(await pathExists(manifestPath))) {
    return fallback;
  }
  const text = await readText(manifestPath);
  if (/^requirements-.+\.txt$/i.test(manifest) || /^Dockerfile\..+/i.test(manifest)) {
    return fallback;
  }
  switch (manifest) {
    case "package.json": {
      const parsed = tryParseJson(text);
      const rec = asRecord(parsed.value);
      const name = rec && typeof rec.name === "string" ? rec.name : undefined;
      return name && name.length > 0 ? name : fallback;
    }
    case "pyproject.toml":
    case "Cargo.toml": {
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
    case "pom.xml": {
      const match = text.match(/<artifactId>([^<]+)<\/artifactId>/);
      return match?.[1] ?? fallback;
    }
    case "build.gradle":
    case "build.gradle.kts":
    case "requirements.txt":
    case "Dockerfile":
    case "dbt_project.yml":
    case "dbt_project.yaml":
    case "app.json":
    case "app.config.js":
    case "app.config.ts":
    case "Podfile":
    case "settings.gradle":
    case "AndroidManifest.xml":
      return fallback;
    case "pubspec.yaml": {
      const match = text.match(/^\s*name:\s*["']?([A-Za-z0-9_]+)["']?/m);
      return match?.[1] ?? fallback;
    }
    default:
      return fallback;
  }
}

async function detectMobileApp(repoPath: string): Promise<boolean> {
  for (const name of MOBILE_ROOT_FILES) {
    if (await pathExists(path.join(repoPath, name))) {
      return true;
    }
  }
  if (await pathExists(path.join(repoPath, "android", "app", "src", "main", "AndroidManifest.xml"))) {
    return true;
  }
  const packageJsonPath = path.join(repoPath, "package.json");
  if (await pathExists(packageJsonPath)) {
    const text = await readText(packageJsonPath);
    if (/"react-native"\s*:/.test(text) || /"expo"\s*:/.test(text)) {
      return true;
    }
  }
  return false;
}
