import path from "node:path";
import type { Endpoint, IngestInventory, InfraNodeHint, RawCall } from "../domain/types.js";
import { pathExists } from "../util/fs.js";
import { findComposeFiles, parseComposeFile } from "./compose.js";
import { discoverRepos, readWorkspaceConfig } from "./discover.js";
import { findKubernetesFiles, parseKubernetesFile } from "./kubernetes.js";
import { findOpenApiFiles, parseOpenApiFile } from "./openapi.js";
import { extractSourceCalls } from "./source.js";

export async function ingestWorkspace(workspaceInput: string): Promise<IngestInventory> {
  const workspace = path.resolve(workspaceInput);
  if (!(await pathExists(workspace))) {
    throw new Error(`Workspace not found: ${workspace}`);
  }

  const config = await readWorkspaceConfig(workspace);
  const repos = await discoverRepos(workspace);
  const firm = config.firm ?? path.basename(workspace);

  const hints: InfraNodeHint[] = [];
  const envByService: Record<string, Record<string, string>> = {};
  const dependsOn: IngestInventory["dependsOn"] = [];
  const portsByService: Record<string, number[]> = {};

  for (const composeFile of await findComposeFiles(workspace)) {
    const parsed = await parseComposeFile(workspace, composeFile);
    mergeHints(hints, parsed.hints);
    mergeEnv(envByService, parsed.envByService);
    dependsOn.push(...parsed.dependsOn);
    mergePorts(portsByService, parsed.portsByService);
  }

  for (const k8sFile of await findKubernetesFiles(workspace)) {
    const parsed = await parseKubernetesFile(workspace, k8sFile);
    mergeHints(hints, parsed.hints);
    mergeEnv(envByService, parsed.envByService);
    dependsOn.push(...parsed.dependsOn);
    mergePorts(portsByService, parsed.portsByService);
  }

  const endpoints: Endpoint[] = [];
  const calls: RawCall[] = [];

  for (const repo of repos) {
    const openApiFiles = await findOpenApiFiles(repo.absPath);
    for (const file of openApiFiles) {
      endpoints.push(...(await parseOpenApiFile(workspace, repo.id, file)));
    }
    const env = envByService[repo.id] ?? envByService[repo.name] ?? {};
    calls.push(...(await extractSourceCalls(workspace, repo.id, repo.absPath, env)));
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
  };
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
