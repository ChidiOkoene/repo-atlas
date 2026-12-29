import type { DataLayer, DatastoreKind } from "../domain/types.js";

export type AstMatcherKind = "call" | "construct" | "identifier" | "import";

export interface AstMatcher {
  type: AstMatcherKind;
  /** Identifier, constructor, or import path. Import matchers may be a regex source. */
  name: string;
}

export interface DatastoreDetector {
  kind: DatastoreKind;
  name: string;
  canonicalName: string;
  layer: DataLayer;
  regexMatchers: readonly RegExp[];
  astMatchers: readonly AstMatcher[];
  envVarPatterns: readonly RegExp[];
  imagePatterns: readonly RegExp[];
  /**
   * When set, env-var matches fire only if the same file also matches one of
   * these companion patterns. Used for GOOGLE_CLOUD_PROJECT + dataset hints.
   */
  envCompanionPatterns?: readonly RegExp[];
  /**
   * When true, env-var names in source emit datastore calls. Existing kinds keep
   * this off so their source scan stays limited to the original URL/client patterns.
   */
  scanSourceEnv?: boolean;
}

export interface DatastoreMatch {
  detector: DatastoreDetector;
  index: number;
  hint: string;
}

const detectors = new Map<string, DatastoreDetector>();
let builtinsRegistered = false;

export function registerDatastoreDetector(detector: DatastoreDetector): void {
  const kind = detector.kind.trim();
  if (!kind) {
    throw new Error("Datastore detector kind must be a non-empty string");
  }
  detectors.set(kind, { ...detector, kind });
}

export function unregisterDatastoreDetector(kind: string): boolean {
  return detectors.delete(kind);
}

export function getDatastoreDetector(kind: string): DatastoreDetector | undefined {
  ensureBuiltinDatastoreDetectors();
  return detectors.get(kind);
}

export function listDatastoreDetectors(): DatastoreDetector[] {
  ensureBuiltinDatastoreDetectors();
  return [...detectors.values()];
}

export function resetDatastoreDetectorsForTests(): void {
  detectors.clear();
  builtinsRegistered = false;
  ensureBuiltinDatastoreDetectors();
}

export function classifyImageWithDetectors(image: string): DatastoreDetector | undefined {
  ensureBuiltinDatastoreDetectors();
  for (const detector of detectors.values()) {
    if (detector.imagePatterns.some((pattern) => testPattern(pattern, image))) {
      return detector;
    }
  }
  return undefined;
}

export function classifyDatastoreNameWithDetectors(name: string): DatastoreKind {
  return classifyImageWithDetectors(name)?.kind ?? "unknown";
}

export function layerForDatastoreKind(kind: DatastoreKind): DataLayer {
  return getDatastoreDetector(kind)?.layer ?? "storage";
}

export function envNameLooksLikeDatastore(envName: string): boolean {
  ensureBuiltinDatastoreDetectors();
  for (const detector of detectors.values()) {
    if (detector.envVarPatterns.some((pattern) => testPattern(pattern, envName))) {
      return true;
    }
  }
  return /DATABASE|POSTGRES|MYSQL|REDIS|MONGO/.test(envName);
}

export function detectorForEnvName(envName: string, fileText?: string): DatastoreDetector | undefined {
  ensureBuiltinDatastoreDetectors();
  for (const detector of detectors.values()) {
    if (!detector.envVarPatterns.some((pattern) => testPattern(pattern, envName))) {
      continue;
    }
    if (detector.envCompanionPatterns && detector.envCompanionPatterns.length > 0) {
      if (!fileText || !detector.envCompanionPatterns.some((pattern) => testPattern(pattern, fileText))) {
        continue;
      }
    }
    return detector;
  }
  return undefined;
}

export function matchDatastoreDetectors(text: string): DatastoreMatch[] {
  ensureBuiltinDatastoreDetectors();
  const matches: DatastoreMatch[] = [];
  for (const detector of detectors.values()) {
    for (const pattern of detector.regexMatchers) {
      collectRegexMatches(matches, detector, text, pattern);
    }
    for (const matcher of detector.astMatchers) {
      collectRegexMatches(matches, detector, text, astMatcherToRegExp(matcher));
    }
    if (!detector.scanSourceEnv) {
      continue;
    }
    for (const pattern of detector.envVarPatterns) {
      if (detector.envCompanionPatterns && detector.envCompanionPatterns.length > 0) {
        if (!detector.envCompanionPatterns.some((companion) => testPattern(companion, text))) {
          continue;
        }
      }
      collectRegexMatches(matches, detector, text, envPatternToRegExp(pattern));
    }
  }
  return matches;
}

