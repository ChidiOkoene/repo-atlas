import path from "node:path";
import type { Endpoint, IngestInventory, InfraNodeHint, RawCall } from "../domain/types.js";
import { warning, type IngestWarning } from "../domain/warnings.js";
import { extractGraphqlContracts } from "../extractors/graphql.js";
import { extractGrpcClientCalls, extractProtobufContracts, type ProtoServiceRef } from "../extractors/protobuf.js";
import { extractTerraform } from "../extractors/terraform.js";
import { appendAll } from "../util/append.js";
import { configureScan, pathExists, readText, resetScanRuntime } from "../util/fs.js";
import { findComposeFiles, isOverrideComposeFile, parseComposeFile } from "./compose.js";
import { hiddenToolingServiceNames, type ComposeToolingSighting } from "./tooling.js";
import { discoverRepos, readWorkspaceConfig } from "./discover.js";
import { findKubernetesFiles, parseKubernetesFile } from "./kubernetes.js";
import { findOpenApiFiles, parseOpenApiFile } from "./openapi.js";
import { extractDbtCalls, extractWorkflowCalls } from "./dataflow.js";
import { extractSourceCalls } from "./source.js";

export interface IngestOptions {
  includeTooling?: boolean;
}

export async function ingestWorkspace(workspaceInput: string, options: IngestOptions = {}): Promise<IngestInventory> {
  const workspace = path.resolve(workspaceInput);
  if (!(await pathExists(workspace))) {
    throw new Error(`Workspace not found: ${workspace}`);
  }

  const warnings: IngestWarning[] = [];
  const config = await readWorkspaceConfig(workspace, warnings);
  resetScanRuntime();
  configureScan({
    ...(config.maxFileBytes !== undefined ? { maxFileBytes: config.maxFileBytes } : {}),
    onProgress: (visited, currentPath) => {
      if (!process.env.VITEST) {
        process.stderr.write(`repo-atlas: scanned ${visited} files (at ${currentPath})\n`);
      }
    },
  });
  const discovered = await discoverRepos(workspace);
  appendAll(warnings, discovered.warnings);
  const repos = discovered.repos;
  const firm = config.firm ?? path.basename(workspace);

  if (repos.length === 0) {
    warnings.push(warning("no-services", "Workspace yielded 0 services"));
  }

  const hints: InfraNodeHint[] = [];
  const envByService: Record<string, Record<string, string>> = {};
  const dependsOn: IngestInventory["dependsOn"] = [];
  const portsByService: Record<string, number[]> = {};
  let composeAliases: Record<string, string> = {};
  const composeSightings: ComposeToolingSighting[] = [];
  const includeTooling = options.includeTooling === true || config.includeTooling === true;

  const composeRoots = [workspace, ...repos.map((repo) => repo.absPath)];
  for (const composeFile of await findComposeFiles(composeRoots)) {
    try {
      const parsed = await parseComposeFile(workspace, composeFile);
      appendAll(warnings, parsed.warnings);
      mergeHints(hints, parsed.hints);
      mergeEnv(envByService, parsed.envByService);
      appendAll(dependsOn, parsed.dependsOn);
      mergePorts(portsByService, parsed.portsByService);
      composeAliases = { ...composeAliases, ...parsed.aliases };
      const override = isOverrideComposeFile(composeFile);
      for (const hint of parsed.hints) {
        composeSightings.push({
          name: hint.id,
          image: parsed.imagesByService[hint.id] ?? "",
          profiles: parsed.profilesByService[hint.id] ?? [],
          overrideOnly: override,
          role: hint.role,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(warning("compose-parse", `Failed to parse Compose file: ${message}`, composeFile));
    }
  }

  const hiddenTooling = hiddenToolingServiceNames(composeSightings, includeTooling);
  if (hiddenTooling.size > 0) {
    for (let i = hints.length - 1; i >= 0; i -= 1) {
      const hint = hints[i];
      if (hint && hiddenTooling.has(hint.id)) {
        hints.splice(i, 1);
      }
    }
    for (let i = dependsOn.length - 1; i >= 0; i -= 1) {
      const edge = dependsOn[i];
      if (edge && (hiddenTooling.has(edge.from) || hiddenTooling.has(edge.to))) {
        dependsOn.splice(i, 1);
      }
    }
    for (const name of hiddenTooling) {
      delete envByService[name];
      delete portsByService[name];
      delete composeAliases[name];
    }
  }

  for (const k8sFile of await findKubernetesFiles(workspace)) {
    try {
      const parsed = await parseKubernetesFile(workspace, k8sFile);
      appendAll(warnings, parsed.warnings);
      mergeHints(hints, parsed.hints);
      mergeEnv(envByService, parsed.envByService);
      appendAll(dependsOn, parsed.dependsOn);
      mergePorts(portsByService, parsed.portsByService);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(warning("k8s-parse", `Failed to parse Kubernetes file: ${message}`, k8sFile));
    }
  }

  const endpoints: Endpoint[] = [];
  const calls: RawCall[] = [];
  const protoServices: ProtoServiceRef[] = [];

  try {
    const terraform = await extractTerraform(workspace, repos);
    appendAll(warnings, terraform.warnings);
    mergeHints(hints, terraform.hints);
    appendAll(dependsOn, terraform.dependsOn);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnings.push(warning("terraform-parse", `Failed to parse Terraform files: ${message}`));
  }

  for (const repo of repos) {
    const dotenv = await readDotEnv(repo.absPath);
    if (Object.keys(dotenv).length === 0) {
      continue;
    }
    for (const key of [repo.id, path.basename(repo.relPath), repo.name]) {
      envByService[key] = { ...dotenv, ...(envByService[key] ?? {}) };
    }
  }

  for (const [index, repo] of repos.entries()) {
    if (!process.env.VITEST) {
      process.stderr.write(`repo-atlas: ingesting ${repo.relPath} (${index + 1}/${repos.length})\n`);
    }
    try {
      const openApiFiles = await findOpenApiFiles(repo.absPath);
      for (const file of openApiFiles) {
        const parsed = await parseOpenApiFile(workspace, repo.id, file);
        appendAll(endpoints, parsed.endpoints);
        appendAll(warnings, parsed.warnings);
      }
      const protobuf = await extractProtobufContracts(workspace, repo.id, repo.absPath);
      appendAll(endpoints, protobuf.endpoints);
      appendAll(protoServices, protobuf.services);
      appendAll(warnings, protobuf.warnings);
      const graphql = await extractGraphqlContracts(workspace, repo.id, repo.absPath);
      appendAll(endpoints, graphql.endpoints);
      appendAll(warnings, graphql.warnings);
      const env = envByService[repo.id] ?? envByService[path.basename(repo.relPath)] ?? envByService[repo.name] ?? {};
      const extracted = await extractSourceCalls(workspace, repo.id, repo.absPath, env, config.testEvidence ?? "downweight");
      appendAll(calls, extracted.calls);
      appendAll(warnings, extracted.warnings);
      const dbt = await extractDbtCalls(workspace, repo.id, repo.absPath, {
        includeGenerated: config.dbt?.includeGenerated === true,
      });
      appendAll(calls, dbt.calls);
      appendAll(warnings, dbt.warnings);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(warning("repo-ingest", `Failed to ingest repository: ${message}`, repo.relPath));
    }
  }

  try {
    const workflows = await extractWorkflowCalls(
      workspace,
      repos.map((repo) => ({ id: repo.id, absPath: repo.absPath })),
    );
    appendAll(calls, workflows.calls);
    appendAll(warnings, workflows.warnings);
    for (const call of workflows.calls) {
      if (!repos.some((repo) => repo.id === call.fromServiceId) && !hints.some((hint) => hint.id === call.fromServiceId)) {
        hints.push({
          id: call.fromServiceId,
          name: call.fromServiceId,
          role: "service",
          evidence: call.evidence,
        });
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnings.push(warning("workflow-parse", `Failed to scan workflow files: ${message}`));
  }

  for (const repo of repos) {
    try {
      const grpcClients = await extractGrpcClientCalls(workspace, repo.id, repo.absPath, protoServices, repos);
      appendAll(calls, grpcClients.calls);
      appendAll(warnings, grpcClients.warnings);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(warning("grpc-client", `Failed to scan gRPC clients: ${message}`, repo.relPath));
    }
  }

  return {
    workspace,
    firm,
    repos,
    infraHints: hints,
    endpoints,
    calls,
    envByService,
    dependsOn,
    portsByService,
    warnings,
    ...(config.overrides ? { overrides: config.overrides } : {}),
    ...(config.aliases || Object.keys(composeAliases).length > 0
      ? { aliases: { ...composeAliases, ...(config.aliases ?? {}) } }
      : {}),
  };
}

async function readDotEnv(repoPath: string): Promise<Record<string, string>> {
  const envPath = path.join(repoPath, ".env");
  if (!(await pathExists(envPath))) {
    return {};
  }
  const text = await readText(envPath);
  const result: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key) {
      result[key] = value;
    }
  }
  return result;
}

function mergeHints(target: InfraNodeHint[], incoming: InfraNodeHint[]): void {
  for (const hint of incoming) {
    const existing = target.find((item) => item.id === hint.id);
    if (!existing) {
      target.push(hint);
      continue;
    }
    if (existing.role === "service" && hint.role !== "service") {
      existing.role = hint.role;
      if (hint.datastoreKind) {
        existing.datastoreKind = hint.datastoreKind;
      }
      if (hint.layer) {
        existing.layer = hint.layer;
      }
      if (hint.queueKind) {
        existing.queueKind = hint.queueKind;
      }
    }
  }
}

function mergeEnv(
  target: Record<string, Record<string, string>>,
  incoming: Record<string, Record<string, string>>,
): void {
  for (const [service, env] of Object.entries(incoming)) {
    target[service] = { ...(target[service] ?? {}), ...env };
  }
}

function mergePorts(
  target: Record<string, number[]>,
  incoming: Record<string, number[]>,
): void {
  for (const [service, ports] of Object.entries(incoming)) {
    target[service] = [...new Set([...(target[service] ?? []), ...ports])].sort((a, b) => a - b);
  }
}
