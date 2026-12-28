import type {
  AtlasGraph,
  BlastRadiusReport,
  Edge,
  Endpoint,
  Evidence,
  GraphNode,
  NodeKind,
  ServiceNode,
} from "../domain/types.js";
import { analyzeBlastRadius } from "./blast-radius.js";
import { findService, nodeName } from "./build.js";
import { normalizeRepoPath, pathsMatch, uniqueSorted } from "./paths.js";

export interface ServiceListItem {
  id: string;
  name: string;
  path: string;
  language: ServiceNode["language"];
  kind: "service";
  datastores: string[];
  queues: string[];
  inboundEdges: number;
  outboundEdges: number;
  edgeCount: number;
}

export interface NeighborRef {
  id: string;
  name: string;
  kind: NodeKind;
  via: Edge["kind"];
  contract?: string;
}

export interface ServiceOverview {
  id: string;
  name: string;
  path: string;
  language: ServiceNode["language"];
  ports: number[];
  description?: string;
  endpoints: Endpoint[];
  datastores: string[];
  queues: string[];
  externals: string[];
  upstream: NeighborRef[];
  downstream: NeighborRef[];
  evidenceFiles: string[];
}

export interface SharedResource {
  id: string;
  name: string;
  kind: "datastore" | "queue";
  services: string[];
}

export interface BlastRadiusQueryResult extends BlastRadiusReport {
  sharedDatastores: SharedResource[];
  sharedQueues: SharedResource[];
  contracts: string[];
}

export interface PathHop {
  id: string;
  name: string;
  kind: NodeKind;
}

export interface PathEdge {
  id: string;
  from: string;
  to: string;
  kind: Edge["kind"];
  contract?: string;
  evidence: Evidence[];
}

export interface TracePathResult {
  from: PathHop;
  to: PathHop;
  found: boolean;
  direction: "forward" | "reverse" | "undirected" | "none";
  paths: Array<{ hops: PathHop[]; edges: PathEdge[] }>;
}

export interface SharedHttpContract {
  kind: "http" | "grpc" | "graphql";
  protocol: "http" | "grpc" | "graphql";
  serviceId: string;
  serviceName: string;
  method?: string;
  path?: string;
  operationId?: string;
  consumers: string[];
  evidenceFiles: string[];
}

export interface SharedQueueContract {
  kind: "queue";
  topicId: string;
  topic: string;
  publishers: string[];
  subscribers: string[];
  evidenceFiles: string[];
}

export interface SharedDatastoreContract {
  kind: "datastore";
  datastoreId: string;
  name: string;
  datastoreKind: string;
  services: string[];
  evidenceFiles: string[];
}

export interface SharedContractsResult {
  http: SharedHttpContract[];
  queues: SharedQueueContract[];
  datastores: SharedDatastoreContract[];
}

export interface SearchHit {
  type: "service" | "endpoint" | "queue" | "datastore" | "external" | "file";
  id: string;
  name: string;
  detail: string;
  files: string[];
}

export interface SearchResult {
  query: string;
  hits: SearchHit[];
}

export function listServices(
  graph: AtlasGraph,
  filters: { language?: string; kind?: string } = {},
): ServiceListItem[] {
  const language = filters.language?.trim().toLowerCase();
  const kind = filters.kind?.trim().toLowerCase();
  return graph.services
    .filter((service) => {
      if (language && service.language !== language) {
        return false;
      }
      if (kind && kind !== "service" && service.language !== kind) {
        return false;
      }
      return true;
    })
    .map((service) => {
      const incident = graph.edges.filter((edge) => edge.from === service.id || edge.to === service.id);
      const outboundEdges = graph.edges.filter((edge) => edge.from === service.id).length;
      const inboundEdges = graph.edges.filter((edge) => edge.to === service.id).length;
      return {
        id: service.id,
        name: service.name,
        path: service.repoPath,
        language: service.language,
        kind: "service" as const,
        datastores: adjacentNames(graph, service.id, "datastore:"),
        queues: queueNamesForService(graph, service.id),
        inboundEdges,
        outboundEdges,
        edgeCount: incident.length,
      };
    });
}

