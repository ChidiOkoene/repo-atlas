import path from "node:path";
import type { DatastoreKind, DiscoveredRepo, Evidence, InfraNodeHint, QueueKind } from "../domain/types.js";
import { slug, topicSlug } from "../domain/ids.js";
import { warning, type IngestWarning } from "../domain/warnings.js";
import { appendAll } from "../util/append.js";
import { LineIndex, readExtractableText, relativePosix, walkFiles } from "../util/fs.js";
import { evidenceAt, findMatchingBrace, maskTerraform, readIdent, skipWs } from "./text.js";

export interface TerraformParseResult {
  hints: InfraNodeHint[];
  dependsOn: Array<{ from: string; to: string; evidence: Evidence }>;
  warnings: IngestWarning[];
}

interface ResourceClass {
  role: "datastore" | "queue" | "service";
  datastoreKind?: DatastoreKind;
  queueKind?: QueueKind;
}

const RESOURCE_CLASSES: Record<string, ResourceClass> = {
  aws_db_instance: { role: "datastore", datastoreKind: "postgres" },
  aws_rds_cluster: { role: "datastore", datastoreKind: "postgres" },
  aws_dynamodb_table: { role: "datastore", datastoreKind: "dynamodb" },
  aws_elasticache_cluster: { role: "datastore", datastoreKind: "redis" },
  aws_elasticache_replication_group: { role: "datastore", datastoreKind: "redis" },
  aws_docdb_cluster: { role: "datastore", datastoreKind: "mongodb" },
  aws_sqs_queue: { role: "queue", queueKind: "sqs" },
  aws_sns_topic: { role: "queue", queueKind: "sns" },
  aws_msk_cluster: { role: "queue", queueKind: "kafka" },
  aws_ecs_service: { role: "service" },
  aws_lambda_function: { role: "service" },
  google_sql_database_instance: { role: "datastore", datastoreKind: "postgres" },
  google_redis_instance: { role: "datastore", datastoreKind: "redis" },
  google_bigquery_dataset: { role: "datastore", datastoreKind: "bigquery" },
  google_bigquery_table: { role: "datastore", datastoreKind: "bigquery" },
  google_pubsub_topic: { role: "queue", queueKind: "pubsub" },
  google_pubsub_subscription: { role: "queue", queueKind: "pubsub" },
  google_cloud_run_service: { role: "service" },
  google_cloud_run_v2_service: { role: "service" },
  azurerm_postgresql_flexible_server: { role: "datastore", datastoreKind: "postgres" },
  azurerm_mysql_flexible_server: { role: "datastore", datastoreKind: "mysql" },
  azurerm_mssql_server: { role: "datastore", datastoreKind: "mssql" },
  azurerm_cosmosdb_account: { role: "datastore", datastoreKind: "mongodb" },
  azurerm_redis_cache: { role: "datastore", datastoreKind: "redis" },
  azurerm_servicebus_queue: { role: "queue", queueKind: "unknown" },
  azurerm_servicebus_topic: { role: "queue", queueKind: "unknown" },
  azurerm_linux_function_app: { role: "service" },
  kubernetes_deployment: { role: "service" },
  kubernetes_service: { role: "service" },
};

export async function findTerraformFiles(root: string): Promise<string[]> {
  const files = await walkFiles(root);
  return files.filter((file) => path.extname(file).toLowerCase() === ".tf");
}