export function ensureBuiltinDatastoreDetectors(): void {
  if (builtinsRegistered) {
    return;
  }
  builtinsRegistered = true;
  for (const detector of BUILTIN_DATASTORE_DETECTORS) {
    if (!detectors.has(detector.kind)) {
      detectors.set(detector.kind, detector);
    }
  }
}

function collectRegexMatches(
  matches: DatastoreMatch[],
  detector: DatastoreDetector,
  text: string,
  pattern: RegExp,
): void {
  const regex = cloneGlobal(pattern);
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    matches.push({ detector, index: match.index, hint: detector.canonicalName });
    if (match[0].length === 0) {
      regex.lastIndex += 1;
    }
  }
}

function astMatcherToRegExp(matcher: AstMatcher): RegExp {
  switch (matcher.type) {
    case "construct":
      return new RegExp(`\\bnew\\s+${escapeRegExp(matcher.name)}\\s*\\(`);
    case "call":
      return new RegExp(`\\b${escapeRegExp(matcher.name)}\\s*\\(`);
    case "identifier":
      return new RegExp(`\\b${escapeRegExp(matcher.name)}\\b`);
    case "import":
      return new RegExp(matcher.name);
    default: {
      const exhaustive: never = matcher.type;
      throw new Error(`Unhandled AST matcher type: ${exhaustive}`);
    }
  }
}

function envPatternToRegExp(pattern: RegExp): RegExp {
  const source = pattern.source.replace(/^\^/, "").replace(/\$$/, "");
  return new RegExp(`\\b(?:${source})\\b`, pattern.flags.replace("g", ""));
}

function cloneGlobal(pattern: RegExp): RegExp {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  return new RegExp(pattern.source, flags);
}

