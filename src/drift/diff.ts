import type {
  AtlasGraph,
  BlastRadiusDrift,
  DriftEdgeRef,
  DriftEndpointRef,
  DriftNodeRef,
  DriftReport,
  DriftSummary,
  Edge,
  Endpoint,
  GraphNode,
  ServiceNode,
} from "../domain/types.js";
import { analyzeBlastRadius } from "../graph/blast-radius.js";

export function diffGraphs(previous: AtlasGraph, next: AtlasGraph): DriftReport {
  const addedServices = addedNodes(previous.services, next.services);
  const removedServices = addedNodes(next.services, previous.services);
  const addedDatastores = addedNodes(previous.datastores, next.datastores);
  const removedDatastores = addedNodes(next.datastores, previous.datastores);
  const addedQueues = addedNodes(previous.queues, next.queues);
  const removedQueues = addedNodes(next.queues, previous.queues);
  const addedExternals = addedNodes(previous.externals, next.externals);
  const removedExternals = addedNodes(next.externals, previous.externals);
  const addedEdges = addedEdgeRefs(previous.edges, next.edges);
  const removedEdges = addedEdgeRefs(next.edges, previous.edges);
  const endpointsAdded = endpointDiff(previous.services, next.services);
  const endpointsRemoved = endpointDiff(next.services, previous.services);
  const blastRadiusChanges = blastRadiusDiff(previous, next);

  const summary: DriftSummary = {
    addedServices: addedServices.length,
    removedServices: removedServices.length,
    addedDatastores: addedDatastores.length,
    removedDatastores: removedDatastores.length,
    addedQueues: addedQueues.length,
    removedQueues: removedQueues.length,
    addedExternals: addedExternals.length,
    removedExternals: removedExternals.length,
    addedEdges: addedEdges.length,
    removedEdges: removedEdges.length,
    endpointsAdded: endpointsAdded.length,
    endpointsRemoved: endpointsRemoved.length,
    blastRadiusChanges: blastRadiusChanges.length,
  };

  return {
    hasDrift: summaryHasDrift(summary),
    baseline: false,
    previousGraphUnreadable: false,
    summary,
    addedServices,
    removedServices,
    addedDatastores,
    removedDatastores,
    addedQueues,
    removedQueues,
    addedExternals,
    removedExternals,
    addedEdges,
    removedEdges,
    endpointsAdded,
    endpointsRemoved,
    blastRadiusChanges,
  };
}

export function baselineDriftReport(previousGraphUnreadable = false): DriftReport {
  return {
    hasDrift: false,
    baseline: true,
    previousGraphUnreadable,
    summary: emptySummary(),
    addedServices: [],
    removedServices: [],
    addedDatastores: [],
    removedDatastores: [],
    addedQueues: [],
    removedQueues: [],
    addedExternals: [],
    removedExternals: [],
    addedEdges: [],
    removedEdges: [],
    endpointsAdded: [],
    endpointsRemoved: [],
    blastRadiusChanges: [],
  };
}

function addedNodes(previous: GraphNode[], next: GraphNode[]): DriftNodeRef[] {
  const previousIds = new Set(previous.map((node) => node.id));
  return next
    .filter((node) => !previousIds.has(node.id))
    .map((node) => ({ id: node.id, name: node.name, kind: node.kind }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function addedEdgeRefs(previous: Edge[], next: Edge[]): DriftEdgeRef[] {
  const previousIds = new Set(previous.map((edge) => edge.id));
  return next
    .filter((edge) => !previousIds.has(edge.id))
    .map((edge) => edgeRef(edge))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function edgeRef(edge: Edge): DriftEdgeRef {
  const ref: DriftEdgeRef = {
    id: edge.id,
    from: edge.from,
    to: edge.to,
    kind: edge.kind,
    evidencePaths: unique(edge.evidence.map((item) => `${item.file}:${item.line}`)),
  };
  if (edge.contract) {
    ref.contract = edge.contract;
  }
  return ref;
}

function endpointDiff(previous: ServiceNode[], next: ServiceNode[]): DriftEndpointRef[] {
  const previousById = new Map(previous.map((service) => [service.id, service]));
  const changes: DriftEndpointRef[] = [];
  for (const service of next) {
    const before = previousById.get(service.id);
    if (!before) {
      continue;
    }
    const previousIds = new Set(before.endpoints.map((endpoint) => endpoint.id));
    for (const endpoint of service.endpoints) {
      if (!previousIds.has(endpoint.id)) {
        changes.push(endpointRef(service, endpoint));
      }
    }
  }
  return changes.sort((a, b) => a.id.localeCompare(b.id));
}

function endpointRef(service: ServiceNode, endpoint: Endpoint): DriftEndpointRef {
  const ref: DriftEndpointRef = {
    id: endpoint.id,
    serviceId: service.id,
    serviceName: service.name,
    protocol: endpoint.protocol,
  };
  if (endpoint.method) {
    ref.method = endpoint.method;
  }
  if (endpoint.path) {
    ref.path = endpoint.path;
  }
  return ref;
}

function blastRadiusDiff(previous: AtlasGraph, next: AtlasGraph): BlastRadiusDrift[] {
  const previousIds = new Set(previous.services.map((service) => service.id));
  const changes: BlastRadiusDrift[] = [];
  for (const service of next.services) {
    if (!previousIds.has(service.id)) {
      continue;
    }
    const before = analyzeBlastRadius(previous, service.id);
    const after = analyzeBlastRadius(next, service.id);
    if (
      before.upstreamServices.length === after.upstreamServices.length &&
      before.downstreamServices.length === after.downstreamServices.length
    ) {
      continue;
    }
    changes.push({
      serviceId: service.id,
      serviceName: service.name,
      previousUpstreamCount: before.upstreamServices.length,
      nextUpstreamCount: after.upstreamServices.length,
      previousDownstreamCount: before.downstreamServices.length,
      nextDownstreamCount: after.downstreamServices.length,
    });
  }
  return changes.sort((a, b) => a.serviceId.localeCompare(b.serviceId));
}

function summaryHasDrift(summary: DriftSummary): boolean {
  return (
    summary.addedServices +
      summary.removedServices +
      summary.addedDatastores +
      summary.removedDatastores +
      summary.addedQueues +
      summary.removedQueues +
      summary.addedExternals +
      summary.removedExternals +
      summary.addedEdges +
      summary.removedEdges +
      summary.endpointsAdded +
      summary.endpointsRemoved +
      summary.blastRadiusChanges >
    0
  );
}

function emptySummary(): DriftSummary {
  return {
    addedServices: 0,
    removedServices: 0,
    addedDatastores: 0,
    removedDatastores: 0,
    addedQueues: 0,
    removedQueues: 0,
    addedExternals: 0,
    removedExternals: 0,
    addedEdges: 0,
    removedEdges: 0,
    endpointsAdded: 0,
    endpointsRemoved: 0,
    blastRadiusChanges: 0,
  };
}

function unique(values: string[]): string[] {
  return [...new Set(values)].sort();
}
