import type { AtlasGraph, BlastRadiusReport, Edge } from "../domain/types.js";
import { findService, nodeName } from "./build.js";

export function analyzeBlastRadius(
  graph: AtlasGraph,
  serviceQuery: string,
  changedFiles: string[] = [],
): BlastRadiusReport {
  const service = findService(graph, serviceQuery);
  if (!service) {
    throw new Error(`Unknown service: ${serviceQuery}`);
  }

  const relevantEdges = graph.edges.filter((edge) => edge.from === service.id || edge.to === service.id);
  const fileFiltered =
    changedFiles.length === 0
      ? relevantEdges
      : relevantEdges.filter((edge) =>
          edge.evidence.some((evidence) =>
            changedFiles.some((file) => evidence.file === file || evidence.file.endsWith(file) || file.endsWith(evidence.file)),
          ),
        );
  const edges = fileFiltered;

  const downstreamServices = unique(
    graph.edges
      .filter((edge) => isServiceEdgeTo(graph, edge, service.id))
      .map((edge) => nodeName(graph, edge.from === service.id ? edge.to : edge.from))
      .filter((name) => name !== service.name && graph.services.some((item) => item.name === name)),
  );

  const callers = unique(
    graph.edges
      .filter((edge) => edge.to === service.id && graph.services.some((item) => item.id === edge.from))
      .map((edge) => nodeName(graph, edge.from)),
  );

  const queueDependents = unique(
    graph.edges
      .filter((edge) => edge.kind === "queue-publish" && edge.from === service.id)
      .flatMap((publish) =>
        graph.edges
          .filter((sub) => sub.kind === "queue-subscribe" && sub.from === publish.to)
          .map((sub) => nodeName(graph, sub.to)),
      ),
  );

  const impacted = unique([...callers, ...queueDependents]);

  const upstreamServices = unique(
    graph.edges
      .filter((edge) => edge.from === service.id && graph.services.some((item) => item.id === edge.to))
      .map((edge) => nodeName(graph, edge.to)),
  );

  const datastores = unique(
    graph.edges
      .filter((edge) => edge.from === service.id && edge.to.startsWith("datastore:"))
      .map((edge) => nodeName(graph, edge.to)),
  );
  const queues = unique(
    graph.edges
      .filter(
        (edge) =>
          (edge.from === service.id && edge.to.startsWith("queue:")) ||
          (edge.to === service.id && edge.from.startsWith("queue:")),
      )
      .map((edge) => nodeName(graph, edge.from.startsWith("queue:") ? edge.from : edge.to)),
  );
  const externals = unique(
    graph.edges
      .filter((edge) => edge.from === service.id && edge.to.startsWith("external:"))
      .map((edge) => nodeName(graph, edge.to)),
  );

  const consumedContracts = unique(
    graph.edges
      .filter((edge) => edge.from === service.id && edge.contract)
      .map((edge) => edge.contract ?? "")
      .filter((value) => value.length > 0),
  );

  const impactedFiles = unique(edges.flatMap((edge) => edge.evidence.map((evidence) => evidence.file)));

  return {
    serviceId: service.id,
    serviceName: service.name,
    upstreamServices,
    downstreamServices: impacted.length > 0 ? impacted : downstreamServices,
    transitiveDownstreamServices: walkTransitive(graph, service.id),
    datastores,
    queues,
    externals,
    exposedContracts: service.endpoints,
    consumedContracts,
    impactedFiles,
    edges,
    fileFilterMatched: changedFiles.length === 0 || fileFiltered.length > 0,
  };
}

function isServiceEdgeTo(graph: AtlasGraph, edge: Edge, serviceNodeId: string): boolean {
  return edge.to === serviceNodeId && graph.services.some((service) => service.id === edge.from);
}

function walkTransitive(graph: AtlasGraph, startId: string): string[] {
  const visited = new Set<string>();
  const queue = [startId];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) {
      break;
    }
    const dependents = directDependents(graph, current);
    for (const dep of dependents) {
      if (!visited.has(dep)) {
        visited.add(dep);
        queue.push(dep);
      }
    }
  }
  visited.delete(startId);
  return [...visited].map((id) => nodeName(graph, id)).sort();
}

function directDependents(graph: AtlasGraph, serviceNodeId: string): string[] {
  const callers = graph.edges
    .filter((edge) => edge.to === serviceNodeId && graph.services.some((service) => service.id === edge.from))
    .map((edge) => edge.from);
  const published = graph.edges.filter((edge) => edge.kind === "queue-publish" && edge.from === serviceNodeId);
  const subscribers = published.flatMap((publish) =>
    graph.edges
      .filter((edge) => edge.kind === "queue-subscribe" && edge.from === publish.to)
      .map((edge) => edge.to),
  );
  return unique([...callers, ...subscribers]);
}

function unique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

export function formatBlastRadius(report: BlastRadiusReport): string {
  const lines = [
    `Blast radius for ${report.serviceName}`,
    "",
    `Upstream services: ${listOrNone(report.upstreamServices)}`,
    `Downstream services: ${listOrNone(report.downstreamServices)}`,
    `Transitive downstream: ${listOrNone(report.transitiveDownstreamServices)}`,
    `Datastores: ${listOrNone(report.datastores)}`,
    `Queues/topics: ${listOrNone(report.queues)}`,
    `External APIs: ${listOrNone(report.externals)}`,
    "",
    "Exposed contracts:",
    ...(report.exposedContracts.length === 0
      ? ["  (none extracted)"]
      : report.exposedContracts.map(
          (endpoint) =>
            `  - ${formatBlastEndpoint(endpoint)}${
              endpoint.operationId ? ` (${endpoint.operationId})` : ""
            }`,
        )),
    "",
    "Consumed contracts:",
    ...(report.consumedContracts.length === 0
      ? ["  (none extracted)"]
      : report.consumedContracts.map((contract) => `  - ${contract}`)),
    "",
    "Evidence files:",
    ...(report.impactedFiles.length === 0
      ? ["  (none)"]
      : report.impactedFiles.map((file) => `  - ${file}`)),
  ];
  return `${lines.join("\n")}\n`;
}

function formatBlastEndpoint(endpoint: BlastRadiusReport["exposedContracts"][number]): string {
  switch (endpoint.protocol) {
    case "http":
      return `${endpoint.method ?? "HTTP"} ${endpoint.path ?? endpoint.id}`.trim();
    case "grpc":
      return `gRPC ${endpoint.path ?? endpoint.id}`;
    case "graphql":
      return `GraphQL ${endpoint.method ?? "QUERY"} ${endpoint.path ?? endpoint.id}`.trim();
    case "queue":
    case "db":
    case "infra":
      return `${endpoint.protocol} ${endpoint.path ?? endpoint.id}`;
    default: {
      const exhaustive: never = endpoint.protocol;
      return exhaustive;
    }
  }
}

function listOrNone(values: string[]): string {
  return values.length > 0 ? values.join(", ") : "(none)";
}