export function getServiceOverview(graph: AtlasGraph, serviceQuery: string): ServiceOverview {
  const service = requireService(graph, serviceQuery);
  const blast = analyzeBlastRadius(graph, service.id);
  const overview: ServiceOverview = {
    id: service.id,
    name: service.name,
    path: service.repoPath,
    language: service.language,
    ports: service.ports,
    endpoints: service.endpoints,
    datastores: blast.datastores,
    queues: blast.queues,
    externals: blast.externals,
    upstream: neighbors(graph, service.id, "upstream"),
    downstream: neighbors(graph, service.id, "downstream"),
    evidenceFiles: uniqueSorted([
      ...service.evidence.map((item) => item.file),
      ...service.endpoints.flatMap((endpoint) => endpoint.evidence.map((item) => item.file)),
      ...blast.impactedFiles,
    ]),
  };
  if (service.description) {
    overview.description = service.description;
  }
  return overview;
}

export function getBlastRadiusQuery(
  graph: AtlasGraph,
  serviceQuery: string,
  files: string[] = [],
): BlastRadiusQueryResult {
  const service = requireService(graph, serviceQuery);
  const report = analyzeBlastRadius(graph, service.id, files.map(normalizeRepoPath));
  return {
    ...report,
    sharedDatastores: sharedResources(graph, service.id, "datastore"),
    sharedQueues: sharedResources(graph, service.id, "queue"),
    contracts: uniqueSorted([
      ...report.exposedContracts.map(formatEndpoint),
      ...report.consumedContracts,
    ]),
  };
}

export function tracePath(graph: AtlasGraph, fromQuery: string, toQuery: string): TracePathResult {
  const from = requireService(graph, fromQuery);
  const to = requireService(graph, toQuery);
  const fromHop = hopFor(graph, from.id);
  const toHop = hopFor(graph, to.id);

  const forward = shortestPaths(graph, from.id, to.id, "forward");
  if (forward.length > 0) {
    return { from: fromHop, to: toHop, found: true, direction: "forward", paths: forward };
  }
  const reverse = shortestPaths(graph, to.id, from.id, "forward");
  if (reverse.length > 0) {
    return {
      from: fromHop,
      to: toHop,
      found: true,
      direction: "reverse",
      paths: reverse.map((path) => ({
        hops: [...path.hops].reverse(),
        edges: [...path.edges].reverse(),
      })),
    };
  }
  const undirected = shortestPaths(graph, from.id, to.id, "undirected");
  if (undirected.length > 0) {
    return { from: fromHop, to: toHop, found: true, direction: "undirected", paths: undirected };
  }
  return { from: fromHop, to: toHop, found: false, direction: "none", paths: [] };
}

export function getSharedContracts(
  graph: AtlasGraph,
  filters: { service?: string; protocol?: string; kind?: string } = {},
): SharedContractsResult {
  const service = filters.service ? requireService(graph, filters.service) : undefined;
  const protocol = (filters.protocol ?? filters.kind)?.trim().toLowerCase();

  const http = graph.services.flatMap((owner) =>
    owner.endpoints
      .filter(isSharedEndpoint)
      .filter((endpoint) => endpointMatchesProtocol(endpoint.protocol, protocol))
      .map((endpoint) => {
        const consumers = uniqueSorted(
          graph.edges
            .filter((edge) => edge.to === owner.id && consumerEdgeMatches(endpoint.protocol, edge.kind))
            .map((edge) => nodeName(graph, edge.from)),
        );
        const item: SharedHttpContract = {
          kind: endpoint.protocol,
          protocol: endpoint.protocol,
          serviceId: owner.id,
          serviceName: owner.name,
          consumers,
          evidenceFiles: uniqueSorted(endpoint.evidence.map((evidence) => evidence.file)),
        };
        if (endpoint.method) {
          item.method = endpoint.method;
        }
        if (endpoint.path) {
          item.path = endpoint.path;
        }
        if (endpoint.operationId) {
          item.operationId = endpoint.operationId;
        }
        return item;
      }),
  );

  const queues = graph.queues.map((queue) => {
    const publishers = uniqueSorted(
      graph.edges
        .filter((edge) => edge.kind === "queue-publish" && edge.to === queue.id)
        .map((edge) => nodeName(graph, edge.from)),
    );
    const subscribers = uniqueSorted(
      graph.edges
        .filter((edge) => edge.kind === "queue-subscribe" && edge.from === queue.id)
        .map((edge) => nodeName(graph, edge.to)),
    );
    const evidenceFiles = uniqueSorted(
      graph.edges
        .filter((edge) => edge.from === queue.id || edge.to === queue.id)
        .flatMap((edge) => edge.evidence.map((item) => item.file)),
    );
    return {
      kind: "queue" as const,
      topicId: queue.id,
      topic: queue.name,
      publishers,
      subscribers,
      evidenceFiles,
    };
  });

  const datastores = graph.datastores.map((datastore) => {
    const services = uniqueSorted(
      graph.edges
        .filter((edge) => isDatastoreAccessEdge(edge.kind) && edge.to === datastore.id)
        .map((edge) => nodeName(graph, edge.from)),
    );
    const evidenceFiles = uniqueSorted(
      graph.edges
        .filter((edge) => edge.to === datastore.id)
        .flatMap((edge) => edge.evidence.map((item) => item.file)),
    );
    return {
      kind: "datastore" as const,
      datastoreId: datastore.id,
      name: datastore.name,
      datastoreKind: datastore.datastoreKind,
      services,
      evidenceFiles,
    };
  });

  return {
    http: http.filter((item) => {
      if (service && item.serviceId !== service.id && !item.consumers.includes(service.name)) {
        return false;
      }
      return true;
    }),
    queues: queues.filter((item) => {
      if (protocol && protocol !== "queue" && protocol !== "event") {
        return false;
      }
      if (
        service &&
        !item.publishers.includes(service.name) &&
        !item.subscribers.includes(service.name)
      ) {
        return false;
      }
      return item.publishers.length + item.subscribers.length > 0;
    }),
    datastores: datastores.filter((item) => {
      if (protocol && protocol !== "db" && protocol !== "datastore") {
        return false;
      }
      if (service && !item.services.includes(service.name)) {
        return false;
      }
      return item.services.length >= 2 || Boolean(service);
    }),
  };
}

