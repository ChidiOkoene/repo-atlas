import type { AtlasGraph, Edge, ServiceNode } from "../domain/types.js";
import { analyzeBlastRadius } from "../graph/blast-radius.js";
import { nodeName } from "../graph/build.js";
import { normalizeRepoPath, pathOwnedByRepo, pathsMatch, uniqueSorted } from "../graph/paths.js";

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
  /(^|\/)(docker-)?compose(\.[^/]+)?\.ya?ml$|(^|\/)(k8s|kubernetes|manifests|deploy)\/.+\.ya?ml$|(^|\/)(Dockerfile|Chart\.yaml)$/i;

export function analyzePrImpact(graph: AtlasGraph, changedFiles: string[], graphLabel = "atlas-graph.json"): PrImpactReport {
  const files = uniqueSorted(changedFiles.map(normalizeRepoPath).filter(Boolean));
  const evidenceIndex = collectEvidenceFiles(graph);
  const impacts = files.map((file) => classifyChangedFile(graph, file, evidenceIndex));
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
    for (const endpoint of report.exposedContracts) {
      contracts.add(`${serviceName}: ${endpoint.method ?? endpoint.protocol} ${endpoint.path ?? endpoint.id}`.trim());
    }
    for (const contract of report.consumedContracts) {
      contracts.add(`${serviceName} consumes ${contract}`);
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

function classifyChangedFile(graph: AtlasGraph, file: string, evidenceIndex: Map<string, Set<string>>): ChangedFileImpact {
  const services = owningServices(graph, file, evidenceIndex);
  const contractFile = CONTRACT_FILE_PATTERN.test(file);
  const infraFile = INFRA_FILE_PATTERN.test(file);
  const evidenceFile = [...evidenceIndex.keys()].some((evidenceFilePath) => pathsMatch(evidenceFilePath, file));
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

function owningServices(graph: AtlasGraph, file: string, evidenceIndex: Map<string, Set<string>>): string[] {
  const owners = new Set<string>();
  for (const service of graph.services) {
    if (pathOwnedByRepo(file, service.repoPath) || serviceOwnsEvidence(service, file)) {
      owners.add(service.name);
    }
  }
  for (const [evidenceFile, serviceIds] of evidenceIndex) {
    if (pathsMatch(evidenceFile, file)) {
      for (const serviceId of serviceIds) {
        owners.add(nodeName(graph, serviceId));
      }
    }
  }
  return uniqueSorted([...owners].filter((name) => graph.services.some((service) => service.name === name)));
}

function serviceOwnsEvidence(service: ServiceNode, file: string): boolean {
  return (
    service.evidence.some((item) => pathsMatch(item.file, file)) ||
    service.endpoints.some((endpoint) => endpoint.evidence.some((item) => pathsMatch(item.file, file)))
  );
}

function collectEvidenceFiles(graph: AtlasGraph): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  const add = (file: string, nodeId: string): void => {
    const key = normalizeRepoPath(file);
    const current = index.get(key) ?? new Set<string>();
    if (nodeId.startsWith("service:")) {
      current.add(nodeId);
    }
    index.set(key, current);
  };

  for (const service of graph.services) {
    for (const evidence of service.evidence) {
      add(evidence.file, service.id);
    }
    for (const endpoint of service.endpoints) {
      for (const evidence of endpoint.evidence) {
        add(evidence.file, service.id);
      }
    }
  }
  for (const edge of graph.edges) {
    for (const evidence of edge.evidence) {
      add(evidence.file, edge.from);
      add(evidence.file, edge.to);
      addEdgeServices(graph, edge, evidence.file, index);
    }
  }
  return index;
}

function addEdgeServices(
  graph: AtlasGraph,
  edge: Edge,
  file: string,
  index: Map<string, Set<string>>,
): void {
  const key = normalizeRepoPath(file);
  const current = index.get(key) ?? new Set<string>();
  for (const nodeId of [edge.from, edge.to]) {
    if (nodeId.startsWith("service:")) {
      current.add(nodeId);
    }
  }
  if (edge.from.startsWith("queue:") || edge.to.startsWith("queue:")) {
    const queueId = edge.from.startsWith("queue:") ? edge.from : edge.to;
    for (const related of graph.edges.filter((item) => item.from === queueId || item.to === queueId)) {
      if (related.from.startsWith("service:")) {
        current.add(related.from);
      }
      if (related.to.startsWith("service:")) {
        current.add(related.to);
      }
    }
  }
  index.set(key, current);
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