export function parseTerraformText(
  text: string,
  file: string,
  ownerHint: string | undefined,
  repos: DiscoveredRepo[],
): TerraformParseResult {
  const warnings: IngestWarning[] = [];
  const hints: InfraNodeHint[] = [];
  const dependsOn: TerraformParseResult["dependsOn"] = [];
  if (text.trim().length === 0) {
    return { hints, dependsOn, warnings };
  }

  const masked = maskTerraform(text);
  const lines = new LineIndex(text);
  const seen = new Set<string>();
  let i = 0;
  let foundResource = false;

  while (i < masked.length) {
    i = skipWs(masked, i);
    const ident = readIdent(masked, i);
    if (!ident) {
      i += 1;
      continue;
    }
    if (ident.ident !== "resource") {
      i = ident.next;
      continue;
    }
    const typeTok = readQuoted(masked, skipWs(masked, ident.next));
    if (!typeTok) {
      warnings.push(warning("terraform-parse", "Malformed Terraform resource type", file));
      i = ident.next;
      continue;
    }
    const nameTok = readQuoted(masked, skipWs(masked, typeTok.next));
    if (!nameTok) {
      warnings.push(warning("terraform-parse", `Malformed Terraform resource name for ${typeTok.value}`, file));
      i = typeTok.next;
      continue;
    }
    const braceAt = skipWs(masked, nameTok.next);
    if ((masked[braceAt] ?? "") !== "{") {
      warnings.push(warning("terraform-parse", `Terraform resource ${typeTok.value}.${nameTok.value} is missing a body`, file));
      i = nameTok.next;
      continue;
    }
    const closeAt = findMatchingBrace(masked, braceAt);
    if (closeAt < 0) {
      warnings.push(warning("terraform-parse", `Unclosed Terraform resource ${typeTok.value}.${nameTok.value}`, file));
      i = braceAt + 1;
      continue;
    }

    foundResource = true;
    const classified = RESOURCE_CLASSES[typeTok.value];
    if (!classified) {
      i = closeAt + 1;
      continue;
    }

    const body = masked.slice(braceAt + 1, closeAt);
    const rawName = resourceDisplayName(typeTok.value, nameTok.value, body, file, classified.role);
    const safeName = sanitizeResourceName(rawName, classified.role);
    if (safeName.sanitized) {
      warnings.push(
        warning("sanitized-name", `Sanitized Terraform resource name "${rawName}" to ${safeName.name}`, file),
      );
    }
    const key = `${classified.role}:${safeName.name}`;
    if (seen.has(key)) {
      warnings.push(warning("terraform-duplicate", `Duplicate Terraform resource ${typeTok.value}.${nameTok.value}`, file));
    }
    seen.add(key);

    const evidence = evidenceAt(file, lines, i, "terraform");
    const hint: InfraNodeHint = {
      id: safeName.name,
      name: safeName.name,
      role: classified.role,
      evidence,
    };
    if (classified.role === "datastore") {
      hint.datastoreKind = refineDatastoreKind(classified.datastoreKind ?? "unknown", body);
    }
    if (classified.queueKind) {
      hint.queueKind = classified.queueKind;
    }
    const owner = resolveOwner(ownerHint, body, repos, safeName.name);
    if (classified.role === "service" && !owner) {
      i = closeAt + 1;
      continue;
    }
    if (owner && classified.role !== "service") {
      dependsOn.push({ from: owner, to: safeName.name, evidence });
    }
    if (classified.role === "service" && owner) {
      hint.id = owner;
      hint.name = owner;
    }
    hints.push(hint);
    i = closeAt + 1;
  }

  if (!foundResource && masked.includes("resource")) {
    warnings.push(warning("terraform-parse", "Terraform file looks malformed", file));
  }

  return { hints, dependsOn, warnings };
}

export async function extractTerraform(
  workspace: string,
  repos: DiscoveredRepo[],
): Promise<TerraformParseResult> {
  const files = await findTerraformFiles(workspace);
  const hints: InfraNodeHint[] = [];
  const dependsOn: TerraformParseResult["dependsOn"] = [];
  const warnings: IngestWarning[] = [];

  for (const file of files) {
    const rel = relativePosix(workspace, file);
    try {
      const loaded = await readExtractableText(file);
      if ("skip" in loaded) {
        warnings.push(
          warning(
            loaded.skip === "too-large" ? "file-too-large" : "binary-skip",
            loaded.skip === "too-large" ? "Skipped oversized Terraform file" : "Skipped binary Terraform file",
            rel,
          ),
        );
        continue;
      }
      const owner = ownerFromPath(rel, repos);
      const parsed = parseTerraformText(loaded.text, rel, owner, repos);
      appendAll(hints, parsed.hints);
      appendAll(dependsOn, parsed.dependsOn);
      appendAll(warnings, parsed.warnings);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(warning("terraform-read", `Could not read Terraform file: ${message}`, rel));
    }
  }

  return { hints, dependsOn, warnings };
}

function ownerFromPath(rel: string, repos: DiscoveredRepo[]): string | undefined {
  const sorted = [...repos].sort((a, b) => b.relPath.length - a.relPath.length);
  for (const repo of sorted) {
    if (rel === repo.relPath || rel.startsWith(`${repo.relPath}/`)) {
      return repo.id;
    }
  }
  return undefined;
}

