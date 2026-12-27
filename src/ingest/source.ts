import path from "node:path";
import type { Evidence, RawCall } from "../domain/types.js";
import { hostFromUrl } from "../util/classify.js";
import { findLineNumber, lineSnippet, readText, relativePosix, walkFiles } from "../util/fs.js";

const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".js",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".java",
  ".kt",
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
];

const QUEUE_PUBLISH_PATTERNS: RegExp[] = [
  /(?:producer|kafkaProducer|publisher)\.send\s*\(\s*\{[^}]*["']?topic["']?\s*:\s*["']([^"']+)["']/g,
  /\.send\s*\(\s*\{[^}]*["']?topic["']?\s*:\s*["']([^"']+)["']/g,
  /(?:publish|produce)\s*\(\s*["']([a-zA-Z0-9._-]+)["']/g,
];

const QUEUE_SUBSCRIBE_PATTERNS: RegExp[] = [
  /(?:consumer|subscriber)\.subscribe\s*\(\s*\{[^}]*["']?topic["']?\s*:\s*["']([^"']+)["']/g,
  /subscribe\s*\(\s*\{[^}]*["']?topic["']?\s*:\s*["']([^"']+)["']/g,
  /subscribe\s*\(\s*\[\s*["']([^"']+)["']/g,
];

const DB_PATTERNS: Array<{ regex: RegExp; hint: string }> = [
  { regex: /postgres(?:ql)?:\/\/[^\s"'`]+/gi, hint: "postgres" },
  { regex: /mysql:\/\/[^\s"'`]+/gi, hint: "mysql" },
  { regex: /mongodb(?:\+srv)?:\/\/[^\s"'`]+/gi, hint: "mongodb" },
  { regex: /redis:\/\/[^\s"'`]+/gi, hint: "redis" },
  { regex: /\bDATABASE_URL\b/g, hint: "DATABASE_URL" },
  { regex: /\bREDIS_URL\b/g, hint: "REDIS_URL" },
  { regex: /\bnew\s+Pool\s*\(/g, hint: "postgres" },
  { regex: /\bcreatePool\s*\(/g, hint: "postgres" },
];

export async function extractSourceCalls(
  workspace: string,
  serviceId: string,
  repoAbsPath: string,
  env: Record<string, string>,
): Promise<RawCall[]> {
  const files = await walkFiles(repoAbsPath);
  const calls: RawCall[] = [];

  for (const file of files) {
    const ext = path.extname(file).toLowerCase();
    if (!SOURCE_EXTENSIONS.has(ext)) {
      continue;
    }
    const text = await readText(file);
    const rel = relativePosix(workspace, file);
    calls.push(...extractHttpCalls(serviceId, rel, text, env));
    calls.push(...extractQueueCalls(serviceId, rel, text));
    calls.push(...extractDbCalls(serviceId, rel, text, env));
    calls.push(...extractEnvUrlCalls(serviceId, rel, text, env));
  }

  return dedupeCalls(calls);
}

function extractHttpCalls(
  serviceId: string,
  file: string,
  text: string,
  env: Record<string, string>,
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
      const line = findLineNumber(text, match.index);
      const call: RawCall = {
        fromServiceId: serviceId,
        protocol: "http",
        targetHint: resolved.host,
        evidence: makeEvidence(file, line, lineSnippet(text, line), "source-http"),
      };
      if (pattern.methodGroup !== undefined) {
        const method = match[pattern.methodGroup];
        if (method) {
          call.method = method.toUpperCase();
        }
      } else if (/\bmethod\s*:\s*["']POST["']/i.test(text.slice(match.index, match.index + 180))) {
        call.method = "POST";
      }
      if (resolved.path) {
        call.path = resolved.path;
        call.contract = `${call.method ?? "HTTP"} ${resolved.path}`;
      }
      calls.push(call);
    }
  }
  return calls;
}

function extractEnvUrlCalls(
  serviceId: string,
  file: string,
  text: string,
  env: Record<string, string>,
): RawCall[] {
  const calls: RawCall[] = [];
  const patterns = [
    /process\.env\.([A-Z0-9_]+)/g,
    /os\.environ(?:\.get)?\(\s*["']([A-Z0-9_]+)["']/g,
    /os\.environ\[\s*["']([A-Z0-9_]+)["']\s*\]/g,
  ];
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const envName = match[1];
      if (!envName || !/(URL|HOST|ENDPOINT|BASE)/.test(envName)) {
        continue;
      }
      const value = env[envName];
      if (!value) {
        continue;
      }
      const host = hostFromUrl(value);
      if (!host) {
        continue;
      }
      const line = findLineNumber(text, match.index);
      calls.push({
        fromServiceId: serviceId,
        protocol: protocolForEnv(envName, value),
        targetHint: host,
        evidence: makeEvidence(file, line, lineSnippet(text, line), "source-env"),
      });
    }
  }
  return calls;
}

function extractQueueCalls(serviceId: string, file: string, text: string): RawCall[] {
  const calls: RawCall[] = [];
  collectTopicMatches(calls, serviceId, file, text, QUEUE_PUBLISH_PATTERNS, "publish");
  collectTopicMatches(calls, serviceId, file, text, QUEUE_SUBSCRIBE_PATTERNS, "subscribe");
  return calls;
}

function collectTopicMatches(
  calls: RawCall[],
  serviceId: string,
  file: string,
  text: string,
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
      const line = findLineNumber(text, match.index);
      calls.push({
        fromServiceId: serviceId,
        protocol: "queue",
        targetHint: topic,
        contract: `${action}:${topic}`,
        evidence: makeEvidence(
          file,
          line,
          lineSnippet(text, line),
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
): RawCall[] {
  const calls: RawCall[] = [];
  for (const pattern of DB_PATTERNS) {
    pattern.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.regex.exec(text)) !== null) {
      let hint = pattern.hint;
      if (hint === "DATABASE_URL" && env.DATABASE_URL) {
        hint = hostFromUrl(env.DATABASE_URL) ?? "postgres";
      } else if (hint === "REDIS_URL" && env.REDIS_URL) {
        hint = hostFromUrl(env.REDIS_URL) ?? "redis";
      }
      const line = findLineNumber(text, match.index);
      calls.push({
        fromServiceId: serviceId,
        protocol: "db",
        targetHint: hint,
        evidence: makeEvidence(file, line, lineSnippet(text, line), "source-db"),
      });
    }
  }
  return calls;
}

function resolveTarget(
  rawTarget: string,
  env: Record<string, string>,
): { host: string; path?: string } | undefined {
  let candidate = rawTarget.trim();
  candidate = candidate.replace(/\$\{(?:process\.env\.)?([A-Z0-9_]+)\}/g, (_all, key: string) => env[key] ?? "");
  candidate = candidate.replace(/\{([A-Z0-9_]+)\}/g, (_all, key: string) => env[key] ?? `{${key}}`);

  if (/^[A-Z0-9_]+$/.test(candidate) && env[candidate]) {
    candidate = env[candidate] ?? candidate;
  }

  const host = hostFromUrl(candidate);
  if (!host) {
    if (candidate.startsWith("/")) {
      return undefined;
    }
    return undefined;
  }

  let pathName: string | undefined;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
      pathName = new URL(candidate.replace(/\{[^}]+\}/g, "param")).pathname.replace(/\/param\b/g, "/{id}");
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

  return pathName && pathName !== "/" ? { host, path: pathName } : { host };
}

function protocolForEnv(envName: string, value: string): RawCall["protocol"] {
  if (/DATABASE|POSTGRES|MYSQL|REDIS|MONGO/.test(envName) || /^(postgres|mysql|redis|mongodb)/.test(value)) {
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
