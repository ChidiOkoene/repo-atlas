import { parseAllDocuments, parse as parseYaml } from "yaml";

export function parseYamlDocument(text: string): unknown {
  return parseYaml(text);
}

export function parseYamlDocuments(text: string): unknown[] {
  return parseAllDocuments(text)
    .map((doc) => doc.toJSON())
    .filter((value) => value !== null && value !== undefined);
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