export function searchArchitecture(graph: AtlasGraph, query: string, limit = 50): SearchResult {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    throw new Error("search_architecture requires a non-empty query");
  }
  const hits: SearchHit[] = [];

  for (const service of graph.services) {
    if (matches(needle, service.id, service.name, service.repoPath, service.language, service.folderName)) {
      hits.push({
        type: "service",
        id: service.id,
        name: service.name,
        detail: `${service.language} service at ${service.repoPath || "(infra only)"}`,
        files: uniqueSorted(service.evidence.map((item) => item.file)),
      });
    }
    for (const endpoint of service.endpoints) {
      if (
        matches(
          needle,
          endpoint.id,
          endpoint.path,
          endpoint.method,
          endpoint.operationId,
          endpoint.summary,
          endpoint.protocol,
        )
      ) {
        hits.push({
          type: "endpoint",
          id: endpoint.id,
          name: `${endpoint.method ?? endpoint.protocol} ${endpoint.path ?? endpoint.id}`.trim(),
          detail: `${service.name} endpoint`,
          files: uniqueSorted(endpoint.evidence.map((item) => item.file)),
        });
      }
    }
  }

  for (const queue of graph.queues) {
    if (matches(needle, queue.id, queue.name, queue.queueKind, queue.broker)) {
      hits.push({
        type: "queue",
        id: queue.id,
        name: queue.name,
        detail: `${queue.queueKind} queue/topic`,
        files: uniqueSorted(queue.evidence.map((item) => item.file)),
      });
    }
  }

  for (const datastore of graph.datastores) {
    if (matches(needle, datastore.id, datastore.name, datastore.datastoreKind)) {
      hits.push({
        type: "datastore",
        id: datastore.id,
        name: datastore.name,
        detail: `${datastore.datastoreKind} datastore`,
        files: uniqueSorted(datastore.evidence.map((item) => item.file)),
      });
    }
  }

  for (const external of graph.externals) {
    if (matches(needle, external.id, external.name)) {
      hits.push({
        type: "external",
        id: external.id,
        name: external.name,
        detail: "external API",
        files: uniqueSorted(external.evidence.map((item) => item.file)),
      });
    }
  }

  const files = uniqueSorted([
    ...graph.services.flatMap((service) => [
      ...service.evidence.map((item) => item.file),
      ...service.endpoints.flatMap((endpoint) => endpoint.evidence.map((item) => item.file)),
    ]),
    ...graph.edges.flatMap((edge) => edge.evidence.map((item) => item.file)),
    ...graph.datastores.flatMap((node) => node.evidence.map((item) => item.file)),
    ...graph.queues.flatMap((node) => node.evidence.map((item) => item.file)),
    ...graph.externals.flatMap((node) => node.evidence.map((item) => item.file)),
  ]);
  for (const file of files) {
    if (file.toLowerCase().includes(needle)) {
      hits.push({
        type: "file",
        id: file,
        name: file,
        detail: "evidence file path",
        files: [file],
      });
    }
  }

  return { query, hits: hits.slice(0, limit) };
}

