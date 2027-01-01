import { stat } from "node:fs/promises";
import path from "node:path";
import type { Evidence, RawCall, TestEvidenceMode } from "../domain/types.js";
import { warning, type IngestWarning } from "../domain/warnings.js";
import { detectorForEnvName, envNameLooksLikeDatastore, matchDatastoreDetectors } from "../registry/datastores.js";
import { findPrismaProvider } from "./attribution.js";
import { tagDatastoreAccess } from "./dataflow.js";
import { extractObjectStoreCalls } from "./objectstore.js";
import { appendAll } from "../util/append.js";
import { hostFromUrl, portFromUrl } from "../util/classify.js";
import { getMaxExtractBytes, LineIndex, readTextIfSource, relativePosix, walkFiles } from "../util/fs.js";

const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".js",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".java",
  ".kt",
  ".rs",
  ".ipynb",
]);

const HTTP_CALL_PATTERNS: Array<{ regex: RegExp; methodGroup?: number; urlGroup: number }> = [
  { regex: /\bfetch\s*\(\s*[`'"]([^`'"]+)[`'"]/g, urlGroup: 1 },
  { regex: /\bfetch\s*\(\s*`([^`]+)`/g, urlGroup: 1 },
  { regex: /\baxios\.(get|post|put|patch|delete)\s*\(\s*[`'"]([^`'"]+)[`'"]/g, methodGroup: 1, urlGroup: 2 },
  { regex: /\baxios\.(get|post|put|patch|delete)\s*\(\s*`([^`]+)`/g, methodGroup: 1, urlGroup: 2 },
  { regex: /\bhttpx\.(get|post|put|patch|delete)\s*\(\s*[fF]?[`'"]([^`'"]+)[`'"]/g, methodGroup: 1, urlGroup: 2 },
  { regex: /\bhttpx\.(get|post|put|patch|delete)\s*\(\s*\n\s*[fF]?[`'"]([^`'"]+)[`'"]/g, methodGroup: 1, urlGroup: 2 },
  { regex: /\brequests\.(get|post|put|patch|delete)\s*\(\s*[fF]?[`'"]([^`'"]+)[`'"]/g, methodGroup: 1, urlGroup: 2 },
  { regex: /\b(?:client|httpClient|api)\.(get|post|put|patch|delete)\s*\(\s*[`'"]([^`'"]+)[`'"]/g, methodGroup: 1, urlGroup: 2 },
  { regex: /\bhttp\.Get\s*\(\s*[`'"]([^`'"]+)[`'"]/g, urlGroup: 1 },
  { regex: /\bhttp\.NewRequest\s*\(\s*[`'"]([A-Za-z]+)[`'"]\s*,\s*[`'"]([^`'"]+)[`'"]/g, methodGroup: 1, urlGroup: 2 },
];

const QUEUE_PUBLISH_PATTERNS: RegExp[] = [
  /(?:producer|kafkaProducer|publisher)\.send\s*\(\s*\{[^}]*["']?topic["']?\s*:\s*["']([^"']+)["']/g,
  /\.send\s*\(\s*\{[^}]*["']?topic["']?\s*:\s*["']([^"']+)["']/g,
  /(?:publish|produce)\s*\(\s*["']([a-zA-Z0-9._-]+)["']/g,
  /\.produce\s*\(\s*["']([a-zA-Z0-9._-]+)["']/g,
];

const QUEUE_SUBSCRIBE_PATTERNS: RegExp[] = [
  /(?:consumer|subscriber)\.subscribe\s*\(\s*\{[^}]*["']?topic["']?\s*:\s*["']([^"']+)["']/g,
  /subscribe\s*\(\s*\{[^}]*["']?topic["']?\s*:\s*["']([^"']+)["']/g,
  /subscribe\s*\(\s*\[\s*["']([^"']+)["']/g,
];

const GENERIC_DB_PATTERNS: Array<{ regex: RegExp; hint: string }> = [
  { regex: /\bDATABASE_URL\b/g, hint: "DATABASE_URL" },
  { regex: /\bREDIS_URL\b/g, hint: "REDIS_URL" },
  { regex: /\bprisma\b|\bPrismaClient\b/g, hint: "prisma" },
];

export interface SourceExtractResult {
  calls: RawCall[];
  warnings: IngestWarning[];
}

export async function extractSourceCalls(
  workspace: string,
  serviceId: string,
  repoAbsPath: string,
  env: Record<string, string>,
  testEvidence: TestEvidenceMode = "downweight",
): Promise<SourceExtractResult> {
  const files = await walkFiles(repoAbsPath);
  const calls: RawCall[] = [];
  const warnings: IngestWarning[] = [];
  const prismaProvider = await findPrismaProvider(repoAbsPath);
  const sourceFiles: Array<{ rel: string; units: Array<{ text: string; lineOffset: number }> }> = [];

  for (const file of files) {
    const ext = path.extname(file).toLowerCase();
    if (!SOURCE_EXTENSIONS.has(ext)) {
      continue;
    }
    const rel = relativePosix(workspace, file);
    try {
      const info = await stat(file);
      if (info.size > getMaxExtractBytes()) {
        warnings.push(warning("file-too-large", `Skipped source file larger than ${getMaxExtractBytes()} bytes`, rel));
        continue;
      }
      const raw = await readTextIfSource(file);
      if (raw === undefined) {
        warnings.push(warning("binary-skip", "Skipped binary source file", rel));
        continue;
      }
      const units = ext === ".ipynb" ? notebookCodeUnits(raw, rel, warnings) : [{ text: raw, lineOffset: 0 }];
      sourceFiles.push({ rel, units });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(warning("source-read", `Could not read source file: ${message}`, rel));
    }
  }

  const resolvedEnv = {
    ...collectEnvDefaults(sourceFiles.flatMap((item) => item.units.map((unit) => unit.text)).join("\n")),
    ...env,
  };

  for (const { rel, units } of sourceFiles) {
    try {
      for (const unit of units) {
        const lines = new LineIndex(unit.text);
        const fileCalls: RawCall[] = [];
        appendAll(fileCalls, extractHttpCalls(serviceId, rel, unit.text, resolvedEnv, lines));
        appendAll(fileCalls, extractQueueCalls(serviceId, rel, unit.text, lines));
        const dbCalls = extractDbCalls(serviceId, rel, unit.text, resolvedEnv, lines, prismaProvider);
        appendAll(fileCalls, dbCalls);
        appendAll(fileCalls, tagDatastoreAccess(serviceId, rel, unit.text, lines, dbCalls));
        appendAll(fileCalls, extractObjectStoreCalls(serviceId, rel, unit.text, lines));
        appendAll(fileCalls, extractEnvUrlCalls(serviceId, rel, unit.text, resolvedEnv, lines));
        appendAll(calls, applyTestEvidence(fileCalls, rel, testEvidence, unit.lineOffset));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(warning("source-read", `Could not read source file: ${message}`, rel));
    }
  }

  return { calls: dedupeCalls(calls), warnings };
}

function notebookCodeUnits(
  raw: string,
  rel: string,
  warnings: IngestWarning[],
): Array<{ text: string; lineOffset: number }> {
  try {
    const parsed = JSON.parse(raw) as { cells?: Array<{ cell_type?: string; source?: string[] | string }> };
    const cells = Array.isArray(parsed.cells) ? parsed.cells : [];
    const units: Array<{ text: string; lineOffset: number }> = [];
    for (const cell of cells) {
      if (cell.cell_type !== "code") {
        continue;
      }
      const source = Array.isArray(cell.source) ? cell.source.join("") : (cell.source ?? "");
      if (!source.trim()) {
        continue;
      }
      const firstLine = source.split(/\r?\n/).find((line) => line.trim().length > 0) ?? source;
      const index = raw.indexOf(JSON.stringify(firstLine).slice(1, -1));
      const lineOffset = index >= 0 ? raw.slice(0, index).split(/\r?\n/).length - 1 : 0;
      units.push({ text: source, lineOffset });
    }
    return units;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnings.push(warning("notebook-parse", `Could not parse notebook: ${message}`, rel));
    return [];
  }
}

function applyTestEvidence(
  calls: RawCall[],
  rel: string,
  mode: TestEvidenceMode,
  lineOffset: number,
): RawCall[] {
  const testFile = isTestFile(rel);
  if (testFile && mode === "exclude") {
    return [];
  }
  return calls.map((call) => {
    const next: RawCall = {
      ...call,
      evidence: {
        ...call.evidence,
        line: call.evidence.line + lineOffset,
      },
    };
    if (testFile && mode === "downweight") {
      next.confidence = Math.min(call.confidence ?? 0.6, 0.35);
    }
    return next;
  });
}

function isTestFile(rel: string): boolean {
  const posix = rel.split(path.sep).join("/");
  return (
    /(^|\/)(tests?|__tests__|spec)\//.test(posix) ||
    /\.(?:test|spec)\.[^.]+$/.test(posix) ||
    /(^|\/)test_[^/]+\.py$/.test(posix) ||
    /_test\.go$/.test(posix)
  );
}

function collectEnvDefaults(text: string): Record<string, string> {
  const defaults: Record<string, string> = {};
  const patterns = [
    /os\.getenv\(\s*["']([A-Z0-9_]+)["']\s*,\s*["']([^"']+)["']/g,
    /os\.environ\.get\(\s*["']([A-Z0-9_]+)["']\s*,\s*["']([^"']+)["']/g,
    /process\.env\.([A-Z0-9_]+)\s*(?:\?\?|\|\|)\s*["']([^"']+)["']/g,
    /process\.env\[\s*["']([A-Z0-9_]+)["']\s*\]\s*(?:\?\?|\|\|)\s*["']([^"']+)["']/g,
    /import\.meta\.env\.([A-Z0-9_]+)\s*(?:\?\?|\|\|)\s*["']([^"']+)["']/g,
  ];
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const name = match[1];
      const value = match[2];
      if (name && value && defaults[name] === undefined) {
        defaults[name] = value;
      }
    }
  }
  return defaults;
}

function extractHttpCalls(
  serviceId: string,
  file: string,
  text: string,
  env: Record<string, string>,
  lines: LineIndex,
): RawCall[] {
  const calls: RawCall[] = [];
  for (const pattern of HTTP_CALL_PATTERNS) {
    pattern.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.regex.exec(text)) !== null) {
      const rawTarget = match[pattern.urlGroup];
      if (!rawTarget) {
        continue;
      }
      const resolved = resolveTarget(rawTarget, env);
      if (!resolved) {
        continue;
      }
      const line = lines.lineAt(match.index);
      const call: RawCall = {
        fromServiceId: serviceId,
        protocol: "http",
        targetHint: resolved.host,
        evidence: makeEvidence(file, line, lines.snippet(line), "source-http"),
      };
      if (pattern.methodGroup !== undefined) {
        const method = match[pattern.methodGroup];
        if (method) {
          call.method = method.toUpperCase();
        }
      } else if (pattern.regex.source.includes("http\\.Get")) {
        call.method = "GET";
      } else {
        const method = detectFetchMethod(text.slice(match.index, match.index + 240));
        if (method) {
          call.method = method;
        }
      }
      if (resolved.path) {
        call.path = resolved.path;
        call.contract = `${call.method ?? "HTTP"} ${resolved.path}`;
      }
      if (resolved.port !== undefined) {
        call.port = resolved.port;
      }
      calls.push(call);
    }
  }
  return calls;
}

function detectFetchMethod(window: string): string | undefined {
  const match = window.match(/\bmethod\s*:\s*["']([A-Za-z]+)["']/);
  return match?.[1]?.toUpperCase();
}

function extractEnvUrlCalls(
  serviceId: string,
  file: string,
  text: string,
  env: Record<string, string>,
  lines: LineIndex,
): RawCall[] {
  const calls: RawCall[] = [];
  const patterns = [
    /process\.env\.([A-Z0-9_]+)/g,
    /process\.env\[\s*["']([A-Z0-9_]+)["']\s*\]/g,
    /os\.environ(?:\.get)?\(\s*["']([A-Z0-9_]+)["']/g,
    /os\.environ\[\s*["']([A-Z0-9_]+)["']\s*\]/g,
    /os\.getenv\(\s*["']([A-Z0-9_]+)["']/g,
    /import\.meta\.env\.([A-Z0-9_]+)/g,
  ];
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const envName = match[1];
      if (!envName || !isHttpEnvName(envName)) {
        continue;
      }
      const value = env[envName];
      if (!value) {
        continue;
      }
      const host = hostFromUrl(value);
      if (!host || !looksLikeHttpDestination(envName, value, host)) {
        continue;
      }
      const line = lines.lineAt(match.index);
      const port = portFromUrl(value);
      calls.push({
        fromServiceId: serviceId,
        protocol: protocolForEnv(envName, value),
        targetHint: host,
        ...(port !== undefined ? { port } : {}),
        evidence: makeEvidence(file, line, lines.snippet(line), "source-env"),
      });
    }
  }
  return calls;
}

const KAFKA_CLIENT = /\b(?:confluent_kafka|kafkajs|node-rdkafka|rdkafka|sarama|kafka-python|aiokafka|KafkaProducer|KafkaConsumer)\b/;

function extractQueueCalls(serviceId: string, file: string, text: string, lines: LineIndex): RawCall[] {
  const calls: RawCall[] = [];
  collectTopicMatches(calls, serviceId, file, text, lines, QUEUE_PUBLISH_PATTERNS, "publish");
  collectTopicMatches(calls, serviceId, file, text, lines, QUEUE_SUBSCRIBE_PATTERNS, "subscribe");
  if (calls.length === 0 && KAFKA_CLIENT.test(text)) {
    const publishes = /\b(?:Producer|KafkaProducer|producer)\b/.test(text);
    const subscribes = /\b(?:Consumer|KafkaConsumer|consumer)\b/.test(text);
    const line = firstMatchLine(text, KAFKA_CLIENT, lines);
    if (publishes) {
      calls.push({
        fromServiceId: serviceId,
        protocol: "queue",
        targetHint: "kafka",
        contract: "publish:kafka",
        evidence: makeEvidence(file, line, lines.snippet(line), "source-queue-publish"),
      });
    }
    if (subscribes) {
      calls.push({
        fromServiceId: serviceId,
        protocol: "queue",
        targetHint: "kafka",
        contract: "subscribe:kafka",
        evidence: makeEvidence(file, line, lines.snippet(line), "source-queue-subscribe"),
      });
    }
  }
  return calls;
}

function firstMatchLine(text: string, pattern: RegExp, lines: LineIndex): number {
  const match = pattern.exec(text);
  pattern.lastIndex = 0;
  return match ? lines.lineAt(match.index) : 1;
}

function collectTopicMatches(
  calls: RawCall[],
  serviceId: string,
  file: string,
  text: string,
  lines: LineIndex,
  patterns: RegExp[],
  action: "publish" | "subscribe",
): void {
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const topic = match[1];
      if (!topic || topic.length < 2) {
        continue;
      }
      const line = lines.lineAt(match.index);
      calls.push({
        fromServiceId: serviceId,
        protocol: "queue",
        targetHint: topic,
        contract: `${action}:${topic}`,
        evidence: makeEvidence(
          file,
          line,
          lines.snippet(line),
          action === "publish" ? "source-queue-publish" : "source-queue-subscribe",
        ),
      });
    }
  }
}

function extractDbCalls(
  serviceId: string,
  file: string,
  text: string,
  env: Record<string, string>,
  lines: LineIndex,
  prismaProvider: string | undefined,
): RawCall[] {
  const calls: RawCall[] = [];
  for (const pattern of GENERIC_DB_PATTERNS) {
    pattern.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.regex.exec(text)) !== null) {
      let hint = pattern.hint;
      if (hint === "DATABASE_URL" && env.DATABASE_URL) {
        hint = datastoreHintFromUrl(env.DATABASE_URL) ?? hostFromUrl(env.DATABASE_URL) ?? "DATABASE_URL";
      } else if (hint === "REDIS_URL" && env.REDIS_URL) {
        hint = hostFromUrl(env.REDIS_URL) ?? "redis";
      } else if (hint === "prisma") {
        hint = prismaProvider ?? "prisma";
      }
      const line = lines.lineAt(match.index);
      calls.push({
        fromServiceId: serviceId,
        protocol: "db",
        targetHint: hint,
        evidence: makeEvidence(file, line, lines.snippet(line), "source-db"),
      });
    }
  }

  const objectStoreClient = hasObjectStoreClient(text);
  for (const match of matchDatastoreDetectors(text)) {
    if (isObjectStoreUriMatch(text, match.index) && (!objectStoreClient || isPlaceholderObjectUri(text, match.index))) {
      continue;
    }
    const line = lines.lineAt(match.index);
    calls.push({
      fromServiceId: serviceId,
      protocol: "db",
      targetHint: match.hint,
      evidence: makeEvidence(file, line, lines.snippet(line), "source-db"),
    });
  }
  return calls;
}

const PLACEHOLDER_OBJECT_CONNECTIONS = new Set([
  "aws_default",
  "s3_default",
  "google_cloud_default",
  "conn_id",
  "aws_conn_id",
  "s3_conn_id",
  "gcp_conn_id",
]);

const PLACEHOLDER_OBJECT_BUCKETS = new Set(["bucket", "my-bucket", "my_bucket", "example", "example-bucket", "example_bucket"]);

function hasObjectStoreClient(text: string): boolean {
  return (
    /\bboto3\.(?:client|resource)\s*\(\s*["']s3["']/.test(text) ||
    /\bS3Client\s*\(/.test(text) ||
    /@aws-sdk\/client-s3/.test(text) ||
    /\bgoogle\.cloud\.storage\b/.test(text) ||
    /\bfrom\s+google\.cloud\s+import\s+storage\b/.test(text) ||
    /@google-cloud\/storage/.test(text) ||
    /\bstorage\.Client\s*\(/.test(text) ||
    /\bObjectStoragePath\s*\(/.test(text)
  );
}

function isObjectStoreUriMatch(text: string, index: number): boolean {
  const slice = text.slice(index, index + 5).toLowerCase();
  return slice.startsWith("s3://") || slice.startsWith("gs://");
}

function isPlaceholderObjectUri(text: string, index: number): boolean {
  const window = text.slice(index, index + 160);
  const match = window.match(/^(?:s3|gs):\/\/(?:([^/@\s"'`]+)@)?([^/\s"'`]+)/i);
  const connection = match?.[1]?.toLowerCase();
  const bucket = match?.[2]?.toLowerCase();
  if (connection && PLACEHOLDER_OBJECT_CONNECTIONS.has(connection)) {
    return true;
  }
  return Boolean(bucket && PLACEHOLDER_OBJECT_BUCKETS.has(bucket));
}

function isDocumentationHost(host: string): boolean {
  const value = host.toLowerCase();
  return (
    value === "example.com" ||
    value.endsWith(".example.com") ||
    value === "example.org" ||
    value.endsWith(".example.org") ||
    value === "example.net" ||
    value.endsWith(".example.net") ||
    value === "example.invalid" ||
    value.endsWith(".example.invalid")
  );
}

function resolveTarget(
  rawTarget: string,
  env: Record<string, string>,
): { host: string; path?: string; port?: number } | undefined {
  let candidate = rawTarget.trim();
  candidate = candidate.replace(/\$\{(?:process\.env\.)?([A-Z0-9_]+)\}/g, (_all, key: string) => env[key] ?? "");
  candidate = candidate.replace(/\{([A-Z0-9_]+)\}/g, (_all, key: string) => env[key] ?? `{${key}}`);

  if (/^[A-Z0-9_]+$/.test(candidate) && env[candidate]) {
    candidate = env[candidate] ?? candidate;
  }

  const host = hostFromUrl(candidate);
  if (!host || isDocumentationHost(host)) {
    return undefined;
  }

  let pathName: string | undefined;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
      const originalPath = candidate.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, "");
      if (originalPath.startsWith("/")) {
        pathName = originalPath.split("?")[0];
      }
    } else {
      const slash = candidate.indexOf("/");
      if (slash >= 0) {
        pathName = candidate.slice(slash);
      }
    }
  } catch {
    pathName = undefined;
  }

  const port = portFromUrl(candidate);
  if (pathName && pathName !== "/") {
    return port !== undefined ? { host, path: pathName, port } : { host, path: pathName };
  }
  return port !== undefined ? { host, port } : { host };
}

function isHttpEnvName(envName: string): boolean {
  return /(URL|HOST|ENDPOINT|BASE)/.test(envName) || /^(NEXT_PUBLIC_|EXPO_PUBLIC_)/.test(envName);
}

function looksLikeHttpDestination(envName: string, value: string, host: string): boolean {
  if (/(URL|HOST|ENDPOINT|BASE)/.test(envName)) {
    return true;
  }
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value.trim()) || host.includes(".");
}

function datastoreHintFromUrl(value: string): string | undefined {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.startsWith("postgres://") || trimmed.startsWith("postgresql://")) {
    return "postgres";
  }
  if (trimmed.startsWith("mysql://")) {
    return "mysql";
  }
  if (trimmed.startsWith("mongodb://") || trimmed.startsWith("mongodb+srv://")) {
    return "mongodb";
  }
  if (trimmed.startsWith("redis://")) {
    return "redis";
  }
  return undefined;
}

function protocolForEnv(envName: string, value: string): RawCall["protocol"] {
  if (
    envNameLooksLikeDatastore(envName) ||
    /^(postgres|mysql|redis|mongodb|qdrant)/.test(value) ||
    detectorForEnvName(envName, value)
  ) {
    return "db";
  }
  if (/KAFKA|QUEUE|TOPIC|BROKER/.test(envName)) {
    return "queue";
  }
  return "http";
}

function makeEvidence(file: string, line: number, snippet: string, extractor: string): Evidence {
  return {
    file,
    line,
    snippet: snippet.trim().slice(0, 240),
    extractor,
  };
}

function dedupeCalls(calls: RawCall[]): RawCall[] {
  const seen = new Set<string>();
  const result: RawCall[] = [];
  for (const call of calls) {
    const key = [
      call.fromServiceId,
      call.protocol,
      call.targetHint,
      call.method ?? "",
      call.path ?? "",
      call.contract ?? "",
      call.evidence.file,
      String(call.evidence.line),
      call.evidence.extractor,
    ].join("|");
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(call);
  }
  return result;
}
