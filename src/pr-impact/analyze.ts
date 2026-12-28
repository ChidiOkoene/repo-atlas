import type { AtlasGraph, Edge, ServiceNode } from "../domain/types.js";
import { analyzeBlastRadius } from "../graph/blast-radius.js";
import { nodeName } from "../graph/build.js";
import { normalizeRepoPath, pathOwnedByRepo, uniqueSorted } from "../graph/paths.js";

export type RiskLevel = "low" | "medium" | "high";

export interface ChangedFileImpact {
  path: string;
  services: string[];
  contractFile: boolean;
  infraFile: boolean;
  evidenceFile: boolean;
  reasons: string[];
}

export interface PrImpactReport {
  graph: string;
  changedFiles: string[];
  unmatchedFiles: string[];
  files: ChangedFileImpact[];
  touchedServices: string[];
  contractFiles: string[];
  infraFiles: string[];
  evidenceFiles: string[];
  downstreamServices: string[];
  transitiveDownstreamServices: string[];
  sharedDatastores: string[];
  sharedQueues: string[];
  contracts: string[];
  risk: RiskLevel;
  reasons: string[];
}

const CONTRACT_FILE_PATTERN =
  /(^|\/)(openapi|swagger)(\.|$)|(^|\/)[^/]+\.(proto|avsc|graphql|gql)$|(^|\/)schema\.(sql|prisma)$|(^|\/)prisma\/schema\.prisma$/i;
const INFRA_FILE_PATTERN =
  /(^|\/)(docker-)?compose(\.[^/]+)?\.ya?ml$|(^|\/)(k8s|kubernetes|manifests|deploy)\/.+\.ya?ml$|(^|\/)(Dockerfile|Chart\.yaml)$|(^|\/)[^/]+\.tf$/i;

export function analyzePrImpact(graph: AtlasGraph, changedFiles: string[], graphLabel = "atlas-graph.json"): PrImpactReport {
  const files = uniqueSorted(changedFiles.map(normalizeRepoPath).filter(Boolean));
  const evidenceFilesInGraph = collectEvidencePaths(graph);
  const impacts = files.map((file) => classifyChangedFile(graph, file, evidenceFilesInGraph));
  const unmatchedFiles = impacts.filter((item) => item.services.length === 0).map((item) => item.path);
  const touchedServices = uniqueSorted(impacts.flatMap((item) => item.services));
  const contractFiles = uniqueSorted(impacts.filter((item) => item.contractFile).map((item) => item.path));
  const infraFiles = uniqueSorted(impacts.filter((item) => item.infraFile).map((item) => item.path));
  const evidenceFiles = uniqueSorted(impacts.filter((item) => item.evidenceFile).map((item) => item.path));

  const downstream = new Set<string>();
  const transitive = new Set<string>();
  const datastores = new Set<string>();
  const queues = new Set<string>();
  const contracts = new Set<string>();

  for (const serviceName of touchedServices) {
    const report = analyzeBlastRadius(graph, serviceName);
    for (const name of report.downstreamServices) {
      downstream.add(name);
    }
    for (const name of report.transitiveDownstreamServices) {
      transitive.add(name);
    }
    for (const name of report.datastores) {
      datastores.add(name);
    }
    for (const name of report.queues) {
      queues.add(name);
    }
    for (const line of contractLinesForService(graph, serviceName, report.exposedContracts)) {
      contracts.add(line);
    }
  }

  for (const name of touchedServices) {
    downstream.delete(name);
    transitive.delete(name);
  }

  const downstreamServices = uniqueSorted([...downstream]);
  const transitiveDownstreamServices = uniqueSorted([...transitive]);
  const { risk, reasons } = scoreRisk({
    touchedServices,
    unmatchedFiles,
    contractFiles,
    infraFiles,
    evidenceFiles,
    downstreamServices,
    transitiveDownstreamServices,
  });

  return {
    graph: graphLabel,
    changedFiles: files,
    unmatchedFiles,
    files: impacts,
    touchedServices,
    contractFiles,
    infraFiles,
    evidenceFiles,
    downstreamServices,
    transitiveDownstreamServices,
    sharedDatastores: uniqueSorted([...datastores]),
    sharedQueues: uniqueSorted([...queues]),
    contracts: uniqueSorted([...contracts]),
    risk,
    reasons,
  };
}

function classifyChangedFile(graph: AtlasGraph, file: string, evidencePaths: Set<string>): ChangedFileImpact {
  const services = owningServices(graph, file);
  const contractFile = CONTRACT_FILE_PATTERN.test(file);
  const infraFile = INFRA_FILE_PATTERN.test(file);
  const evidenceFile = evidencePaths.has(file);
  const reasons: string[] = [];
  if (services.length > 0) {
    reasons.push(`owned by ${services.join(", ")}`);
  } else {
    reasons.push("no owning service in the graph");
  }
  if (contractFile) {
    reasons.push("contract file");
  }
  if (infraFile) {
    reasons.push("infra file");
  }
  if (evidenceFile) {
    reasons.push("edge or node evidence file");
  }
  return {
    path: file,
    services,
    contractFile,
    infraFile,
    evidenceFile,
    reasons,
  };
}

function owningServices(graph: AtlasGraph, file: string): string[] {
  const rooted = uniqueSorted(
    graph.services.filter((service) => pathOwnedByRepo(file, service.repoPath)).map((service) => service.name),
  );
  if (rooted.length > 0) {
    return rooted;
  }
  return servicesConfiguredBySharedFile(graph, file);
}

