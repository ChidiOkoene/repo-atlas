const GENERIC_RESOURCE_NAMES = new Set([
  "data",
  "item",
  "items",
  "user",
  "users",
  "config",
  "table",
  "tables",
  "temp",
  "test",
  "tmp",
  "value",
  "values",
  "record",
  "records",
  "row",
  "rows",
  "name",
  "type",
  "info",
]);

const CONSTANT_ASSIGNMENT =
  /(?:^|\n)\s*(?:export\s+)?(?:const|let|var)?\s*([A-Za-z_][A-Za-z0-9_]*)\s*[:=]\s*["']([^"']+)["']/g;

export function collectModuleConstants(text: string): Map<string, string> {
  const constants = new Map<string, string>();
  CONSTANT_ASSIGNMENT.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CONSTANT_ASSIGNMENT.exec(text)) !== null) {
    const name = match[1];
    const value = match[2];
    if (name && value) {
      constants.set(name, value);
    }
  }
  return constants;
}

export function resolveResourceName(value: string | undefined, constants: Map<string, string>): string | undefined {
  if (!value) {
    return undefined;
  }
  const trimmed = value.replace(/["'`]/g, "").trim();
  if (!trimmed) {
    return undefined;
  }
  const resolved = constants.get(trimmed) ?? trimmed;
  return normalizeQualifiedResource(resolved);
}

export function normalizeQualifiedResource(value: string): string {
  const cleaned = value.replace(/["'`]/g, "").trim();
  const parts = cleaned.split(".").map((part) => part.trim()).filter((part) => part.length > 0);
  if (parts.length >= 3) {
    return parts.slice(-2).join(".").toLowerCase();
  }
  if (parts.length === 2) {
    return parts.join(".").toLowerCase();
  }
  return cleaned.toLowerCase();
}

export function isQualifiedResource(value: string): boolean {
  return value.includes(".") || value.includes("/");
}

export function isGenericResourceName(value: string): boolean {
  const normalized = normalizeQualifiedResource(value);
  if (isQualifiedResource(normalized)) {
    return false;
  }
  return normalized.length < 4 || GENERIC_RESOURCE_NAMES.has(normalized);
}

export function resourcesMatch(left: string, right: string): boolean {
  return normalizeQualifiedResource(left) === normalizeQualifiedResource(right);
}
