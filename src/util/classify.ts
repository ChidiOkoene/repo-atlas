import type { DataLayer, DatastoreKind, Language, QueueKind } from "../domain/types.js";
import {
  classifyDatastoreNameWithDetectors,
  classifyImageWithDetectors,
} from "../registry/datastores.js";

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
  layer?: DataLayer;
} {
  const detector = classifyImageWithDetectors(image);
  if (detector) {
    return {
      role: "datastore",
      datastoreKind: detector.kind,
      canonicalName: detector.canonicalName,
      layer: detector.layer,
    };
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
  if (classified.datastoreKind) {
    return classified.datastoreKind;
  }
  return classifyDatastoreNameWithDetectors(name);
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
    case "pubspec.yaml":
      return "dart";
    case "app.json":
    case "app.config.js":
    case "app.config.ts":
      return "javascript";
    case "Dockerfile":
    case "dbt_project.yml":
    case "dbt_project.yaml":
    case "Podfile":
    case "settings.gradle":
    case "AndroidManifest.xml":
      return "unknown";
    default:
      if (/^requirements-.+\.txt$/i.test(fileName)) {
        return "python";
      }
      if (/^Dockerfile\..+/i.test(fileName)) {
        return "unknown";
      }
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
      return url.hostname || undefined;
    }
  } catch {
    return undefined;
  }
  // Require host:port so bare env values such as POSTGRES_DB=app are not treated as hosts.
  const hostPort = trimmed.match(/^([a-zA-Z0-9._-]+):(\d+)(?:\/.*)?$/);
  return hostPort?.[1];
}

export function portFromUrl(value: string): number | undefined {
  const trimmed = value.trim().replace(/^['"]|['"]$/g, "");
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
      const url = new URL(trimmed);
      if (url.port) {
        return Number(url.port);
      }
      if (url.protocol === "https:") {
        return 443;
      }
      if (url.protocol === "http:") {
        return 80;
      }
      return undefined;
    }
  } catch {
    return undefined;
  }
  const hostPort = trimmed.match(/^[a-zA-Z0-9._-]+:(\d+)(?:\/.*)?$/);
  return hostPort?.[1] ? Number(hostPort[1]) : undefined;
}

export function hostnameAliases(hostname: string): string[] {
  const aliases = new Set<string>([hostname.toLowerCase()]);
  const first = hostname.split(".")[0];
  if (first) {
    aliases.add(first.toLowerCase());
  }
  return [...aliases];
}