export function requireService(graph: AtlasGraph, query: string): ServiceNode {
  const service = findService(graph, query);
  if (!service) {
    throw new Error(`Unknown service: ${query}`);
  }
  return service;
}

export function findGraphNode(graph: AtlasGraph, id: string): GraphNode | undefined {
  return (
    graph.services.find((node) => node.id === id) ??
    graph.datastores.find((node) => node.id === id) ??
    graph.queues.find((node) => node.id === id) ??
    graph.externals.find((node) => node.id === id)
  );
}

function neighbors(graph: AtlasGraph, serviceId: string, direction: "upstream" | "downstream"): NeighborRef[] {
  const edges =
    direction === "upstream"
      ? graph.edges.filter((edge) => edge.from === serviceId)
      : graph.edges.filter((edge) => edge.to === serviceId);
  const refs: NeighborRef[] = [];
  for (const edge of edges) {
    const otherId = direction === "upstream" ? edge.to : edge.from;
    const node = findGraphNode(graph, otherId);
    const ref: NeighborRef = {
      id: otherId,
      name: nodeName(graph, otherId),
      kind: node?.kind ?? "external",
      via: edge.kind,
    };
    if (edge.contract) {
      ref.contract = edge.contract;
    }
    refs.push(ref);
  }
  if (direction === "downstream") {
    const published = graph.edges.filter((edge) => edge.kind === "queue-publish" && edge.from === serviceId);
    for (const publish of published) {
      for (const sub of graph.edges.filter((edge) => edge.kind === "queue-subscribe" && edge.from === publish.to)) {
        refs.push({
          id: sub.to,
          name: nodeName(graph, sub.to),
          kind: "service",
          via: "queue-subscribe",
          contract: publish.contract ?? nodeName(graph, publish.to),
        });
      }
    }
  }
  return dedupeNeighbors(refs);
}