function resolveOwner(
  ownerHint: string | undefined,
  body: string,
  repos: DiscoveredRepo[],
  resourceName: string,
): string | undefined {
  if (ownerHint) {
    return ownerHint;
  }
  const tagged = readTag(body, "Service") ?? readTag(body, "service") ?? readTag(body, "app");
  if (tagged) {
    const match = matchRepo(tagged, repos);
    if (match) {
      return match;
    }
  }
  return matchRepo(resourceName, repos);
}

function matchRepo(value: string, repos: DiscoveredRepo[]): string | undefined {
  const needle = slug(value);
  if (!needle) {
    return undefined;
  }
  for (const repo of repos) {
    if (slug(repo.id) === needle || slug(repo.name) === needle || slug(path.basename(repo.relPath)) === needle) {
      return repo.id;
    }
  }
  return undefined;
}

const GENERIC_DATASTORE_LABELS = new Set(["this", "main", "default", "primary", "self"]);

function resourceDisplayName(
  type: string,
  tfName: string,
  body: string,
  file: string,
  role: "datastore" | "queue" | "service",
): string {
  const named =
    readAttr(body, "name") ??
    readAttr(body, "bucket") ??
    readAttr(body, "function_name") ??
    readAttr(body, "identifier") ??
    readAttr(body, "cluster_identifier") ??
    readAttr(body, "cluster_id") ??
    readAttr(body, "cluster_name") ??
    readTag(body, "Name");
  if (named && named.length > 0) {
    return named;
  }
  if (role === "datastore" && GENERIC_DATASTORE_LABELS.has(tfName.toLowerCase())) {
    const fromAttr = readAttr(body, "dataset_id") ?? readAttr(body, "name") ?? readAttr(body, "instance");
    if (fromAttr && fromAttr.length > 0 && !fromAttr.includes("${") && !fromAttr.includes("var.")) {
      return fromAttr;
    }
    const moduleDirName = path.basename(path.dirname(file)) || "module";
    return `${type}-${moduleDirName}`;
  }
  const fallback = `${type}-${tfName}`;
  if (fallback.endsWith("-this")) {
    const moduleDirName = path.basename(path.dirname(file)) || "module";
    return `${type}-${moduleDirName}`;
  }
  return fallback;
}

function sanitizeResourceName(
  raw: string,
  role: "datastore" | "queue" | "service",
): { name: string; sanitized: boolean } {
  const cleaned = role === "queue" ? topicSlug(raw) : slug(raw);
  if (!cleaned || cleaned.includes("..") || cleaned.includes("/") || cleaned.includes("\\")) {
    return { name: role === "queue" ? "unnamed-queue" : `unnamed-${role}`, sanitized: true };
  }
  return { name: cleaned, sanitized: cleaned !== raw.trim() };
}

function refineDatastoreKind(fallback: DatastoreKind, body: string): DatastoreKind {
  const engine = (readAttr(body, "engine") ?? readAttr(body, "database_version") ?? "").toLowerCase();
  if (engine.includes("postgres")) {
    return "postgres";
  }
  if (engine.includes("mysql") || engine.includes("mariadb")) {
    return "mysql";
  }
  if (engine.includes("redis")) {
    return "redis";
  }
  if (engine.includes("sqlserver") || engine.includes("mssql")) {
    return "mssql";
  }
  return fallback;
}

function readAttr(body: string, key: string): string | undefined {
  let i = 0;
  while (i < body.length) {
    const ident = readIdent(body, i);
    if (!ident) {
      i += 1;
      continue;
    }
    if (ident.ident === key) {
      const eq = skipWs(body, ident.next);
      if ((body[eq] ?? "") === "=") {
        const quoted = readQuoted(body, skipWs(body, eq + 1));
        if (quoted) {
          return quoted.value;
        }
      }
    }
    i = ident.next;
  }
  return undefined;
}

function readTag(body: string, key: string): string | undefined {
  return readAttr(body, key);
}

function readQuoted(text: string, index: number): { value: string; next: number } | undefined {
  const quote = text[index] ?? "";
  if (quote !== '"' && quote !== "'") {
    return undefined;
  }
  let i = index + 1;
  let value = "";
  let escape = false;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (escape) {
      value += ch;
      escape = false;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      escape = true;
      i += 1;
      continue;
    }
    if (ch === quote) {
      return { value, next: i + 1 };
    }
    value += ch;
    i += 1;
  }
  return undefined;
}
