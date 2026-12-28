import type { BuiltinEdgeKind, EdgeKind, Protocol } from "../domain/types.js";

export interface EdgeTypeDefinition {
  kind: EdgeKind;
  name: string;
  protocol: Protocol;
  description: string;
}

const edgeTypes = new Map<string, EdgeTypeDefinition>();
let builtinsRegistered = false;

export function registerEdgeType(definition: EdgeTypeDefinition): void {
  const kind = definition.kind.trim();
  if (!kind) {
    throw new Error("Edge type kind must be a non-empty string");
  }
  edgeTypes.set(kind, { ...definition, kind });
}

export function unregisterEdgeType(kind: string): boolean {
  return edgeTypes.delete(kind);
}

export function getEdgeType(kind: string): EdgeTypeDefinition | undefined {
  ensureBuiltinEdgeTypes();
  return edgeTypes.get(kind);
}

export function listEdgeTypes(): EdgeTypeDefinition[] {
  ensureBuiltinEdgeTypes();
  return [...edgeTypes.values()];
}

export function isRegisteredEdgeType(kind: string): boolean {
  ensureBuiltinEdgeTypes();
  return edgeTypes.has(kind);
}

export function protocolForEdgeKind(kind: EdgeKind): Protocol {
  return getEdgeType(kind)?.protocol ?? "infra";
}

export function resetEdgeTypesForTests(): void {
  edgeTypes.clear();
  builtinsRegistered = false;
  ensureBuiltinEdgeTypes();
}

export function ensureBuiltinEdgeTypes(): void {
  if (builtinsRegistered) {
    return;
  }
  builtinsRegistered = true;
  for (const definition of BUILTIN_EDGE_TYPES) {
    if (!edgeTypes.has(definition.kind)) {
      edgeTypes.set(definition.kind, definition);
    }
  }
}

const BUILTIN_EDGE_TYPES: Array<EdgeTypeDefinition & { kind: BuiltinEdgeKind }> = [
  {
    kind: "http",
    name: "HTTP",
    protocol: "http",
    description: "Synchronous HTTP call inferred from source or contracts.",
  },
  {
    kind: "http-call",
    name: "HTTP call",
    protocol: "http",
    description: "Explicit HTTP call edge type for registered extractors.",
  },
  {
    kind: "grpc",
    name: "gRPC",
    protocol: "grpc",
    description: "Synchronous gRPC call inferred from generated stubs or channel hosts.",
  },
  {
    kind: "queue-publish",
    name: "Queue publish",
    protocol: "queue",
    description: "Service publishes to a topic.",
  },
  {
    kind: "queue-subscribe",
    name: "Queue subscribe",
    protocol: "queue",
    description: "Topic delivers to a service.",
  },
  {
    kind: "db-access",
    name: "Datastore access",
    protocol: "db",
    description: "Service reads or writes a datastore.",
  },
  {
    kind: "data-read",
    name: "Data read",
    protocol: "db",
    description: "Service reads a named datastore resource.",
  },
  {
    kind: "data-write",
    name: "Data write",
    protocol: "db",
    description: "Service writes a named datastore resource.",
  },
  {
    kind: "depends-on",
    name: "Depends on",
    protocol: "infra",
    description: "Coarser Compose, Kubernetes, or environment dependency.",
  },
  {
    kind: "workflow-trigger",
    name: "Workflow trigger",
    protocol: "infra",
    description: "Workflow or job step triggers another service or job.",
  },
  {
    kind: "manual-override",
    name: "Manual override",
    protocol: "infra",
    description: "Edge added or relabeled from workspace configuration.",
  },
];