function dedupeNeighbors(refs: NeighborRef[]): NeighborRef[] {
  const seen = new Set<string>();
  const result: NeighborRef[] = [];
  for (const ref of refs) {
    const key = `${ref.id}:${ref.via}:${ref.contract ?? ""}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(ref);
  }
  return result.sort((a, b) => a.name.localeCompare(b.name) || a.via.localeCompare(b.via));
}

function adjacentNames(graph: AtlasGraph, serviceId: string, prefix: string): string[] {
  return uniqueSorted(
    graph.edges
      .filter((edge) => edge.from === serviceId && edge.to.startsWith(prefix))
      .map((edge) => nodeName(graph, edge.to)),
  );
}

function queueNamesForService(graph: AtlasGraph, serviceId: string): string[] {
  return uniqueSorted(
    graph.edges
      .filter(
        (edge) =>
          (edge.from === serviceId && edge.to.startsWith("queue:")) ||
          (edge.to === serviceId && edge.from.startsWith("queue:")),
      )
      .map((edge) => nodeName(graph, edge.from.startsWith("queue:") ? edge.from : edge.to)),
  );
}

function sharedResources(graph: AtlasGraph, serviceId: string, kind: "datastore" | "queue"): SharedResource[] {
  const prefix = kind === "datastore" ? "datastore:" : "queue:";
  const owned = new Set(
    graph.edges
      .filter((edge) => {
        if (kind === "datastore") {
          return edge.from === serviceId && edge.to.startsWith(prefix);
        }
        return (
          (edge.from === serviceId && edge.to.startsWith(prefix)) ||
          (edge.to === serviceId && edge.from.startsWith(prefix))
        );
      })
      .map((edge) => (edge.from.startsWith(prefix) ? edge.from : edge.to)),
  );

  const resources: SharedResource[] = [];
  for (const id of owned) {
    const services = uniqueSorted(
      graph.edges
        .filter((edge) => edge.from === id || edge.to === id)
        .flatMap((edge) => [edge.from, edge.to])
        .filter((nodeId) => nodeId.startsWith("service:"))
        .map((nodeId) => nodeName(graph, nodeId)),
    );
    if (services.length < 2) {
      continue;
    }
    resources.push({
      id,
      name: nodeName(graph, id),
      kind,
      services,
    });
  }
  return resources.sort((a, b) => a.name.localeCompare(b.name));
}

function shortestPaths(
  graph: AtlasGraph,
  startId: string,
  goalId: string,
  mode: "forward" | "undirected",
): Array<{ hops: PathHop[]; edges: PathEdge[] }> {
  if (startId === goalId) {
    return [{ hops: [hopFor(graph, startId)], edges: [] }];
  }

  const adjacency = buildAdjacency(graph, mode);
  const queue: Array<{ nodeId: string; hops: string[]; edges: Edge[] }> = [
    { nodeId: startId, hops: [startId], edges: [] },
  ];
  const best = new Map<string, number>([[startId, 0]]);
  const found: Array<{ hops: PathHop[]; edges: PathEdge[] }> = [];
  let bestLength = Number.POSITIVE_INFINITY;

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) {
      break;
    }
    if (current.edges.length >= bestLength) {
      continue;
    }
    for (const step of adjacency.get(current.nodeId) ?? []) {
      if (current.hops.includes(step.to)) {
        continue;
      }
      const nextHops = [...current.hops, step.to];
      const nextEdges = [...current.edges, step.edge];
      const length = nextEdges.length;
      const previous = best.get(step.to);
      if (previous !== undefined && length > previous) {
        continue;
      }
      best.set(step.to, length);
      if (step.to === goalId) {
        if (length < bestLength) {
          found.length = 0;
          bestLength = length;
        }
        if (length === bestLength && found.length < 8) {
          found.push({
            hops: nextHops.map((id) => hopFor(graph, id)),
            edges: nextEdges.map(toPathEdge),
          });
        }
        continue;
      }
      queue.push({ nodeId: step.to, hops: nextHops, edges: nextEdges });
    }
  }

  return found;
}

function buildAdjacency(
  graph: AtlasGraph,
  mode: "forward" | "undirected",
): Map<string, Array<{ to: string; edge: Edge }>> {
  const adjacency = new Map<string, Array<{ to: string; edge: Edge }>>();
  const add = (from: string, to: string, edge: Edge): void => {
    const list = adjacency.get(from) ?? [];
    list.push({ to, edge });
    adjacency.set(from, list);
  };
  for (const edge of graph.edges) {
    add(edge.from, edge.to, edge);
    if (mode === "undirected") {
      add(edge.to, edge.from, edge);
    }
  }
  return adjacency;
}

function hopFor(graph: AtlasGraph, id: string): PathHop {
  const node = findGraphNode(graph, id);
  return {
    id,
    name: nodeName(graph, id),
    kind: node?.kind ?? "external",
  };
}

function toPathEdge(edge: Edge): PathEdge {
  const item: PathEdge = {
    id: edge.id,
    from: edge.from,
    to: edge.to,
    kind: edge.kind,
    evidence: edge.evidence,
  };
  if (edge.contract) {
    item.contract = edge.contract;
  }
  return item;
}

function isSharedEndpointProtocol(protocol: string): protocol is "http" | "grpc" | "graphql" {
  return protocol === "http" || protocol === "grpc" || protocol === "graphql";
}

function isSharedEndpoint(endpoint: Endpoint): endpoint is Endpoint & { protocol: "http" | "grpc" | "graphql" } {
  return isSharedEndpointProtocol(endpoint.protocol);
}

function consumerEdgeMatches(protocol: "http" | "grpc" | "graphql", edgeKind: Edge["kind"]): boolean {
  switch (protocol) {
    case "http":
    case "graphql":
      return edgeKind === "http" || edgeKind === "http-call";
    case "grpc":
      return edgeKind === "grpc";
    default: {
      const exhaustive: never = protocol;
      return exhaustive;
    }
  }
}

function isDatastoreAccessEdge(kind: Edge["kind"]): boolean {
  return kind === "db-access" || kind === "data-read" || kind === "data-write";
}

function endpointMatchesProtocol(endpointProtocol: string, requested: string | undefined): boolean {
  if (!requested) {
    return true;
  }
  return endpointProtocol === requested;
}

function formatEndpoint(endpoint: Endpoint): string {
  return `${endpoint.method ?? endpoint.protocol} ${endpoint.path ?? endpoint.id}`.trim();
}

function matches(needle: string, ...values: Array<string | undefined>): boolean {
  return values.some((value) => (value ?? "").toLowerCase().includes(needle));
}

export function evidenceMatchesFiles(evidence: Evidence[], files: string[]): boolean {
  return evidence.some((item) => files.some((file) => pathsMatch(item.file, file)));
}
