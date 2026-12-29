import { stat } from "node:fs/promises";
import path from "node:path";
import type { RawCall } from "../domain/types.js";
import { warning, type IngestWarning } from "../domain/warnings.js";
import { LineIndex, isInside, readText, readTextIfSource, relativePosix, walkFiles } from "../util/fs.js";
import { asRecord, asString, tryParseYamlDocument } from "./yaml.js";

const DBT_YAML_MAX_BYTES = 5 * 1024 * 1024;
const GENERATED_CATALOG = /(?:^|\/)catalog\/[^/]+\.generated\.ya?ml$/i;

const WRITE_PATTERNS: Array<{ regex: RegExp; resourceGroup?: number }> = [
  { regex: /\bINSERT\s+INTO\s+([A-Za-z0-9_."`]+)/gi, resourceGroup: 1 },
  { regex: /\bUPDATE\s+([A-Za-z0-9_."`]+)/gi, resourceGroup: 1 },
  { regex: /\bDELETE\s+FROM\s+([A-Za-z0-9_."`]+)/gi, resourceGroup: 1 },
  { regex: /\bMERGE\s+INTO\s+([A-Za-z0-9_."`]+)/gi, resourceGroup: 1 },
  { regex: /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."`]+)/gi, resourceGroup: 1 },
  { regex: /\.(?:insert(?:One|Many)?|update(?:One|Many)?|replaceOne|upsert|delete(?:One|Many)?)\s*\(/g },
  { regex: /\.(?:setex|hset|lpush|rpush|sadd)\s*\(/g },
  { regex: /\b(?:redis|cache|client)\.set\s*\(/g },
  { regex: /\.(?:upsert|upload_points|upload_collection)\s*\(/g },
  { regex: /\b(?:load_table_from_|insert_rows|create_table)\w*\s*\(/gi },
];

const READ_PATTERNS: Array<{ regex: RegExp; resourceGroup?: number }> = [
  { regex: /\bSELECT\b[\s\S]{0,200}?\bFROM\s+([A-Za-z0-9_."`]+)/gi, resourceGroup: 1 },
  { regex: /\.(?:find(?:One|Many)?|find_one|aggregate|hget|smembers|lrange)\s*\(/g },
  { regex: /\b(?:redis|cache)\.get\s*\(/g },
  { regex: /\.(?:search|retrieve|scroll|query_points|recommend)\s*\(/g },
  { regex: /\.(?:list_rows|get_table)\s*\(/g },
];

const RESOURCE_HINTS: RegExp[] = [
  /\bcollection(?:_name)?\s*[:=]\s*["']([^"']+)["']/gi,
  /\btable(?:_name|Id|_id)?\s*[:=]\s*["']([^"']+)["']/gi,
  /\bbucket(?:_name)?\s*[:=]\s*["']([^"']+)["']/gi,
  /\bdataset(?:Id|_id)?\s*[:=]\s*["']([^"']+)["']/gi,
];

export interface DataflowExtractResult {
  calls: RawCall[];
  warnings: IngestWarning[];
}

export function tagDatastoreAccess(
  serviceId: string,
  file: string,
  text: string,
  lines: LineIndex,
  dbCalls: RawCall[],
): RawCall[] {
  if (dbCalls.length === 0) {
    return [];
  }
  const fallbackHint = dbCalls[0]?.targetHint ?? "datastore";
  const fallbackResource = firstResourceHint(text);
  const tagged: RawCall[] = [];

  for (const pattern of WRITE_PATTERNS) {
    collectAccess(tagged, serviceId, file, text, lines, pattern, "write", fallbackHint, fallbackResource);
  }
  for (const pattern of READ_PATTERNS) {
    collectAccess(tagged, serviceId, file, text, lines, pattern, "read", fallbackHint, fallbackResource);
  }
  return tagged;
}

export interface DbtExtractOptions {
  includeGenerated?: boolean;
}

export async function extractDbtCalls(
  workspace: string,
  serviceId: string,
  repoAbsPath: string,
  options: DbtExtractOptions = {},
): Promise<DataflowExtractResult> {
  const files = await walkFiles(repoAbsPath);
  const calls: RawCall[] = [];
  const warnings: IngestWarning[] = [];
  const isDbt = files.some((file) => path.basename(file) === "dbt_project.yml" || path.basename(file) === "dbt_project.yaml");
  if (!isDbt && !files.some((file) => /(?:^|\/)(?:models|sources)\//.test(relativePosix(repoAbsPath, file)))) {
    const hasSqlModel = files.some((file) => file.endsWith(".sql") && /(?:^|\/)models\//.test(file));
    if (!hasSqlModel) {
      return { calls, warnings };
    }
  }

  const includeGenerated = options.includeGenerated === true;
  const targetHint = await resolveDbtTargetHint(workspace, repoAbsPath, files, warnings);

  for (const file of files) {
    const rel = relativePosix(workspace, file);
    const repoRel = relativePosix(repoAbsPath, file);
    const base = path.basename(file).toLowerCase();
    try {
      if (base.endsWith(".yml") || base.endsWith(".yaml")) {
        const skipped = await maybeSkipGeneratedDbtYaml(file, rel, repoRel, includeGenerated, warnings);
        if (skipped) {
          continue;
        }
        const text = await readTextIfSource(file);
        if (text === undefined) {
          continue;
        }
        calls.push(...extractDbtYaml(serviceId, rel, text, targetHint));
      } else if (base.endsWith(".sql")) {
        if (!includeGenerated && isGeneratedDbtPath(repoRel)) {
          const size = (await stat(file)).size;
          warnings.push(warning("dbt-skip-generated", `Skipped generated dbt file ${rel} (${size} bytes)`, rel));
          continue;
        }
        const text = await readTextIfSource(file);
        if (text === undefined) {
          continue;
        }
        calls.push(...extractDbtSql(serviceId, rel, text, file, targetHint));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(warning("dbt-parse", `Could not read dbt file: ${message}`, rel));
    }
  }
  return { calls, warnings };
}

export async function extractWorkflowCalls(
  workspace: string,
  repos: Array<{ id: string; absPath: string }>,
): Promise<DataflowExtractResult> {
  const files = await walkFiles(workspace);
  const calls: RawCall[] = [];
  const warnings: IngestWarning[] = [];

  for (const file of files) {
    const base = path.basename(file).toLowerCase();
    if (!base.endsWith(".yml") && !base.endsWith(".yaml")) {
      continue;
    }
    const rel = relativePosix(workspace, file);
    if (/(^|\/)(k8s|kubernetes|manifests|deploy)\//.test(rel) || /compose/.test(base)) {
      continue;
    }
    try {
      const text = await readTextIfSource(file);
      if (text === undefined || !looksLikeWorkflow(text, base)) {
        continue;
      }
      const owner = ownerServiceId(workspace, file, repos) ?? workflowServiceId(base);
      calls.push(...extractWorkflowYaml(owner, rel, text));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(warning("workflow-parse", `Could not read workflow file: ${message}`, rel));
    }
  }
  return { calls, warnings };
}

function collectAccess(
  calls: RawCall[],
  serviceId: string,
  file: string,
  text: string,
  lines: LineIndex,
  pattern: { regex: RegExp; resourceGroup?: number },
  access: "read" | "write",
  fallbackHint: string,
  fallbackResource: string | undefined,
): void {
  pattern.regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.regex.exec(text)) !== null) {
    const resource = cleanResource(pattern.resourceGroup ? match[pattern.resourceGroup] : undefined) ?? fallbackResource;
    const line = lines.lineAt(match.index);
    const call: RawCall = {
      fromServiceId: serviceId,
      protocol: "db",
      targetHint: fallbackHint,
      access,
      confidence: resource ? 0.9 : 0.6,
      contract: `${access}:${resource ?? fallbackHint}`,
      evidence: {
        file,
        line,
        snippet: lines.snippet(line).trim().slice(0, 240),
        extractor: access === "write" ? "source-data-write" : "source-data-read",
      },
    };
    if (resource) {
      call.resource = resource;
    }
    calls.push(call);
    if (match[0].length === 0) {
      pattern.regex.lastIndex += 1;
    }
  }
}

function firstResourceHint(text: string): string | undefined {
  for (const pattern of RESOURCE_HINTS) {
    pattern.lastIndex = 0;
    const match = pattern.exec(text);
    const value = cleanResource(match?.[1]);
    if (value) {
      return value;
    }
  }
  return undefined;
}

function extractDbtYaml(serviceId: string, file: string, text: string, targetHint: string): RawCall[] {
  const lineMap = indexDbtTableLines(text);
  if (text.length > 512_000) {
    return extractDbtYamlFromLines(serviceId, file, text, targetHint, lineMap);
  }
  const parsed = tryParseYamlDocument(text);
  const rec = asRecord(parsed.value);
  if (!rec) {
    return extractDbtYamlFromLines(serviceId, file, text, targetHint, lineMap);
  }
  const lines = new LineIndex(text);
  const calls: RawCall[] = [];
  const sources = Array.isArray(rec.sources) ? rec.sources : [];
  for (const source of sources) {
    const sourceRec = asRecord(source);
    const tables = sourceRec && Array.isArray(sourceRec.tables) ? sourceRec.tables : [];
    const sourceName = sourceRec ? asString(sourceRec.name) : undefined;
    for (const table of tables) {
      const tableRec = asRecord(table);
      const tableName = tableRec ? asString(tableRec.name) : asString(table);
      if (!tableName) {
        continue;
      }
      const resource = sourceName ? `${sourceName}.${tableName}` : tableName;
      const line = lineMap.get(tableName) ?? lineMap.get(resource) ?? 1;
      calls.push(dbtCall(serviceId, file, lines, line, "read", resource, "dbt-source", targetHint));
    }
  }
  return calls;
}

function extractDbtYamlFromLines(
  serviceId: string,
  file: string,
  text: string,
  targetHint: string,
  lineMap: Map<string, number>,
): RawCall[] {
  const lines = new LineIndex(text);
  const calls: RawCall[] = [];
  let sourceName: string | undefined;
  let inSources = false;
  const rawLines = text.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i] ?? "";
    if (/^sources:\s*$/.test(line)) {
      inSources = true;
      continue;
    }
    if (inSources && /^[A-Za-z0-9_]/.test(line) && !line.startsWith(" ")) {
      inSources = false;
    }
    if (!inSources) {
      continue;
    }
    const sourceMatch = line.match(/^\s{2}-\s+name:\s*["']?([A-Za-z0-9_]+)["']?\s*$/);
    if (sourceMatch?.[1]) {
      sourceName = sourceMatch[1];
      continue;
    }
    const tableMatch = line.match(/^\s{4,}-\s+name:\s*["']?([A-Za-z0-9_]+)["']?\s*$/);
    const tableName = tableMatch?.[1];
    if (!tableName) {
      continue;
    }
    const resource = sourceName ? `${sourceName}.${tableName}` : tableName;
    calls.push(dbtCall(serviceId, file, lines, lineMap.get(tableName) ?? i + 1, "read", resource, "dbt-source", targetHint));
  }
  return calls;
}

function indexDbtTableLines(text: string): Map<string, number> {
  const map = new Map<string, number>();
  const rawLines = text.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i += 1) {
    const match = (rawLines[i] ?? "").match(/^\s*-\s+name:\s*["']?([A-Za-z0-9_.-]+)["']?\s*$/);
    const name = match?.[1];
    if (name && !map.has(name)) {
      map.set(name, i + 1);
    }
  }
  return map;
}

function extractDbtSql(serviceId: string, file: string, text: string, absPath: string, targetHint: string): RawCall[] {
  const lines = new LineIndex(text);
  const calls: RawCall[] = [];
  const modelName = path.basename(absPath, path.extname(absPath));
  const writeLine = 1;
  calls.push(dbtCall(serviceId, file, lines, writeLine, "write", modelName, "dbt-model", targetHint));

  const sourceRef = /\{\{\s*source\s*\(\s*["']([^"']+)["']\s*,\s*["']([^"']+)["']\s*\)\s*\}\}/g;
  let match: RegExpExecArray | null;
  while ((match = sourceRef.exec(text)) !== null) {
    const resource = `${match[1]}.${match[2]}`;
    calls.push(dbtCall(serviceId, file, lines, lines.lineAt(match.index), "read", resource, "dbt-source", targetHint));
  }
  const refCall = /\{\{\s*ref\s*\(\s*["']([^"']+)["']\s*\)\s*\}\}/g;
  while ((match = refCall.exec(text)) !== null) {
    const resource = match[1];
    if (!resource) {
      continue;
    }
    calls.push(dbtCall(serviceId, file, lines, lines.lineAt(match.index), "read", resource, "dbt-ref", targetHint));
  }
  return calls;
}

function dbtCall(
  serviceId: string,
  file: string,
  lines: LineIndex,
  line: number,
  access: "read" | "write",
  resource: string,
  extractor: string,
  targetHint: string,
): RawCall {
  return {
    fromServiceId: serviceId,
    protocol: "db",
    targetHint,
    access,
    resource,
    confidence: 0.95,
    contract: `${access}:${resource}`,
    evidence: {
      file,
      line,
      snippet: lines.snippet(line).trim().slice(0, 240) || resource,
      extractor,
    },
  };
}

async function maybeSkipGeneratedDbtYaml(
  file: string,
  rel: string,
  repoRel: string,
  includeGenerated: boolean,
  warnings: IngestWarning[],
): Promise<boolean> {
  const size = (await stat(file)).size;
  const generated = isGeneratedDbtPath(repoRel) || size > DBT_YAML_MAX_BYTES;
  if (!generated || includeGenerated) {
    return false;
  }
  warnings.push(warning("dbt-skip-generated", `Skipped generated dbt file ${rel} (${size} bytes)`, rel));
  return true;
}

function isGeneratedDbtPath(repoRel: string): boolean {
  const posix = repoRel.split(path.sep).join("/");
  return (
    GENERATED_CATALOG.test(posix) ||
    posix === "target" ||
    posix.startsWith("target/") ||
    posix.includes("/target/") ||
    posix === "dbt_packages" ||
    posix.startsWith("dbt_packages/") ||
    posix.includes("/dbt_packages/") ||
    posix === "logs" ||
    posix.startsWith("logs/") ||
    posix.includes("/logs/")
  );
}

async function resolveDbtTargetHint(
  workspace: string,
  repoAbsPath: string,
  files: string[],
  warnings: IngestWarning[],
): Promise<string> {
  const projectFile = files.find((file) => {
    const base = path.basename(file);
    return base === "dbt_project.yml" || base === "dbt_project.yaml";
  });
  if (!projectFile || !isInside(workspace, projectFile) || !isInside(repoAbsPath, projectFile)) {
    warnings.push(warning("dbt-target-unresolved", "dbt project profile could not be resolved", relativePosix(workspace, repoAbsPath)));
    return "dbt";
  }
  const projectText = await readText(projectFile);
  const project = asRecord(tryParseYamlDocument(projectText).value);
  const profileName = project ? asString(project.profile) : undefined;
  if (!profileName) {
    warnings.push(
      warning("dbt-target-unresolved", "dbt_project.yml does not declare a profile", relativePosix(workspace, projectFile)),
    );
    return "dbt";
  }

  const profileFiles = files
    .filter((file) => {
      const base = path.basename(file).toLowerCase();
      return base === "profiles.yml" || base === "profiles.yaml";
    })
    .filter((file) => isInside(workspace, file) && isInside(repoAbsPath, file))
    .sort((a, b) => a.localeCompare(b));
  if (profileFiles.length === 0) {
    warnings.push(
      warning("dbt-target-unresolved", `No in-repo profiles.yml found for dbt profile ${profileName}`, relativePosix(workspace, projectFile)),
    );
    return "dbt";
  }

  for (const profileFile of profileFiles) {
    const parsed = asRecord(tryParseYamlDocument(await readText(profileFile)).value);
    const profile = parsed ? asRecord(parsed[profileName]) : undefined;
    if (!profile) {
      continue;
    }
    const targetName = asString(profile.target) ?? "dev";
    const outputs = asRecord(profile.outputs);
    const output = (outputs ? asRecord(outputs[targetName]) : undefined) ?? firstOutput(outputs);
    const adapter = output ? asString(output.type) : undefined;
    if (!adapter || adapter.includes("{{")) {
      continue;
    }
    return mapDbtAdapter(adapter);
  }

  warnings.push(
    warning(
      "dbt-target-unresolved",
      `Could not resolve adapter type for dbt profile ${profileName}`,
      relativePosix(workspace, profileFiles[0] ?? projectFile),
    ),
  );
  return "dbt";
}

function firstOutput(outputs: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!outputs) {
    return undefined;
  }
  const key = Object.keys(outputs).sort((a, b) => a.localeCompare(b))[0];
  return key ? asRecord(outputs[key]) : undefined;
}

function mapDbtAdapter(type: string): string {
  const adapter = type.trim().toLowerCase();
  switch (adapter) {
    case "bigquery":
      return "bigquery";
    case "postgres":
    case "postgresql":
      return "postgres";
    case "snowflake":
      return "snowflake";
    case "duckdb":
      return "duckdb";
    case "redshift":
      return "redshift";
    case "spark":
    case "databricks":
      return adapter;
    default:
      return adapter || "dbt";
  }
}

function looksLikeWorkflow(text: string, base: string): boolean {
  if (/\.workflows?\.ya?ml$/.test(base) || base === "workflow.yaml" || base === "workflow.yml") {
    return true;
  }
  return /\bsteps\s*:/.test(text) && (/\bcall\s*:/.test(text) || /\bmain\s*:/.test(text)) && /googleapis|http\.(get|post|put|patch|delete)|workflow/i.test(text);
}

function extractWorkflowYaml(serviceId: string, file: string, text: string): RawCall[] {
  const parsed = tryParseYamlDocument(text);
  const lines = new LineIndex(text);
  const calls: RawCall[] = [];
  walkWorkflow(parsed.value, (target, lineHint) => {
    const line = findLine(text, lineHint) || 1;
    calls.push({
      fromServiceId: serviceId,
      protocol: "http",
      targetHint: target,
      contract: `workflow:${target}`,
      confidence: 0.85,
      evidence: {
        file,
        line,
        snippet: lines.snippet(line).trim().slice(0, 240) || target,
        extractor: "workflow-trigger",
      },
    });
  });
  return calls;
}

function walkWorkflow(value: unknown, visit: (target: string, lineHint: string) => void): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      walkWorkflow(item, visit);
    }
    return;
  }
  const rec = asRecord(value);
  if (!rec) {
    return;
  }
  const call = asString(rec.call);
  const args = asRecord(rec.args);
  const url = args ? asString(args.url) ?? asString(args.endpoint) : undefined;
  const name = args ? asString(args.name) ?? asString(args.job) : undefined;
  if (call && url) {
    const host = hostHint(url);
    if (host) {
      visit(host, url);
    }
  } else if (call && name) {
    visit(name.split("/").pop() ?? name, name);
  } else if (call && /http|run|job|function/i.test(call) && asString(rec.name)) {
    visit(asString(rec.name) ?? call, call);
  }
  for (const child of Object.values(rec)) {
    walkWorkflow(child, visit);
  }
}

function hostHint(url: string): string | undefined {
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
      return new URL(url).hostname.split(".")[0];
    }
  } catch {
    return undefined;
  }
  const host = url.replace(/^\/+/, "").split("/")[0];
  return host && host.length > 0 ? host : undefined;
}

function ownerServiceId(
  workspace: string,
  file: string,
  repos: Array<{ id: string; absPath: string }>,
): string | undefined {
  const resolved = path.resolve(file);
  const match = repos.find((repo) => resolved === repo.absPath || resolved.startsWith(`${repo.absPath}${path.sep}`));
  return match?.id;
}

function workflowServiceId(base: string): string {
  return base.replace(/\.ya?ml$/, "") || "workflow";
}

function findLine(text: string, needle: string): number {
  const index = text.split(/\r?\n/).findIndex((line) => line.includes(needle));
  return index >= 0 ? index + 1 : 1;
}

function cleanResource(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  const cleaned = value.replace(/["'`]/g, "").trim();
  if (!cleaned || cleaned.length < 2 || /^(select|from|where|into|table)$/i.test(cleaned)) {
    return undefined;
  }
  return cleaned;
}