function testPattern(pattern: RegExp, value: string): boolean {
  pattern.lastIndex = 0;
  return pattern.test(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const BUILTIN_DATASTORE_DETECTORS: DatastoreDetector[] = [
  {
    kind: "postgres",
    name: "PostgreSQL",
    canonicalName: "postgres",
    layer: "storage",
    regexMatchers: [/postgres(?:ql)?:\/\/[^\s"'`]+/gi, /\bnew\s+Pool\s*\(/g, /\bcreatePool\s*\(/g],
    astMatchers: [],
    envVarPatterns: [/^POSTGRES(?:QL)?_/i, /^DATABASE_URL$/],
    imagePatterns: [/postgres/i],
  },
  {
    kind: "mysql",
    name: "MySQL",
    canonicalName: "mysql",
    layer: "storage",
    regexMatchers: [/mysql:\/\/[^\s"'`]+/gi],
    astMatchers: [],
    envVarPatterns: [/^MYSQL_/i],
    imagePatterns: [/mysql|mariadb/i],
  },
  {
    kind: "mongodb",
    name: "MongoDB",
    canonicalName: "mongodb",
    layer: "storage",
    regexMatchers: [/mongodb(?:\+srv)?:\/\/[^\s"'`]+/gi],
    astMatchers: [],
    envVarPatterns: [/^MONGO(?:DB)?_/i],
    imagePatterns: [/mongo/i],
  },
  {
    kind: "redis",
    name: "Redis",
    canonicalName: "redis",
    layer: "storage",
    regexMatchers: [/redis:\/\/[^\s"'`]+/gi],
    astMatchers: [],
    envVarPatterns: [/^REDIS_URL$/],
    imagePatterns: [/redis/i],
  },
  {
    kind: "sqlite",
    name: "SQLite",
    canonicalName: "sqlite",
    layer: "storage",
    regexMatchers: [],
    astMatchers: [],
    envVarPatterns: [/^SQLITE_/i],
    imagePatterns: [/sqlite/i],
  },
  {
    kind: "dynamodb",
    name: "DynamoDB",
    canonicalName: "dynamodb",
    layer: "storage",
    regexMatchers: [],
    astMatchers: [],
    envVarPatterns: [/^DYNAMODB_/i, /^AWS_DYNAMODB_/i],
    imagePatterns: [/dynamodb/i],
  },
  {
    kind: "mssql",
    name: "Microsoft SQL Server",
    canonicalName: "mssql",
    layer: "storage",
    regexMatchers: [],
    astMatchers: [],
    envVarPatterns: [/^MSSQL_/i, /^SQLSERVER_/i],
    imagePatterns: [/mssql|sqlserver|sql-server/i],
  },
  {
    kind: "qdrant",
    name: "Qdrant",
    canonicalName: "qdrant",
    layer: "storage",
    regexMatchers: [/qdrant:\/\/[^\s"'`]+/gi, /\bqdrant_client\b/g],
    astMatchers: [
      { type: "construct", name: "QdrantClient" },
      { type: "construct", name: "AsyncQdrantClient" },
      { type: "call", name: "QdrantClient" },
      { type: "call", name: "AsyncQdrantClient" },
      { type: "identifier", name: "QdrantVectorStore" },
      { type: "import", name: "@qdrant\\/js-client-rest" },
      { type: "import", name: "qdrant_client" },
      { type: "import", name: "langchain_qdrant" },
      { type: "import", name: "llama_index\\.vector_stores\\.qdrant" },
    ],
    envVarPatterns: [/^QDRANT_URL$/, /^QDRANT_HOST$/],
    imagePatterns: [/qdrant/i],
    scanSourceEnv: true,
  },
  {
    kind: "bigquery",
    name: "BigQuery",
    canonicalName: "bigquery",
    layer: "storage",
    regexMatchers: [
      /\bgoogle\.cloud\.bigquery\b/g,
      /\bfrom\s+google\.cloud\s+import\s+bigquery\b/g,
      /@google-cloud\/bigquery/g,
      /cloud\.google\.com\/go\/bigquery/g,
      /\bbigquery\.Client\s*\(/g,
      /\bbigquery\.NewClient\s*\(/g,
    ],
    astMatchers: [
      { type: "call", name: "bigquery.Client" },
      { type: "construct", name: "BigQuery" },
      { type: "call", name: "BigQuery" },
      { type: "import", name: "google\\.cloud\\.bigquery" },
      { type: "import", name: "@google-cloud/bigquery" },
      { type: "import", name: "cloud\\.google\\.com/go/bigquery" },
    ],
    envVarPatterns: [/^BIGQUERY_[A-Z0-9_]+$/, /^GOOGLE_CLOUD_PROJECT$/],
    envCompanionPatterns: [
      /\bBIGQUERY_[A-Z0-9_]+\b/,
      /\bdataset(?:Id|_id)?\b/i,
      /\.dataset\s*\(/,
      /\bgoogle_bigquery_/i,
    ],
    imagePatterns: [/bigquery/i],
    scanSourceEnv: true,
  },
  {
    kind: "gcs",
    name: "Google Cloud Storage",
    canonicalName: "gcs",
    layer: "storage",
    regexMatchers: [
      /gs:\/\/[^\s"'`]+/gi,
      /\bgoogle\.cloud\.storage\b/g,
      /\bfrom\s+google\.cloud\s+import\s+storage\b/g,
      /@google-cloud\/storage/g,
      /\bstorage\.Client\s*\(/g,
    ],
    astMatchers: [
      { type: "call", name: "storage.Client" },
      { type: "import", name: "google\\.cloud\\.storage" },
      { type: "import", name: "@google-cloud/storage" },
    ],
    envVarPatterns: [/^GCS_BUCKET$/, /^GCS_PREFIX$/, /^GOOGLE_CLOUD_STORAGE_[A-Z0-9_]+$/],
    imagePatterns: [/fake-gcs|gcs-server|(^|[^a-z])gcs([^a-z]|$)/i],
    scanSourceEnv: true,
  },
  {
    kind: "s3",
    name: "Amazon S3",
    canonicalName: "s3",
    layer: "storage",
    regexMatchers: [
      /s3:\/\/[^\s"'`]+/gi,
      /\bboto3\.(?:client|resource)\s*\(\s*["']s3["']/g,
      /@aws-sdk\/client-s3/g,
      /\bS3Client\s*\(/g,
    ],
    astMatchers: [
      { type: "construct", name: "S3Client" },
      { type: "import", name: "@aws-sdk/client-s3" },
    ],
    envVarPatterns: [/^S3_BUCKET$/, /^S3_PREFIX$/, /^AWS_S3_[A-Z0-9_]+$/],
    imagePatterns: [/minio|(^|[^a-z])s3([^a-z]|$)/i],
    scanSourceEnv: true,
  },
  {
    kind: "object-store",
    name: "Object store",
    canonicalName: "object-store",
    layer: "storage",
    regexMatchers: [/\bRAW_STORE_BACKEND\b/g, /\bRAW_STORE_ROOT\b/g, /\bMANIFEST_ROOT\b/g],
    astMatchers: [],
    envVarPatterns: [/^RAW_STORE_BACKEND$/, /^RAW_STORE_ROOT$/, /^MANIFEST_ROOT$/],
    imagePatterns: [/object-store|raw-store/i],
    scanSourceEnv: true,
  },
];
