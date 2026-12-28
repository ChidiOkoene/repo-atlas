import path from "node:path";
import type { Endpoint } from "../domain/types.js";
import { endpointId } from "../domain/ids.js";
import { warning, type IngestWarning } from "../domain/warnings.js";
import { appendAll } from "../util/append.js";
import { LineIndex, readExtractableText, relativePosix, walkFiles } from "../util/fs.js";
import { evidenceAt, findMatchingBrace, maskGraphql, readIdent, skipWs } from "./text.js";

const ROOT_TYPES = new Set(["Query", "Mutation", "Subscription"]);

export interface GraphqlParseResult {
  endpoints: Endpoint[];
  warnings: IngestWarning[];
}

export async function findGraphqlFiles(root: string): Promise<string[]> {
  const files = await walkFiles(root);
  return files.filter((file) => {
    const ext = path.extname(file).toLowerCase();
    return ext === ".graphql" || ext === ".gql";
  });
}

export function parseGraphqlText(text: string, file: string, serviceId: string): GraphqlParseResult {
  const warnings: IngestWarning[] = [];
  const endpoints: Endpoint[] = [];
  if (text.trim().length === 0) {
    return { endpoints, warnings };
  }

  const masked = maskGraphql(text);
  const lines = new LineIndex(text);
  const seen = new Set<string>();
  let i = 0;
  let foundRoot = false;

  while (i < masked.length) {
    i = skipWs(masked, i);
    if (i >= masked.length) {
      break;
    }
    const ident = readIdent(masked, i);
    if (!ident) {
      i += 1;
      continue;
    }

    let cursor = ident.next;
    let typeName: string | undefined;
    if (ident.ident === "extend") {
      cursor = skipWs(masked, cursor);
      const next = readIdent(masked, cursor);
      if (!next || next.ident !== "type") {
        i = ident.next;
        continue;
      }
      cursor = skipWs(masked, next.next);
      const name = readIdent(masked, cursor);
      typeName = name?.ident;
      cursor = name?.next ?? cursor;
    } else if (ident.ident === "type") {
      cursor = skipWs(masked, cursor);
      const name = readIdent(masked, cursor);
      typeName = name?.ident;
      cursor = name?.next ?? cursor;
    } else {
      i = ident.next;
      continue;
    }

    if (!typeName || !ROOT_TYPES.has(typeName)) {
      i = ident.next;
      continue;
    }

    const braceAt = findTypeBodyStart(masked, cursor);
    if (braceAt < 0) {
      warnings.push(warning("graphql-parse", `GraphQL ${typeName} is missing a body`, file));
      i = cursor;
      continue;
    }
    const closeAt = findMatchingBrace(masked, braceAt);
    if (closeAt < 0) {
      warnings.push(warning("graphql-parse", `Unclosed GraphQL ${typeName} type`, file));
      i = braceAt + 1;
      continue;
    }

    foundRoot = true;
    const fields = extractFields(masked.slice(braceAt + 1, closeAt), braceAt + 1);
    if (fields.length === 0) {
      warnings.push(warning("graphql-parse", `GraphQL ${typeName} declared no fields`, file));
    }
    for (const field of fields) {
      const key = `${typeName}.${field.name}`;
      if (seen.has(key)) {
        warnings.push(warning("graphql-duplicate", `Duplicate GraphQL field ${key}`, file));
        continue;
      }
      seen.add(key);
      const method = typeName.toUpperCase();
      endpoints.push({
        id: endpointId(serviceId, "graphql", method, field.name),
        serviceId,
        protocol: "graphql",
        method,
        path: field.name,
        operationId: `${typeName}.${field.name}`,
        summary: `${typeName}.${field.name}`,
        evidence: [evidenceAt(file, lines, field.index, "graphql")],
      });
    }
    i = closeAt + 1;
  }

  if (!foundRoot && (masked.includes("type Query") || masked.includes("extend type"))) {
    warnings.push(warning("graphql-parse", "GraphQL file looks malformed", file));
  }

  return { endpoints, warnings };
}

export async function extractGraphqlContracts(
  workspace: string,
  serviceId: string,
  rootAbsPath: string,
): Promise<GraphqlParseResult> {
  const files = await findGraphqlFiles(rootAbsPath);
  const endpoints: Endpoint[] = [];
  const warnings: IngestWarning[] = [];

  for (const file of files) {
    const rel = relativePosix(workspace, file);
    try {
      const loaded = await readExtractableText(file);
      if ("skip" in loaded) {
        warnings.push(
          warning(
            loaded.skip === "too-large" ? "file-too-large" : "binary-skip",
            loaded.skip === "too-large" ? "Skipped oversized GraphQL file" : "Skipped binary GraphQL file",
            rel,
          ),
        );
        continue;
      }
      const parsed = parseGraphqlText(loaded.text, rel, serviceId);
      appendAll(endpoints, parsed.endpoints);
      appendAll(warnings, parsed.warnings);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(warning("graphql-read", `Could not read GraphQL file: ${message}`, rel));
    }
  }

  return { endpoints, warnings };
}

function findTypeBodyStart(text: string, from: number): number {
  let i = skipWs(text, from);
  if ((text[i] ?? "") === "(") {
    const close = text.indexOf(")", i);
    if (close < 0) {
      return -1;
    }
    i = skipWs(text, close + 1);
  }
  i = skipDirectives(text, i);
  const implementsIdent = readIdent(text, i);
  if (implementsIdent?.ident === "implements") {
    i = skipWs(text, implementsIdent.next);
    while (i < text.length && (text[i] ?? "") !== "{") {
      i = skipDirectives(text, i);
      if ((text[i] ?? "") === "{") {
        break;
      }
      i += 1;
    }
  }
  i = skipDirectives(text, i);
  i = skipWs(text, i);
  return (text[i] ?? "") === "{" ? i : -1;
}

function extractFields(body: string, bodyOffset: number): Array<{ name: string; index: number }> {
  const fields: Array<{ name: string; index: number }> = [];
  let i = 0;
  let depth = 0;
  while (i < body.length) {
    const ch = body[i] ?? "";
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      i += 1;
      continue;
    }
    if (depth !== 0) {
      i += 1;
      continue;
    }
    i = skipWs(body, i);
    if ((body[i] ?? "") === "@") {
      i = skipDirectives(body, i);
      continue;
    }
    const ident = readIdent(body, i);
    if (!ident) {
      i += 1;
      continue;
    }
    const after = skipWs(body, ident.next);
    const next = body[after] ?? "";
    if (next === "(" || next === ":") {
      fields.push({ name: ident.ident, index: bodyOffset + i });
    }
    i = ident.next;
  }
  return fields;
}

function skipDirectives(text: string, from: number): number {
  let i = skipWs(text, from);
  while ((text[i] ?? "") === "@") {
    i += 1;
    const ident = readIdent(text, i);
    if (!ident) {
      break;
    }
    i = skipWs(text, ident.next);
    if ((text[i] ?? "") === "(") {
      let depth = 0;
      while (i < text.length) {
        const ch = text[i] ?? "";
        if (ch === "(") {
          depth += 1;
        } else if (ch === ")") {
          depth -= 1;
          if (depth === 0) {
            i += 1;
            break;
          }
        }
        i += 1;
      }
    }
    i = skipWs(text, i);
  }
  return i;
}
