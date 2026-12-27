import path from "node:path";
import type { Endpoint, Evidence } from "../domain/types.js";
import { endpointId } from "../domain/ids.js";
import { warning, type IngestWarning } from "../domain/warnings.js";
import { LineIndex, relativePosix, walkFiles, readText } from "../util/fs.js";
import { asRecord, asString, tryParseJson, tryParseYamlDocument } from "./yaml.js";

const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "head", "options"] as const;

export interface OpenApiParseResult {
  endpoints: Endpoint[];
  warnings: IngestWarning[];
}

export async function findOpenApiFiles(repoAbsPath: string): Promise<string[]> {
  const files = await walkFiles(repoAbsPath);
  return files.filter((file) => {
    const base = path.basename(file).toLowerCase();
    return (
      base === "openapi.yaml" ||
      base === "openapi.yml" ||
      base === "openapi.json" ||
      base === "swagger.yaml" ||
      base === "swagger.yml" ||
      base === "swagger.json"
    );
  });
}

export async function parseOpenApiFile(
  workspace: string,
  serviceId: string,
  filePath: string,
): Promise<OpenApiParseResult> {
  const text = await readText(filePath);
  const rel = relativePosix(workspace, filePath);
  const parsed = filePath.endsWith(".json") ? tryParseJson(text) : tryParseYamlDocument(text);
  if (parsed.error) {
    return {
      endpoints: [],
      warnings: [warning("openapi-parse", `Malformed OpenAPI document: ${parsed.error}`, rel)],
    };
  }
  const doc = asRecord(parsed.value);
  const paths = doc ? asRecord(doc.paths) : undefined;
  if (!paths) {
    return { endpoints: [], warnings: [] };
  }

  const lines = new LineIndex(text);
  const endpoints: Endpoint[] = [];
  for (const [route, rawOps] of Object.entries(paths)) {
    const ops = asRecord(rawOps);
    if (!ops) {
      continue;
    }
    for (const method of HTTP_METHODS) {
      const op = asRecord(ops[method]);
      if (!op) {
        continue;
      }
      const operationId = asString(op.operationId);
      const summary = asString(op.summary);
      const line = findPathLine(text, route, method);
      const evidence: Evidence = {
        file: rel,
        line,
        snippet: lines.snippet(line) || `${method.toUpperCase()} ${route}`,
        extractor: "openapi",
      };
      const endpoint: Endpoint = {
        id: endpointId(serviceId, "http", method, route),
        serviceId,
        protocol: "http",
        method: method.toUpperCase(),
        path: route,
        evidence: [evidence],
      };
      if (operationId) {
        endpoint.operationId = operationId;
      }
      if (summary) {
        endpoint.summary = summary;
      }
      endpoints.push(endpoint);
    }
  }
  return { endpoints, warnings: [] };
}

function findPathLine(text: string, route: string, method: string): number {
  const lines = text.split(/\r?\n/);
  let routeLine = 1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.includes(route)) {
      routeLine = i + 1;
      for (let j = i + 1; j < Math.min(lines.length, i + 12); j += 1) {
        const nested = lines[j] ?? "";
        if (new RegExp(`^\\s*${method}\\s*:`).test(nested)) {
          return j + 1;
        }
        if (/^\s*\/\S+\s*:/.test(nested) || (/^\s{0,2}\S/.test(nested) && nested.includes("/") && nested.includes(":"))) {
          break;
        }
      }
      return routeLine;
    }
  }
  return routeLine;
}
