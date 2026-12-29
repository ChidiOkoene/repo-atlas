import type { RawCall } from "../domain/types.js";
import { LineIndex } from "../util/fs.js";

const GCS_HINT = /\b(?:google\.cloud\.storage|from\s+google\.cloud\s+import\s+storage|@google-cloud\/storage|storage\.Client\s*\(|GCS_BUCKET|GCS_PREFIX|gs:\/\/)/;
const S3_HINT = /\b(?:boto3\.(?:client|resource)\s*\(\s*["']s3["']|@aws-sdk\/client-s3|S3Client\s*\(|S3_BUCKET|S3_PREFIX|s3:\/\/)/;
const RAW_STORE_NAMES = ["RAW_STORE_BACKEND", "RAW_STORE_ROOT", "MANIFEST_ROOT"] as const;

const WRITE_PATTERNS: RegExp[] = [
  /\b(?:upload_from_filename|upload_from_string|upload_from_file|upload_blob)\s*\(/g,
  /\b(?:put_object|upload_file|upload_fileobj)\s*\(/g,
  /\.upload(?:_from_filename|_from_string|_from_file)?\s*\(/g,
  /\bblob\.upload\s*\(/g,
];

const READ_PATTERNS: RegExp[] = [
  /\b(?:download_to_filename|download_as_bytes|download_as_text|download_as_string)\s*\(/g,
  /\b(?:get_object|download_file|download_fileobj)\s*\(/g,
  /\.download(?:_to_filename|_as_bytes|_as_text|_as_string)?\s*\(/g,
  /\blist_blobs\s*\(/g,
];

const URI_PATTERNS: Array<{ regex: RegExp; store: "gcs" | "s3" }> = [
  { regex: /\bgs:\/\/([A-Za-z0-9._-]+)(\/[^\s"'`]*)?/gi, store: "gcs" },
  { regex: /\bs3:\/\/([A-Za-z0-9._-]+)(\/[^\s"'`]*)?/gi, store: "s3" },
];

const BUCKET_ASSIGNMENTS: RegExp[] = [
  /\b(?:GCS_BUCKET|S3_BUCKET|bucket(?:_name)?)\s*[:=]\s*["']([^"']+)["']/gi,
  /\b(?:os\.environ(?:\.get)?|os\.getenv)\(\s*["'](?:GCS_BUCKET|S3_BUCKET)["']\s*(?:,\s*["']([^"']+)["'])?/gi,
  /\bprocess\.env\.(?:GCS_BUCKET|S3_BUCKET)\b(?:\s*\?\?\s*["']([^"']+)["'])?/g,
];

const PREFIX_ASSIGNMENTS: RegExp[] = [
  /\b(?:GCS_PREFIX|S3_PREFIX|prefix)\s*[:=]\s*["']([^"']+)["']/gi,
];

export function extractObjectStoreCalls(
  serviceId: string,
  file: string,
  text: string,
  lines: LineIndex,
): RawCall[] {
  const hint = datastoreHint(text);
  if (!hint) {
    return [];
  }

  const resources = collectResources(text);
  const configNames = RAW_STORE_NAMES.filter((name) => text.includes(name));
  const writes = collectMatches(WRITE_PATTERNS, text);
  const reads = collectMatches(READ_PATTERNS, text);
  const calls: RawCall[] = [];

  for (const match of writes) {
    const resource = resources[0] ?? (configNames[0] ? `config:${configNames[0]}` : undefined);
    calls.push(objectStoreCall(serviceId, file, lines, match.index, "write", hint, resource, 0.9));
  }
  for (const match of reads) {
    const resource = resources[0] ?? (configNames[0] ? `config:${configNames[0]}` : undefined);
    calls.push(objectStoreCall(serviceId, file, lines, match.index, "read", hint, resource, 0.9));
  }

  if (writes.length === 0 && reads.length === 0) {
    for (const name of configNames) {
      const index = text.indexOf(name);
      calls.push(
        objectStoreCall(
          serviceId,
          file,
          lines,
          index >= 0 ? index : 0,
          undefined,
          "object-store",
          `config:${name}`,
          0.55,
        ),
      );
    }
  } else {
    for (const name of configNames) {
      const access = writes.length > 0 && reads.length === 0 ? "write" : reads.length > 0 && writes.length === 0 ? "read" : undefined;
      const index = text.indexOf(name);
      calls.push(
        objectStoreCall(
          serviceId,
          file,
          lines,
          index >= 0 ? index : 0,
          access,
          hint === "gcs" || hint === "s3" ? hint : "object-store",
          `config:${name}`,
          0.7,
        ),
      );
    }
  }

  return calls;
}

function datastoreHint(text: string): string | undefined {
  if (GCS_HINT.test(text)) {
    return "gcs";
  }
  if (S3_HINT.test(text)) {
    return "s3";
  }
  if (RAW_STORE_NAMES.some((name) => text.includes(name))) {
    return "object-store";
  }
  return undefined;
}

function collectResources(text: string): string[] {
  const resources: string[] = [];
  const seen = new Set<string>();
  const add = (value: string | undefined): void => {
    const cleaned = normalizeObjectResource(value);
    if (!cleaned || seen.has(cleaned)) {
      return;
    }
    seen.add(cleaned);
    resources.push(cleaned);
  };

  for (const pattern of URI_PATTERNS) {
    pattern.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.regex.exec(text)) !== null) {
      const bucket = match[1];
      const prefix = match[2]?.replace(/\/+$/, "") ?? "";
      add(prefix && prefix !== "/" ? `${bucket}${prefix}` : bucket);
    }
  }

  const buckets: string[] = [];
  for (const pattern of BUCKET_ASSIGNMENTS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      if (match[1]) {
        buckets.push(match[1]);
      }
    }
  }
  const prefixes: string[] = [];
  for (const pattern of PREFIX_ASSIGNMENTS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      if (match[1]) {
        prefixes.push(match[1].replace(/^\/+|\/+$/g, ""));
      }
    }
  }
  if (buckets.length > 0) {
    for (const bucket of buckets) {
      if (prefixes.length > 0) {
        for (const prefix of prefixes) {
          add(`${bucket}/${prefix}`);
        }
      } else {
        add(bucket);
      }
    }
  }
  return resources;
}

function collectMatches(patterns: RegExp[], text: string): Array<{ index: number }> {
  const matches: Array<{ index: number }> = [];
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      matches.push({ index: match.index });
      if (match[0].length === 0) {
        pattern.lastIndex += 1;
      }
    }
  }
  return matches;
}

function objectStoreCall(
  serviceId: string,
  file: string,
  lines: LineIndex,
  index: number,
  access: "read" | "write" | undefined,
  hint: string,
  resource: string | undefined,
  confidence: number,
): RawCall {
  const line = lines.lineAt(index);
  const call: RawCall = {
    fromServiceId: serviceId,
    protocol: "db",
    targetHint: hint,
    confidence,
    evidence: {
      file,
      line,
      snippet: lines.snippet(line).trim().slice(0, 240),
      extractor: access === "write" ? "source-object-write" : access === "read" ? "source-object-read" : "source-object-store",
    },
  };
  if (access) {
    call.access = access;
    call.contract = `${access}:${resource ?? hint}`;
  }
  if (resource) {
    call.resource = resource;
  }
  return call;
}

export function normalizeObjectResource(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  const cleaned = value.replace(/["'`]/g, "").replace(/^\/+|\/+$/g, "").trim();
  return cleaned.length > 0 ? cleaned : undefined;
}
