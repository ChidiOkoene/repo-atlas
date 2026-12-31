import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AtlasGraph, BlastRadiusReport, DriftReport, Edge, Endpoint, ServiceNode } from "../domain/types.js";
import { safeFolderName } from "../domain/ids.js";
import { warning } from "../domain/warnings.js";
import { baselineDriftReport, diffGraphs } from "../drift/diff.js";
import { formatDriftMarkdown } from "../drift/format.js";
import { analyzeBlastRadius, formatBlastRadius } from "../graph/blast-radius.js";
import { isAtlasGraph, nodeName } from "../graph/build.js";
import { escapeMarkdownCell, markdownLink } from "../util/escape.js";
import { isStrictlyInside, pathExists } from "../util/fs.js";
import {
  renderContainerDiagram,
  renderServiceNeighborhood,
  renderSystemContext,
  type MermaidDiagram,
} from "./mermaid.js";

const MANIFEST_NAME = ".repo-atlas-manifest.json";

interface VaultManifest {
  version: 1;
  generator: "repo-atlas";
  managedServiceFolders: string[];
}

export async function writeVault(graph: AtlasGraph, outDir: string): Promise<DriftReport> {
  await mkdir(outDir, { recursive: true });
  const servicesRoot = path.join(outDir, "services");
  await mkdir(servicesRoot, { recursive: true });

  const previous = await loadPreviousVaultState(outDir);
  if (previous.unreadable) {
    graph.warnings.push(
      warning(
        "previous-graph-unreadable",
        "Previous atlas-graph.json could not be parsed or validated; started a fresh drift baseline",
        "atlas-graph.json",
      ),
    );
  }
  const drift = previous.graph
    ? diffGraphs(previous.graph, graph)
    : baselineDriftReport(previous.unreadable);

  await writeFile(path.join(outDir, "atlas-graph.json"), `${JSON.stringify(graph, null, 2)}\n`, "utf8");
  await writeFile(path.join(outDir, "README.md"), renderFirmIndex(graph), "utf8");
  await writeFile(path.join(outDir, "ARD.md"), renderArd(graph), "utf8");
  await writeFile(path.join(outDir, "CONTRACTS.md"), renderContractMatrix(graph), "utf8");
  await writeFile(path.join(outDir, "DRIFT.md"), formatDriftMarkdown(drift), "utf8");

  const kept = new Set<string>();
  for (const service of graph.services) {
    const folder = resolveServiceFolder(service);
    const serviceDir = path.resolve(servicesRoot, folder);
    if (!isStrictlyInside(servicesRoot, serviceDir) || path.basename(serviceDir) !== folder) {
      graph.warnings.push(
        warning("path-escape", `Refused to write service vault outside services/: ${service.name}`),
      );
      continue;
    }
    kept.add(folder);
    await mkdir(serviceDir, { recursive: true });
    const blast = analyzeBlastRadius(graph, service.id);
    await writeFile(path.join(serviceDir, "README.md"), renderServiceOverview(graph, service, blast), "utf8");
    await writeFile(path.join(serviceDir, "DEPENDENCIES.md"), renderServiceDependencies(graph, service, blast), "utf8");
    await writeFile(path.join(serviceDir, "FIRST-WEEK-GUIDE.md"), renderFirstWeekGuide(graph, service, blast), "utf8");
  }

  await pruneStaleServiceDirs(servicesRoot, kept, previous.managedFolders);
  await writeManifest(outDir, [...kept].sort());
  return drift;
}

async function loadPreviousVaultState(
  outDir: string,
): Promise<{ graph?: AtlasGraph; managedFolders: Set<string>; unreadable: boolean }> {
  const managedFolders = new Set<string>();
  const manifest = await readManifest(path.join(outDir, MANIFEST_NAME));
  if (manifest) {
    for (const folder of manifest.managedServiceFolders) {
      managedFolders.add(folder);
    }
  }

  const graphPath = path.join(outDir, "atlas-graph.json");
  if (!(await pathExists(graphPath))) {
    return { managedFolders, unreadable: false };
  }
  try {
    const parsed = JSON.parse(await readFile(graphPath, "utf8")) as unknown;
    if (!isAtlasGraph(parsed)) {
      return { managedFolders, unreadable: true };
    }
    if (managedFolders.size === 0) {
      for (const service of parsed.services) {
        managedFolders.add(service.folderName || safeFolderName(service.name).folder);
      }
    }
    return { graph: parsed, managedFolders, unreadable: false };
  } catch {
    return { managedFolders, unreadable: true };
  }
}

