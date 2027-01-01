import path from "node:path";
import type { Evidence, InfraNodeHint } from "../domain/types.js";
import { warning, type IngestWarning } from "../domain/warnings.js";
import { classifyImage, hostFromUrl } from "../util/classify.js";
import { LineIndex, pathExists, readText, relativePosix } from "../util/fs.js";
import { asNumber, asRecord, asString, asStringArray, envMap, tryParseYamlDocument } from "./yaml.js";

export interface ComposeParseResult {
  hints: InfraNodeHint[];
  envByService: Record<string, Record<string, string>>;
  dependsOn: Array<{ from: string; to: string; evidence: Evidence }>;
  portsByService: Record<string, number[]>;
  aliases: Record<string, string>;
  evidence: Evidence[];
  warnings: IngestWarning[];
  profilesByService: Record<string, string[]>;
  imagesByService: Record<string, string>;
}

const COMPOSE_NAMES = [
  "docker-compose.yml",
  "docker-compose.yaml",
  "compose.yml",
  "compose.yaml",
  "docker-compose.override.yml",
  "docker-compose.override.yaml",
  "compose.override.yml",
  "compose.override.yaml",
];

export async function findComposeFiles(roots: string[]): Promise<string[]> {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    for (const name of COMPOSE_NAMES) {
      const abs = path.join(root, name);
      if ((await pathExists(abs)) && !seen.has(abs)) {
        seen.add(abs);
        found.push(abs);
      }
    }
  }
  return found;
}

export async function parseComposeFile(
  workspace: string,
  filePath: string,
): Promise<ComposeParseResult> {
  const text = await readText(filePath);
  const rel = relativePosix(workspace, filePath);
  const result: ComposeParseResult = {
    hints: [],
    envByService: {},
    dependsOn: [],
    portsByService: {},
    aliases: {},
    evidence: [],
    warnings: [],
    profilesByService: {},
    imagesByService: {},
  };

  const parsed = tryParseYamlDocument(text);
  if (parsed.error) {
    result.warnings.push(warning("compose-parse", `Malformed Compose file: ${parsed.error}`, rel));
    return result;
  }

  const doc = asRecord(parsed.value);
  const services = doc ? asRecord(doc.services) : undefined;
  if (!services) {
    result.warnings.push(warning("compose-parse", "Compose file has no services mapping", rel));
    return result;
  }

  const lines = new LineIndex(text);

  for (const [serviceName, raw] of Object.entries(services)) {
    const spec = asRecord(raw) ?? {};
    const image = asString(spec.image) ?? "";
    const block = serviceBlock(text, serviceName);
    const line = block?.startLine ?? findKeyLine(text, serviceName);
    const evidence: Evidence = {
      file: rel,
      line,
      snippet: lines.snippet(line) || serviceName,
      extractor: "compose",
    };
    result.evidence.push(evidence);

    const classified = classifyImage(image || serviceName);
    if (classified.role === "datastore") {
      result.hints.push({
        id: serviceName,
        name: serviceName,
        role: "datastore",
        datastoreKind: classified.datastoreKind ?? "unknown",
        ...(classified.layer ? { layer: classified.layer } : {}),
        evidence,
      });
    } else if (classified.role === "queue") {
      result.hints.push({
        id: serviceName,
        name: serviceName,
        role: "queue",
        queueKind: classified.queueKind ?? "unknown",
        evidence,
      });
    } else {
      result.hints.push({
        id: serviceName,
        name: serviceName,
        role: "service",
        evidence,
      });
    }

    result.envByService[serviceName] = envMap(spec.environment);
    result.portsByService[serviceName] = parsePorts(spec.ports);
    result.profilesByService[serviceName] = parseProfiles(spec.profiles);
    result.imagesByService[serviceName] = image;
    const buildContext = composeBuildContext(spec.build);
    if (buildContext) {
      const folder = buildContext.replace(/^\.\//, "").replace(/\/+$/, "");
      if (folder && folder !== "." && folder !== serviceName) {
        result.aliases[serviceName] = folder;
      }
    }

    for (const dep of parseDependsOn(spec.depends_on)) {
      const depLine = findDependsOnLine(text, block, dep) ?? line;
      result.dependsOn.push({
        from: serviceName,
        to: dep,
        evidence: {
          file: rel,
          line: depLine,
          snippet: lines.snippet(depLine) || `${serviceName} depends_on ${dep}`,
          extractor: "compose",
        },
      });
    }

    for (const value of Object.values(result.envByService[serviceName] ?? {})) {
      const host = hostFromUrl(value);
      if (host && host !== serviceName) {
        const envLine = findInBlock(text, block, value) ?? line;
        result.dependsOn.push({
          from: serviceName,
          to: host.split(".")[0] ?? host,
          evidence: {
            file: rel,
            line: envLine,
            snippet: lines.snippet(envLine) || value,
            extractor: "compose-env",
          },
        });
      }
    }
  }

  return result;
}

export function isOverrideComposeFile(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  return (
    base === "docker-compose.override.yml" ||
    base === "docker-compose.override.yaml" ||
    base === "compose.override.yml" ||
    base === "compose.override.yaml"
  );
}

function parseProfiles(value: unknown): string[] {
  if (typeof value === "string" && value.trim()) {
    return [value.trim()];
  }
  return asStringArray(value);
}

function composeBuildContext(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  const rec = asRecord(value);
  const context = rec ? asString(rec.context) : undefined;
  return context?.trim() || undefined;
}

function parseDependsOn(value: unknown): string[] {
  if (Array.isArray(value)) {
    return asStringArray(value);
  }
  const rec = asRecord(value);
  return rec ? Object.keys(rec) : [];
}

function parsePorts(value: unknown): number[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const ports: number[] = [];
  for (const item of value) {
    if (typeof item === "number") {
      ports.push(item);
      continue;
    }
    if (typeof item === "string") {
      const parts = item.split(":");
      for (const part of parts) {
        const numeric = part.split("/")[0];
        const parsed = asNumber(numeric);
        if (parsed !== undefined) {
          ports.push(parsed);
        }
      }
      continue;
    }
    const rec = asRecord(item);
    const target = rec ? asNumber(rec.target) ?? asNumber(rec.published) : undefined;
    if (target !== undefined) {
      ports.push(target);
    }
  }
  return ports;
}

interface ServiceBlock {
  startLine: number;
  endLine: number;
}

function serviceBlock(text: string, serviceName: string): ServiceBlock | undefined {
  const lines = text.split(/\r?\n/);
  const startPattern = new RegExp(`^(\\s*)${escapeRegExp(serviceName)}\\s*:`);
  let start = -1;
  let indent = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const match = (lines[i] ?? "").match(startPattern);
    if (match) {
      start = i;
      indent = match[1]?.length ?? 0;
      break;
    }
  }
  if (start < 0) {
    return undefined;
  }
  let end = lines.length - 1;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.trim() === "" || line.trim().startsWith("#")) {
      continue;
    }
    const currentIndent = line.match(/^\s*/)?.[0].length ?? 0;
    if (currentIndent <= indent) {
      end = i - 1;
      break;
    }
  }
  return { startLine: start + 1, endLine: end + 1 };
}

