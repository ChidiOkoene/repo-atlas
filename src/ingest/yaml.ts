import { parseAllDocuments, parse as parseYaml } from "yaml";
import { stripBom } from "../util/fs.js";

export interface YamlParseOutcome {
  value: unknown;
  error?: string;
}

export function parseYamlDocument(text: string): unknown {
  return parseYaml(stripBom(text), { uniqueKeys: true });
}

export function tryParseYamlDocument(text: string): YamlParseOutcome {
  try {
    return { value: parseYaml(stripBom(text), { uniqueKeys: true }) };
  } catch (error) {
    return { value: undefined, error: error instanceof Error ? error.message : String(error) };
  }
}

export function parseYamlDocuments(text: string): unknown[] {
  return parseAllDocuments(stripBom(text), { uniqueKeys: true })
    .map((doc) => doc.toJSON())
    .filter((value) => value !== null && value !== undefined);
}

export function tryParseYamlDocuments(text: string): { values: unknown[]; errors: string[] } {
  const errors: string[] = [];
  const values: unknown[] = [];
  try {
    for (const doc of parseAllDocuments(stripBom(text), { uniqueKeys: true })) {
      if (doc.errors.length > 0) {
        errors.push(...doc.errors.map((item) => item.message));
        continue;
      }
      const json = doc.toJSON();
      if (json !== null && json !== undefined) {
        values.push(json);
      }
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return { values, errors };
}

export function tryParseJson(text: string): YamlParseOutcome {
  try {
    return { value: JSON.parse(stripBom(text)) as unknown };
  } catch (error) {
    return { value: undefined, error: error instanceof Error ? error.message : String(error) };
  }
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    return Number(value);
  }
  return undefined;
}

export function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === "string");
}

export function envMap(value: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") {
        const eq = item.indexOf("=");
        if (eq > 0) {
          result[item.slice(0, eq)] = item.slice(eq + 1);
        }
      } else {
        const rec = asRecord(item);
        const name = rec ? asString(rec.name) : undefined;
        const envValue = rec ? asString(rec.value) : undefined;
        if (name && envValue !== undefined) {
          result[name] = envValue;
        }
      }
    }
    return result;
  }
  const rec = asRecord(value);
  if (!rec) {
    return result;
  }
  for (const [key, raw] of Object.entries(rec)) {
    if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") {
      result[key] = String(raw);
    }
  }
  return result;
}