function servicesConfiguredBySharedFile(graph: AtlasGraph, file: string): string[] {
  const owners = new Set<string>();
  for (const service of graph.services) {
    if (serviceOwnsExactEvidence(service, file)) {
      owners.add(service.name);
    }
  }
  if (owners.size > 0) {
    return uniqueSorted([...owners]);
  }

  for (const edge of graph.edges) {
    if (!edge.evidence.some((item) => normalizeRepoPath(item.file) === file)) {
      continue;
    }
    for (const serviceId of servicesConfiguredByEdge(edge)) {
      if (serviceId.startsWith("service:")) {
        owners.add(nodeName(graph, serviceId));
      }
    }
  }
  return uniqueSorted([...owners].filter((name) => graph.services.some((service) => service.name === name)));
}

function servicesConfiguredByEdge(edge: Edge): string[] {
  switch (edge.kind) {
    case "queue-subscribe":
      return [edge.to];
    case "http":
    case "http-call":
    case "grpc":
    case "queue-publish":
    case "db-access":
    case "data-read":
    case "data-write":
    case "depends-on":
    case "workflow-trigger":
    case "manual-override":
      return [edge.from];
    default:
      return [edge.from];
  }
}

function serviceOwnsExactEvidence(service: ServiceNode, file: string): boolean {
  return (
    service.evidence.some((item) => normalizeRepoPath(item.file) === file) ||
    service.endpoints.some((endpoint) => endpoint.evidence.some((item) => normalizeRepoPath(item.file) === file))
  );
}

function collectEvidencePaths(graph: AtlasGraph): Set<string> {
  const paths = new Set<string>();
  const add = (file: string): void => {
    const key = normalizeRepoPath(file);
    if (key) {
      paths.add(key);
    }
  };

  for (const service of graph.services) {
    for (const evidence of service.evidence) {
      add(evidence.file);
    }
    for (const endpoint of service.endpoints) {
      for (const evidence of endpoint.evidence) {
        add(evidence.file);
      }
    }
  }
  for (const edge of graph.edges) {
    for (const evidence of edge.evidence) {
      add(evidence.file);
    }
  }
  for (const node of [...graph.datastores, ...graph.queues, ...graph.externals]) {
    for (const evidence of node.evidence) {
      add(evidence.file);
    }
  }
  return paths;
}

function contractLinesForService(
  graph: AtlasGraph,
  serviceName: string,
  exposedContracts: ServiceNode["endpoints"],
): string[] {
  const service = graph.services.find((item) => item.name === serviceName);
  if (!service) {
    return [];
  }
  const lines: string[] = [];
  for (const endpoint of exposedContracts) {
    lines.push(`${serviceName} exposes ${endpoint.method ?? endpoint.protocol} ${endpoint.path ?? endpoint.id}`.trim());
  }
  for (const edge of graph.edges.filter((item) => item.contract)) {
    const contract = edge.contract ?? "";
    if (!contract) {
      continue;
    }
    switch (edge.kind) {
      case "queue-publish":
        if (edge.from === service.id) {
          lines.push(`${serviceName} publishes ${contract}`);
        }
        break;
      case "queue-subscribe":
        if (edge.to === service.id) {
          lines.push(`${serviceName} subscribes ${contract}`);
        }
        break;
      case "http":
      case "http-call":
      case "grpc":
        if (edge.from === service.id) {
          lines.push(`${serviceName} consumes ${contract}`);
        }
        break;
      case "db-access":
      case "data-read":
      case "data-write":
      case "depends-on":
      case "workflow-trigger":
      case "manual-override":
        break;
      default:
        break;
    }
  }
  return lines;
}

function scoreRisk(input: {
  touchedServices: string[];
  unmatchedFiles: string[];
  contractFiles: string[];
  infraFiles: string[];
  evidenceFiles: string[];
  downstreamServices: string[];
  transitiveDownstreamServices: string[];
}): { risk: RiskLevel; reasons: string[] } {
  const reasons: string[] = [];
  if (input.touchedServices.length === 0) {
    reasons.push("no changed files mapped to a service in the graph");
  } else {
    reasons.push(`touched services: ${input.touchedServices.join(", ")}`);
  }
  if (input.contractFiles.length > 0) {
    reasons.push(`contract files changed: ${input.contractFiles.join(", ")}`);
  }
  if (input.infraFiles.length > 0) {
    reasons.push(`infra files changed: ${input.infraFiles.join(", ")}`);
  }
  if (input.evidenceFiles.length > 0) {
    reasons.push(`architecture evidence files changed: ${input.evidenceFiles.join(", ")}`);
  }
  if (input.downstreamServices.length > 0) {
    reasons.push(`direct downstream consumers: ${input.downstreamServices.join(", ")}`);
  }
  if (input.transitiveDownstreamServices.length > 0) {
    reasons.push(`transitive downstream services: ${input.transitiveDownstreamServices.join(", ")}`);
  }
  if (input.unmatchedFiles.length > 0) {
    reasons.push(`unmatched files: ${input.unmatchedFiles.join(", ")}`);
  }

  const multiService = input.touchedServices.length >= 2;
  const hasConsumers = input.downstreamServices.length > 0 || input.transitiveDownstreamServices.length > 0;
  const contractOrInfra = input.contractFiles.length > 0 || input.infraFiles.length > 0;

  let risk: RiskLevel = "low";
  if (
    (contractOrInfra && hasConsumers) ||
    input.touchedServices.length >= 3 ||
    (multiService && hasConsumers)
  ) {
    risk = "high";
    reasons.push("risk high because contract/infra or multi-service changes have downstream consumers");
  } else if (hasConsumers || contractOrInfra || multiService || input.evidenceFiles.length > 0) {
    risk = "medium";
    reasons.push("risk medium because the change touches contracts, infra, evidence, multiple services, or downstream consumers");
  } else {
    reasons.push("risk low because the change is isolated to mapped files without downstream consumers");
  }

  return { risk, reasons };
}
