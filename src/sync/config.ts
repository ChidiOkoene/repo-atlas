import { readFile } from "node:fs/promises";
import path from "node:path";
import { asNumber, asRecord, asString, tryParseJson, tryParseYamlDocument } from "../ingest/yaml.js";
import { pathExists } from "../util/fs.js";
import { assertSafeGitArg, assertSafeRepoName, deriveRepoName } from "./names.js";
import { redactUrl } from "./redact.js";
import {
  CONFIG_FILENAMES,
  DEFAULT_CLONE_DEPTH,
  type RepoAtlasConfig,
  type RepoAtlasRepoConfig,
} from "./types.js";

const TOP_LEVEL_KEYS = new Set(["version", "workspace", "vault", "html", "repos", "overrides", "aliases"]);
const REPO_KEYS = new Set(["name", "url", "ref", "depth"]);

export async function resolveConfigPath(explicit: string | undefined, cwd = process.cwd()): Promise<string> {
  if (explicit) {
    const resolved = path.resolve(cwd, explicit);
    if (!(await pathExists(resolved))) {
      throw new Error(`Config file not found: ${resolved}`);
    }
    return resolved;
  }
  for (const name of CONFIG_FILENAMES) {
    const candidate = path.resolve(cwd, name);
    if (await pathExists(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `No config file found. Pass --config <path> or add ${CONFIG_FILENAMES.join(", ")} in the current directory.`,
  );
}

export async function loadRepoAtlasConfig(configPath: string): Promise<RepoAtlasConfig> {
  const abs = path.resolve(configPath);
  let raw: string;
  try {
    raw = await readFile(abs, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not read config ${abs}: ${message}`);
  }

  const ext = path.extname(abs).toLowerCase();
  const parsed = ext === ".json" ? tryParseJson(raw) : tryParseYamlDocument(raw);
  if (parsed.error) {
    throw new Error(`Could not parse config ${abs}: ${parsed.error}`);
  }
  return parseRepoAtlasConfig(parsed.value, abs);
}

export function parseRepoAtlasConfig(value: unknown, configPath: string): RepoAtlasConfig {
  const rec = asRecord(value);
  if (!rec) {
    throw new Error(`Config ${configPath} must be a YAML/JSON object`);
  }
  for (const key of Object.keys(rec)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      throw new Error(`Unknown config key "${key}" in ${configPath}`);
    }
  }

  const version = parseVersion(rec.version, configPath);
  const configDir = path.dirname(path.resolve(configPath));
  const workspace = resolveConfigPathValue(asString(rec.workspace) ?? "workspace", configDir, "workspace");
  const vault = rec.vault === undefined ? undefined : resolveConfigPathValue(requireString(rec.vault, "vault"), configDir, "vault");
  const html = rec.html === undefined ? undefined : resolveConfigPathValue(requireString(rec.html, "html"), configDir, "html");

  if (!Array.isArray(rec.repos) || rec.repos.length === 0) {
    throw new Error(`Config ${configPath} must include a non-empty repos array`);
  }

  const repos: RepoAtlasRepoConfig[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of rec.repos.entries()) {
    const repo = parseRepoEntry(entry, index, configDir, configPath);
    const key = repo.name.toLowerCase();
    if (seen.has(key)) {
      throw new Error(`Duplicate repo name "${repo.name}" in ${configPath}`);
    }
    seen.add(key);
    repos.push(repo);
  }

  const config: RepoAtlasConfig = {
    version,
    workspace,
    repos,
    configPath: path.resolve(configPath),
    configDir,
  };
  if (vault) {
    config.vault = vault;
  }
  if (html) {
    config.html = html;
  }
  return config;
}

function parseVersion(value: unknown, configPath: string): 1 {
  if (value === undefined || value === null) {
    return 1;
  }
  if (value === 1 || value === "1") {
    return 1;
  }
  throw new Error(`Unsupported config version ${JSON.stringify(value)} in ${configPath}; expected 1`);
}

function parseRepoEntry(
  value: unknown,
  index: number,
  configDir: string,
  configPath: string,
): RepoAtlasRepoConfig {
  const rec = asRecord(value);
  if (!rec) {
    throw new Error(`repos[${index}] in ${configPath} must be an object`);
  }
  for (const key of Object.keys(rec)) {
    if (!REPO_KEYS.has(key)) {
      throw new Error(`Unknown repos[${index}] key "${key}" in ${configPath}`);
    }
  }

  const rawUrl = requireString(rec.url, `repos[${index}].url`);
  assertSafeGitArg(rawUrl, `repos[${index}].url`);
  const url = normalizeRepoUrl(rawUrl, configDir);
  assertSafeGitArg(url, `repos[${index}].url`);
  assertAllowedRepoUrl(url, index);

  const derived = rec.name === undefined ? deriveRepoName(url) : requireString(rec.name, `repos[${index}].name`);
  const name = assertSafeRepoName(derived, `repos[${index}].name`);

  const repo: RepoAtlasRepoConfig = {
    name,
    url,
    depth: parseDepth(rec.depth, index),
  };
  if (rec.ref !== undefined) {
    const ref = assertSafeGitArg(requireString(rec.ref, `repos[${index}].ref`), `repos[${index}].ref`);
    repo.ref = ref;
  }
  return repo;
}

function parseDepth(value: unknown, index: number): number {
  if (value === undefined || value === null) {
    return DEFAULT_CLONE_DEPTH;
  }
  const depth = asNumber(value);
  if (depth === undefined || !Number.isInteger(depth) || depth < 0) {
    throw new Error(`repos[${index}].depth must be an integer >= 0`);
  }
  return depth;
}

function requireString(value: unknown, label: string): string {
  const text = asString(value);
  if (!text || !text.trim()) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return text.trim();
}

function resolveConfigPathValue(value: string, configDir: string, label: string): string {
  if (value.includes("\0")) {
    throw new Error(`Invalid ${label} path`);
  }
  return path.resolve(configDir, value);
}

function normalizeRepoUrl(url: string, configDir: string): string {
  if (isRemoteGitUrl(url) || url.startsWith("file://")) {
    return url;
  }
  return path.resolve(configDir, url);
}

export function isRemoteGitUrl(url: string): boolean {
  return /^(https?|ssh|git):\/\//i.test(url) || /^git@[^:]+:.+/i.test(url);
}

export function isLocalGitUrl(url: string): boolean {
  return url.startsWith("file://") || !isRemoteGitUrl(url);
}

function assertAllowedRepoUrl(url: string, index: number): void {
  const lowered = url.toLowerCase();
  if (lowered.startsWith("ext::") || /^[a-z][a-z0-9+.-]*::/i.test(url)) {
    throw new Error(`repos[${index}].url uses a disallowed git transport: ${redactUrl(url)}`);
  }
  if (isRemoteGitUrl(url) || url.startsWith("file://")) {
    return;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    throw new Error(`repos[${index}].url must be an https://, ssh://, git@, or local git path`);
  }
}

export function localPathFromUrl(url: string): string | undefined {
  if (url.startsWith("file://")) {
    try {
      return path.resolve(new URL(url).pathname);
    } catch {
      return undefined;
    }
  }
  if (!isRemoteGitUrl(url)) {
    return path.resolve(url);
  }
  return undefined;
}