function findDependsOnLine(text: string, block: ServiceBlock | undefined, dep: string): number | undefined {
  if (!block) {
    return undefined;
  }
  const lines = text.split(/\r?\n/);
  const depPattern = new RegExp(`(?:^|[\\s\\-\\[,])${escapeRegExp(dep)}(?:[\\s:\\],]|$)`);
  let dependsIndent: number | undefined;
  for (let i = block.startLine - 1; i < block.endLine; i += 1) {
    const line = lines[i] ?? "";
    const indent = line.match(/^\s*/)?.[0].length ?? 0;
    if (/^\s*depends_on\s*:/.test(line)) {
      dependsIndent = indent;
      if (depPattern.test(line)) {
        return i + 1;
      }
      continue;
    }
    if (dependsIndent === undefined) {
      continue;
    }
    if (line.trim() === "" || line.trim().startsWith("#")) {
      continue;
    }
    if (indent <= dependsIndent) {
      dependsIndent = undefined;
      continue;
    }
    if (depPattern.test(line)) {
      return i + 1;
    }
  }
  return undefined;
}

function findInBlock(text: string, block: ServiceBlock | undefined, needle: string): number | undefined {
  if (!block) {
    return undefined;
  }
  const lines = text.split(/\r?\n/);
  for (let i = block.startLine - 1; i < block.endLine; i += 1) {
    if ((lines[i] ?? "").includes(needle)) {
      return i + 1;
    }
  }
  return undefined;
}

function findKeyLine(text: string, key: string): number {
  const lines = text.split(/\r?\n/);
  const pattern = new RegExp(`^\\s*${escapeRegExp(key)}\\s*:`);
  const index = lines.findIndex((line) => pattern.test(line));
  return index >= 0 ? index + 1 : 1;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
