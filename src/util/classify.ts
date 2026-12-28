import type { DatastoreKind, Language, QueueKind } from "../domain/types.js";

const DATASTORE_IMAGE_HINTS: Array<{ pattern: RegExp; kind: DatastoreKind; name: string }> = [
  { pattern: /postgres/i, kind: "postgres", name: "postgres" },
  { pattern: /mysql|mariadb/i, kind: "mysql", name: "mysql" },
  { pattern: /mongo/i, kind: "mongodb", name: "mongodb" },
  { pattern: /redis/i, kind: "redis", name: "redis" },
  { pattern: /sqlite/i, kind: "sqlite", name: "sqlite" },
  { pattern: /dynamodb/i, kind: "dynamodb", name: "dynamodb" },
  { pattern: /mssql|sqlserver|sql-server/i, kind: "mssql", name: "mssql" },
];

const QUEUE_IMAGE_HINTS: Array<{ pattern: RegExp; kind: QueueKind; name: string }> = [
  { pattern: /kafka|redpanda/i, kind: "kafka", name: "kafka" },
  { pattern: /rabbitmq|rabbit/i, kind: "rabbitmq", name: "rabbitmq" },
  { pattern: /localstack|sqs/i, kind: "sqs", name: "sqs" },
];

export function classifyImage(image: string): {
  role: "datastore" | "queue" | "unknown";
  datastoreKind?: DatastoreKind;
  queueKind?: QueueKind;
  canonicalName?: string;
} {
  for (const hint of DATASTORE_IMAGE_HINTS) {
    if (hint.pattern.test(image)) {
      return { role: "datastore", datastoreKind: hint.kind, canonicalName: hint.name };
    }
  }
  for (const hint of QUEUE_IMAGE_HINTS) {
    if (hint.pattern.test(image)) {
      return { role: "queue", queueKind: hint.kind, canonicalName: hint.name };
    }
  }
  return { role: "unknown" };
}

export function classifyDatastoreName(name: string): DatastoreKind {
  const classified = classifyImage(name);
  return classified.datastoreKind ?? "unknown";
}

export function classifyQueueName(name: string): QueueKind {
  const classified = classifyImage(name);
  if (classified.queueKind) {
    return classified.queueKind;
  }
  if (/kafka|topic/i.test(name)) {
    return "kafka";
  }
  if (/\bsns\b/i.test(name)) {
    return "sns";
  }
  if (/pubsub/i.test(name)) {
    return "pubsub";
  }
  return "unknown";
}

export function languageFromManifest(fileName: string): Language {
  switch (fileName) {
    case "package.json":
      return "javascript";
    case "pyproject.toml":
    case "requirements.txt":
      return "python";
    case "go.mod":
      return "go";
    case "pom.xml":
    case "build.gradle":
    case "build.gradle.kts":
      return "java";
    case "Cargo.toml":
      return "rust";
    case "Dockerfile":
      return "unknown";
    default:
      return "unknown";
  }
}

export function refineJsLanguage(hasTsConfig: boolean, packageJsonText: string): Language {
  if (hasTsConfig || /"typescript"\s*:/.test(packageJsonText) || /"ts-node"/.test(packageJsonText)) {
    return "typescript";
  }
  return "javascript";
}

export function hostFromUrl(value: string): string | undefined {
  const trimmed = value.trim().replace(/^['"]|['"]$/g, "");
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
      const url = new URL(trimmed);
      return url.hostname;
    }
  } catch {
    return undefined;
  }
  const hostPort = trimmed.match(/^([a-zA-Z0-9._-]+)(?::\d+)?(?:\/|$)/);
  return hostPort?.[1];
}

export function hostnameAliases(hostname: string): string[] {
  const aliases = new Set<string>([hostname.toLowerCase()]);
  const first = hostname.split(".")[0];
  if (first) {
    aliases.add(first.toLowerCase());
  }
  return [...aliases];
}