async function readManifest(filePath: string): Promise<VaultManifest | undefined> {
  if (!(await pathExists(filePath))) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null) {
      return undefined;
    }
    const rec = parsed as Record<string, unknown>;
    if (rec.generator !== "repo-atlas" || !Array.isArray(rec.managedServiceFolders)) {
      return undefined;
    }
    return {
      version: 1,
      generator: "repo-atlas",
      managedServiceFolders: rec.managedServiceFolders.filter((item): item is string => typeof item === "string"),
    };
  } catch {
    return undefined;
  }
}

async function writeManifest(outDir: string, managedServiceFolders: string[]): Promise<void> {
  const manifest: VaultManifest = {
    version: 1,
    generator: "repo-atlas",
    managedServiceFolders,
  };
  await writeFile(path.join(outDir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

function resolveServiceFolder(service: ServiceNode): string {
  if (service.folderName) {
    return service.folderName;
  }
  return safeFolderName(service.name).folder;
}

async function pruneStaleServiceDirs(
  servicesRoot: string,
  kept: Set<string>,
  previouslyManaged: Set<string>,
): Promise<void> {
  const entries = await readdir(servicesRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (kept.has(entry.name)) {
      continue;
    }
    if (!previouslyManaged.has(entry.name)) {
      continue;
    }
    await rm(path.join(servicesRoot, entry.name), { recursive: true, force: true });
  }
}

export function renderFirmIndex(graph: AtlasGraph): string {
  const serviceLinks = graph.services
    .map((service) => {
      const folder = resolveServiceFolder(service);
      return `- ${markdownLink(service.name, `services/${folder}/README.md`)} — ${markdownLink("first week", `services/${folder}/FIRST-WEEK-GUIDE.md`)}`;
    })
    .join("\n");
  const warningBlock =
    graph.warnings.length > 0
      ? `\n## Warnings\n\n${graph.warnings.map((item) => `- \`${item.code}\`: ${item.message}${item.file ? ` (${item.file})` : ""}`).join("\n")}\n`
      : "";
  return `# ${graph.firm} architecture vault

Generated by RepoAtlas from \`${graph.workspace}\`.

This vault is a portable Markdown snapshot of the firm's current service graph.
It is meant to be opened in Obsidian, a Git repo, or any Markdown browser.

## Start here

- [Architecture Reference Document](ARD.md)
- [Shared contract matrix](CONTRACTS.md)
- [Architecture drift](DRIFT.md)
- Machine-readable graph: [atlas-graph.json](atlas-graph.json)

## Services

${serviceLinks || "- No services discovered"}

## Inventory

- Services: ${graph.services.length}
- Datastores: ${graph.datastores.length}
- Queues / topics: ${graph.queues.length}
- External APIs: ${graph.externals.length}
- Edges: ${graph.edges.length}
${warningBlock}
## Limits

This vault is produced by deterministic static extraction. It does not execute services
and does not expose an MCP server. Re-ingest writes [DRIFT.md](DRIFT.md) by comparing the
previous \`atlas-graph.json\` snapshot with the newly built graph.
`;
}

export function renderArd(graph: AtlasGraph): string {
  const boundaryRows = graph.services
    .map((service) => {
      const owns = service.endpoints
        .slice(0, 6)
        .map((endpoint) => formatEndpointLabel(endpoint))
        .join(", ");
      return `| ${escapeMarkdownCell(service.name)} | ${service.language} | ${escapeMarkdownCell(service.repoPath || "(infra only)")} | ${service.ports.join(", ") || "—"} | ${escapeMarkdownCell(owns || "—")} |`;
    })
    .join("\n");

  return `# Architecture Reference Document — ${graph.firm}

This ARD is generated from repository, Compose, Kubernetes, OpenAPI, Protobuf/gRPC, GraphQL, Terraform, and source evidence.
Every edge in [atlas-graph.json](atlas-graph.json) carries file and line evidence.
Architecture changes since the previous vault snapshot are recorded in [DRIFT.md](DRIFT.md).

## System context

${renderMermaidBlock(renderSystemContext(graph), "atlas-graph.json")}

## Containers and services

${renderMermaidBlock(renderContainerDiagram(graph), "atlas-graph.json")}

## Service boundaries

| Service | Language | Repo path | Ports | Sample contracts |
| --- | --- | --- | --- | --- |
${boundaryRows || "| — | — | — | — | — |"}

## Datastores

${renderNodeList(graph.datastores.map((node) => `${node.name} (${node.datastoreKind})`))}

## Queues and topics

${renderNodeList(graph.queues.map((node) => `${node.name} (${node.queueKind})`))}

## External dependencies

${renderNodeList(graph.externals.map((node) => node.name))}

## Owned contracts

${renderOwnedContractsTable(graph)}

## Shared contract matrix

${renderContractMatrixTable(graph)}

## How to read blast radius

For a service \`S\`, downstream impact includes services that call \`S\` over HTTP/gRPC and
services that subscribe to topics \`S\` publishes. Upstream dependencies are services,
datastores, queues, and external APIs that \`S\` calls.
`;
}

export function renderContractMatrix(graph: AtlasGraph): string {
  return `# Shared contract matrix — ${graph.firm}

## Owned contracts

${renderOwnedContractsTable(graph)}

## Call and topic contracts

${renderContractMatrixTable(graph)}
`;
}

function renderContractMatrixTable(graph: AtlasGraph): string {
  const rows = graph.edges
    .filter(
      (edge) =>
        edge.kind === "http" ||
        edge.kind === "http-call" ||
        edge.kind === "grpc" ||
        edge.kind.startsWith("queue") ||
        edge.kind === "data-read" ||
        edge.kind === "data-write" ||
        edge.kind === "workflow-trigger" ||
        edge.kind === "manual-override",
    )
    .map((edge) => {
      const evidence = edge.evidence[0];
      const evidenceText = formatEdgeEvidence(edge, evidence ? `${evidence.file}:${evidence.line}` : "—");
      const contractText = edge.contract ?? formatEdgeResources(edge) ?? "—";
      return `| ${escapeMarkdownCell(nodeName(graph, edge.from))} | ${escapeMarkdownCell(nodeName(graph, edge.to))} | ${edge.kind} | ${escapeMarkdownCell(contractText)} | ${escapeMarkdownCell(evidenceText)} |`;
    });
  return `| From | To | Kind | Contract | Evidence |
| --- | --- | --- | --- | --- |
${rows.join("\n") || "| — | — | — | — | — |"}`;
}

function renderServiceOverview(graph: AtlasGraph, service: ServiceNode, blast: BlastRadiusReport): string {
  const endpoints = service.endpoints
    .map((endpoint) => {
      const evidence = endpoint.evidence[0];
      const loc = evidence ? ` — ${evidence.file}:${evidence.line}` : "";
      return `- \`${formatEndpointLabel(endpoint)}\`${endpoint.summary ? ` — ${endpoint.summary}` : ""}${loc}`;
    })
    .join("\n");

  return `# ${service.name}

- Language: ${service.language}
- Repository path: \`${service.repoPath || "(none)"}\`
- Ports: ${service.ports.join(", ") || "unknown"}

## Architecture overview

\`${service.name}\` is a service boundary in **${graph.firm}**. The neighborhood diagram
below is generated from extracted HTTP, queue, and datastore edges.

${renderMermaidBlock(renderServiceNeighborhood(graph, service.id), "DEPENDENCIES.md", "../../atlas-graph.json")}

## Owned contracts

${endpoints || "- No OpenAPI, gRPC, or GraphQL contracts extracted"}

## Blast radius snapshot

- Downstream services: ${blast.downstreamServices.join(", ") || "none"}
- Upstream services: ${blast.upstreamServices.join(", ") || "none"}
- Datastores: ${blast.datastores.join(", ") || "none"}
- Queues: ${blast.queues.join(", ") || "none"}

See [DEPENDENCIES.md](DEPENDENCIES.md) and [FIRST-WEEK-GUIDE.md](FIRST-WEEK-GUIDE.md).
`;
}

function renderServiceDependencies(graph: AtlasGraph, service: ServiceNode, blast: BlastRadiusReport): string {
  const edgeLines = blast.edges
    .map((edge) => {
      const evidence = edge.evidence
        .slice(0, 3)
        .map((item) => `${item.file}:${item.line}`)
        .join(", ");
      const resources = formatEdgeResources(edge);
      const evidenceText = formatEdgeEvidence(edge, evidence);
      return `- ${nodeName(graph, edge.from)} → ${nodeName(graph, edge.to)} (${edge.kind}${edge.contract ? `, ${edge.contract}` : ""}${resources ? `, ${resources}` : ""}) — ${evidenceText}`;
    })
    .join("\n");

  return `# ${service.name} dependencies and blast radius

${renderMermaidBlock(renderServiceNeighborhood(graph, service.id), "DEPENDENCIES.md", "../../atlas-graph.json")}

## CLI report

\`\`\`
${formatBlastRadius(blast).trimEnd()}
\`\`\`

## Edges with evidence

${edgeLines || "- No edges extracted"}
`;
}

function renderFirstWeekGuide(graph: AtlasGraph, service: ServiceNode, blast: BlastRadiusReport): string {
  const setup = localSetup(service);
  const sampleFlow = blast.exposedContracts[0]
    ? formatEndpointLabel(blast.exposedContracts[0])
    : "the primary request path in this repository";
  const starter =
    blast.exposedContracts.find((endpoint) => endpoint.protocol === "http" && (endpoint.method ?? "GET") === "GET") ??
    blast.exposedContracts.find((endpoint) => endpoint.protocol === "graphql" && endpoint.method === "QUERY") ??
    blast.exposedContracts[0];

  return `# First-week guide — ${service.name}

Welcome to **${service.name}** in ${graph.firm}. This guide is generated from the current
architecture graph so a new engineer can see ownership, blast radius, and a safe first path
through the code.

## What this service owns

${service.endpoints.length > 0
    ? service.endpoints
        .slice(0, 8)
        .map((endpoint) => `- ${formatEndpointLabel(endpoint)}${endpoint.summary ? ` — ${endpoint.summary}` : ""}`)
        .join("\n")
    : "- Ownership is inferred from repository layout; no OpenAPI, gRPC, or GraphQL contracts were extracted."}

Datastores: ${blast.datastores.join(", ") || "none extracted"}
Queues/topics: ${blast.queues.join(", ") || "none extracted"}

## Upstream and downstream blast radius

- If you change this service, notify: ${blast.downstreamServices.join(", ") || "no downstream services extracted"}
- Transitive impact: ${blast.transitiveDownstreamServices.join(", ") || "none extracted"}
- This service depends on: ${[...blast.upstreamServices, ...blast.datastores, ...blast.queues, ...blast.externals].join(", ") || "no upstream dependencies extracted"}

Read [DEPENDENCIES.md](DEPENDENCIES.md) before merging a contract or schema change.

## Local setup

${setup}

From the workspace root, the sample Compose stack (when present) is the fastest way to
bring up shared datastores and brokers.

## Key request flow

1. Start with \`${sampleFlow}\`.
2. Trace outbound calls listed in [DEPENDENCIES.md](DEPENDENCIES.md).
3. Confirm datastore and topic ownership before writing data.

## Safe starter areas

- Read-only path: ${starter ? `\`${formatEndpointLabel(starter)}\`` : "the health or list endpoint in this service"}
- Documentation and tests around extracted contracts
- Avoid first-week changes to published topics (${blast.queues.join(", ") || "none extracted"}) and shared datastore schemas (${blast.datastores.join(", ") || "none extracted"})

## Day-by-day

- **Day 1:** Read the firm [ARD](../../ARD.md) and this service overview. Run the service locally.
- **Day 2:** Exercise ${sampleFlow} and follow one downstream dependency.
- **Day 3:** Read the blast-radius report and identify owners of upstream services.
- **Day 4:** Make a small, tested change in a read-only or documentation path.
- **Day 5:** Walk through failure modes for ${blast.datastores.join(", ") || "local state"} and ${blast.queues.join(", ") || "synchronous callers"}.
`;
}

function localSetup(service: ServiceNode): string {
  const cwd = service.repoPath || service.name;
  switch (service.language) {
    case "typescript":
    case "javascript":
      return jsSetup(cwd, service);
    case "python": {
      const install =
        service.pythonInstall === "requirements" ? "pip install -r requirements.txt" : "pip install -e .";
      return "```bash\ncd " + cwd + "\npython -m venv .venv\nsource .venv/bin/activate\n" + install + "\npytest\n```";
    }
    case "go":
      return "```bash\ncd " + cwd + "\ngo test ./...\ngo run .\n```";
    case "java":
      return "```bash\ncd " + cwd + "\n./mvnw test || mvn test\n```";
    case "rust":
      return "```bash\ncd " + cwd + "\ncargo test\ncargo run\n```";
    case "dart":
      return "```bash\ncd " + cwd + "\nflutter test\nflutter run\n```";
    case "unknown":
      return "Inspect the repository README and Compose service definition for start commands.";
    default: {
      const exhaustive: never = service.language;
      return exhaustive;
    }
  }
}

function jsSetup(cwd: string, service: ServiceNode): string {
  const manager = service.packageManager ?? "npm";
  const scripts = service.scripts ?? {};
  const install = installCommand(manager);
  const lines = [`cd ${cwd}`, install];
  if (scripts.test) {
    lines.push(runScript(manager, "test"));
  } else {
    lines.push("# no test script found in package.json");
  }
  if (scripts.start) {
    lines.push(runScript(manager, "start"));
  } else if (scripts.dev) {
    lines.push(runScript(manager, "dev"));
  } else {
    lines.push("# no start or dev script found in package.json");
  }
  return "```bash\n" + lines.join("\n") + "\n```";
}

function installCommand(manager: NonNullable<ServiceNode["packageManager"]>): string {
  switch (manager) {
    case "pnpm":
      return "pnpm install";
    case "yarn":
      return "yarn install";
    case "bun":
      return "bun install";
    case "npm":
      return "npm install";
    default: {
      const exhaustive: never = manager;
      return exhaustive;
    }
  }
}

function runScript(manager: NonNullable<ServiceNode["packageManager"]>, script: string): string {
  switch (manager) {
    case "pnpm":
      return `pnpm ${script}`;
    case "yarn":
      return `yarn ${script}`;
    case "bun":
      return `bun run ${script}`;
    case "npm":
      return `npm run ${script}`;
    default: {
      const exhaustive: never = manager;
      return exhaustive;
    }
  }
}

function renderOwnedContractsTable(graph: AtlasGraph): string {
  const rows = graph.services.flatMap((service) =>
    service.endpoints.map((endpoint) => {
      const evidence = endpoint.evidence[0];
      const evidenceText = evidence ? `${evidence.file}:${evidence.line}` : "—";
      return `| ${escapeMarkdownCell(service.name)} | ${endpoint.protocol} | ${escapeMarkdownCell(formatEndpointLabel(endpoint))} | ${escapeMarkdownCell(evidenceText)} |`;
    }),
  );
  return `| Service | Protocol | Contract | Evidence |
| --- | --- | --- | --- |
${rows.join("\n") || "| — | — | — | — |"}`;
}

export function formatEndpointLabel(endpoint: Endpoint): string {
  switch (endpoint.protocol) {
    case "http":
      return `${endpoint.method ?? "HTTP"} ${endpoint.path ?? endpoint.id}`.trim();
    case "grpc":
      return `gRPC ${endpoint.path ?? endpoint.operationId ?? endpoint.id}`;
    case "graphql":
      return `GraphQL ${endpoint.method ?? "QUERY"} ${endpoint.path ?? endpoint.id}`.trim();
    case "queue":
      return `queue ${endpoint.path ?? endpoint.id}`;
    case "db":
      return `db ${endpoint.path ?? endpoint.id}`;
    case "infra":
      return `infra ${endpoint.path ?? endpoint.id}`;
    default: {
      const exhaustive: never = endpoint.protocol;
      return exhaustive;
    }
  }
}

function renderNodeList(items: string[]): string {
  return items.length > 0 ? items.map((item) => `- ${item}`).join("\n") : "- None extracted";
}

function formatEdgeResources(edge: Edge): string | undefined {
  const count = edge.resourceCount ?? edge.resources?.length ?? (edge.resource ? 1 : 0);
  if (!count) {
    return undefined;
  }
  const shown = edge.resources?.length ?? (edge.resource ? 1 : 0);
  const verb = edge.kind === "data-write" ? "writes" : "reads";
  if (count > shown && shown > 0) {
    return `${verb} ${count.toLocaleString("en-US")} tables, showing ${shown}`;
  }
  return `${verb} ${count.toLocaleString("en-US")} ${count === 1 ? "table" : "tables"}`;
}

function formatEdgeEvidence(edge: Edge, fallback: string): string {
  const count = edge.evidenceCount ?? edge.evidence.length;
  if (count > edge.evidence.length) {
    return `${fallback} (${count.toLocaleString("en-US")} evidence items, showing ${edge.evidence.length})`;
  }
  return fallback;
}

function renderMermaidBlock(diagram: MermaidDiagram, detailsPath: string, graphPath = "atlas-graph.json"): string {
  const note = diagram.truncated
    ? `\n> Diagram truncated to ${diagram.renderedEdges} edges (omitted ${diagram.omittedEdges}). See [${detailsPath}](${detailsPath}) and [${graphPath}](${graphPath}) for the full graph.\n`
    : "";
  return `\`\`\`mermaid
${diagram.source}
\`\`\`${note}`;
}
