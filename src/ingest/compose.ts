import path from "node:path";
import type { Evidence, InfraNodeHint } from "../domain/types.js";
import { classifyImage, hostFromUrl } from "../util/classify.js";
import { lineSnippet, pathExists, readText, relativePosix } from "../util/fs.js";
import { asNumber, asRecord, asString, asStringArray, envMap, parseYamlDocument } from "./yaml.js";

export interface ComposeParseResult {
  hints: InfraNodeHint[];
  envByService: Record<string, Record<string, string>>;
  dependsOn: Array<{ from: string; to: string; evidence: Evidence }>;
  portsByService: Record<string, number[]>;
  evidence: Evidence[];
}

const COMPOSE_NAMES = [
  "docker-compose.yml",
  "docker-compose.yaml",
  "compose.yml",
  "compose.yaml",
];

export async function findComposeFiles(workspace: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of COMPOSE_NAMES) {
    const abs = path.join(workspace, name);
    if (await pathExists(abs)) {
      found.push(abs);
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
  const doc = asRecord(parseYamlDocument(text));
  const services = doc ? asRecord(doc.services) : undefined;
  const result: ComposeParseResult = {
    hints: [],
    envByService: {},
    dependsOn: [],
    portsByService: {},
    evidence: [],
  };
  if (!services) {
    return result;
  }

  for (const [serviceName, raw] of Object.entries(services)) {
    const spec = asRecord(raw) ?? {};
    const image = asString(spec.image) ?? "";
    const line = findKeyLine(text, serviceName);
    const evidence: Evidence = {
      file: rel,
      line,
      snippet: lineSnippet(text, line) || serviceName,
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

    for (const dep of parseDependsOn(spec.depends_on)) {
      const depLine = findDependsLine(text, serviceName, dep) ?? line;
      result.dependsOn.push({
        from: serviceName,
        to: dep,
        evidence: {
          file: rel,
          line: depLine,
          snippet: lineSnippet(text, depLine) || `${serviceName} depends_on ${dep}`,
          extractor: "compose",
        },
      });
    }

    for (const value of Object.values(result.envByService[serviceName] ?? {})) {
      const host = hostFromUrl(value);
      if (host && host !== serviceName) {
        const envLine = findValueLine(text, value) ?? line;
        result.dependsOn.push({
          from: serviceName,
          to: host.split(".")[0] ?? host,
          evidence: {
            file: rel,
            line: envLine,
            snippet: lineSnippet(text, envLine) || value,
            extractor: "compose-env",
          },
        });
      }
    }
  }

  return result;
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
      const hostOrContainer = parts[parts.length - 1] ?? item;
      const numeric = hostOrContainer.split("/")[0];
      const parsed = asNumber(numeric);
      if (parsed !== undefined) {
        ports.push(parsed);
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

function findKeyLine(text: string, key: string): number {
  const lines = text.split(/\r?\n/);
  const pattern = new RegExp(`^\\s*${escapeRegExp(key)}\\s*:`);
  const index = lines.findIndex((line) => pattern.test(line));
  return index >= 0 ? index + 1 : 1;
}

function findDependsLine(text: string, serviceName: string, dep: string): number | undefined {
  const lines = text.split(/\r?\n/);
  let inService = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (new RegExp(`^\\s{2}${escapeRegExp(serviceName)}\\s*:`).test(line)) {
      inService = true;
      continue;
    }
    if (inService && /^\s{2}[A-Za-z0-9._-]+\s*:/.test(line) && !line.trim().startsWith(serviceName)) {
      inService = false;
    }
    if (inService && line.includes(dep)) {
      return i + 1;
    }
  }
  return undefined;
}

function findValueLine(text: string, value: string): number | undefined {
  const lines = text.split(/\r?\n/);
  const index = lines.findIndex((line) => line.includes(value));
  return index >= 0 ? index + 1 : undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
