import type {
  AtlasGraph,
  DatastoreNode,
  Edge,
  Evidence,
  ExternalNode,
  IngestInventory,
  QueueNode,
  RawCall,
  ServiceNode,
} from "../domain/types.js";
import {
  datastoreId,
  edgeId,
  externalId,
  queueId,
  serviceId,
  slug,
} from "../domain/ids.js";
import { classifyDatastoreName, classifyQueueName, hostnameAliases } from "../util/classify.js";

export function buildGraph(inventory: IngestInventory): AtlasGraph {
  const aliasToNode = new Map<string, string>();
  const services = new Map<string, ServiceNode>();
  const datastores = new Map<string, DatastoreNode>();
  const queues = new Map<string, QueueNode>();
  const externals = new Map<string, ExternalNode>();
  const edges = new Map<string, Edge>();

  for (const repo of inventory.repos) {
    const id = serviceId(repo.id);
    const node: ServiceNode = {
      id,
      kind: "service",
      name: repo.id,
      repoPath: repo.relPath,
      language: repo.language,
      ports: inventory.portsByService[repo.id] ?? [],
      endpoints: inventory.endpoints.filter((endpoint) => endpoint.serviceId === repo.id),
      evidence: [
        {
          file: repo.relPath,
          line: 1,
          snippet: `discovered repository ${repo.relPath}`,
          extractor: "discover",
        },
      ],
    };
    services.set(id, node);
    registerAliases(aliasToNode, id, [repo.id, repo.name, slug(repo.name)]);
  }

  for (const hint of inventory.infraHints) {
    switch (hint.role) {
      case "datastore": {
        const id = datastoreId(hint.id);
        const existing = datastores.get(id);
        if (existing) {
          existing.evidence.push(hint.evidence);
        } else {
          datastores.set(id, {
            id,
            kind: "datastore",
            name: hint.name,
            datastoreKind: hint.datastoreKind ?? classifyDatastoreName(hint.name),
            evidence: [hint.evidence],
          });
        }
        registerAliases(aliasToNode, id, [hint.id, hint.name, hint.datastoreKind ?? hint.name]);
        break;
      }
      case "queue": {
        const id = queueId(hint.id);
        const existing = queues.get(id);
        if (existing) {
          existing.evidence.push(hint.evidence);
        } else {
          queues.set(id, {
            id,
            kind: "queue",
            name: hint.name,
            queueKind: hint.queueKind ?? classifyQueueName(hint.name),
            broker: hint.name,
            evidence: [hint.evidence],
          });
        }
        registerAliases(aliasToNode, id, [hint.id, hint.name]);
        break;
      }
      case "service": {
        const id = serviceId(hint.id);
        if (!services.has(id) && !inventory.repos.some((repo) => repo.id === hint.id)) {
          // Infra-only process with no local repo still appears as a service boundary.
          services.set(id, {
            id,
            kind: "service",
            name: hint.name,
            repoPath: "",
            language: "unknown",
            ports: inventory.portsByService[hint.id] ?? [],
            endpoints: [],
            evidence: [hint.evidence],
          });
        }
        const service = services.get(id);
        if (service) {
          service.evidence.push(hint.evidence);
          const ports = inventory.portsByService[hint.id] ?? [];
          service.ports = [...new Set([...service.ports, ...ports])].sort((a, b) => a - b);
        }
        registerAliases(aliasToNode, id, [hint.id, hint.name]);
        break;
      }
      case "external": {
        const id = externalId(hint.id);
        externals.set(id, {
          id,
          kind: "external",
          name: hint.name,
          evidence: [hint.evidence],
        });
        registerAliases(aliasToNode, id, [hint.id, hint.name]);
        break;
      }
      default: {
        const exhaustive: never = hint.role;
        throw new Error(`Unhandled infra role: ${exhaustive}`);
      }
    }
  }

  for (const dep of inventory.dependsOn) {
    const from = resolveAlias(aliasToNode, dep.from);
    const to = resolveAlias(aliasToNode, dep.to);
    if (!from || !to || from === to) {
      continue;
    }
    addEdge(edges, from, to, edgeKindForTarget(to), undefined, dep.evidence);
  }

  for (const call of inventory.calls) {
    applyCall(call, aliasToNode, services, datastores, queues, externals, edges);
  }

  return {
    version: "1",
    generatedAt: new Date().toISOString(),
    workspace: inventory.workspace,
    firm: inventory.firm,
    services: [...services.values()].sort((a, b) => a.name.localeCompare(b.name)),
    datastores: [...datastores.values()].sort((a, b) => a.name.localeCompare(b.name)),
    queues: [...queues.values()].sort((a, b) => a.name.localeCompare(b.name)),
    externals: [...externals.values()].sort((a, b) => a.name.localeCompare(b.name)),
    edges: [...edges.values()].sort((a, b) => a.id.localeCompare(b.id)),
  };
}

function applyCall(
  call: RawCall,
  aliasToNode: Map<string, string>,
  services: Map<string, ServiceNode>,
  datastores: Map<string, DatastoreNode>,
  queues: Map<string, QueueNode>,
  externals: Map<string, ExternalNode>,
  edges: Map<string, Edge>,
): void {
  const from = serviceId(call.fromServiceId);
  if (!services.has(from)) {
    return;
  }

  if (call.protocol === "queue") {
    const topic = call.targetHint;
    const id = queueId(topic);
    const existing = queues.get(id);
    if (existing) {
      existing.evidence.push(call.evidence);
    } else {
      queues.set(id, {
        id,
        kind: "queue",
        name: topic,
        queueKind: "kafka",
        evidence: [call.evidence],
      });
    }
    registerAliases(aliasToNode, id, [topic]);
    const subscribe = call.contract?.startsWith("subscribe:") ?? call.evidence.extractor.includes("subscribe");
    addEdge(
      edges,
      subscribe ? id : from,
      subscribe ? from : id,
      subscribe ? "queue-subscribe" : "queue-publish",
      topic,
      call.evidence,
    );
    return;
  }

  if (call.protocol === "db") {
    let target = resolveAlias(aliasToNode, call.targetHint);
    if (!target) {
      const kind = classifyDatastoreName(call.targetHint);
      const name = kind === "unknown" ? call.targetHint : kind;
      const id = datastoreId(name);
      if (!datastores.has(id)) {
        datastores.set(id, {
          id,
          kind: "datastore",
          name,
          datastoreKind: kind,
          evidence: [call.evidence],
        });
      }
      registerAliases(aliasToNode, id, [name, call.targetHint]);
      target = id;
    }
    addEdge(edges, from, target, "db-access", undefined, call.evidence);
    return;
  }

  let target = resolveAlias(aliasToNode, call.targetHint);
  if (!target) {
    const id = externalId(call.targetHint);
    if (!externals.has(id)) {
      externals.set(id, {
        id,
        kind: "external",
        name: call.targetHint,
        evidence: [call.evidence],
      });
    }
    registerAliases(aliasToNode, id, [call.targetHint]);
    target = id;
  }

  const kind = call.protocol === "grpc" ? "grpc" : target.startsWith("datastore:")
    ? "db-access"
    : target.startsWith("queue:")
      ? "depends-on"
      : "http";
  addEdge(edges, from, target, kind, call.contract, call.evidence);
}

function addEdge(
  edges: Map<string, Edge>,
  from: string,
  to: string,
  kind: Edge["kind"],
  contract: string | undefined,
  evidence: Evidence,
): void {
  const id = edgeId(from, to, kind, contract);
  const existing = edges.get(id);
  if (existing) {
    if (!existing.evidence.some((item) => item.file === evidence.file && item.line === evidence.line)) {
      existing.evidence.push(evidence);
    }
    return;
  }
  const edge: Edge = { id, from, to, kind, evidence: [evidence] };
  if (contract) {
    edge.contract = contract;
  }
  edges.set(id, edge);
}

function edgeKindForTarget(target: string): Edge["kind"] {
  if (target.startsWith("datastore:")) {
    return "db-access";
  }
  if (target.startsWith("queue:")) {
    return "depends-on";
  }
  return "depends-on";
}

function registerAliases(map: Map<string, string>, nodeId: string, aliases: string[]): void {
  for (const alias of aliases) {
    for (const variant of hostnameAliases(alias)) {
      map.set(variant, nodeId);
    }
    map.set(slug(alias), nodeId);
    map.set(alias.toLowerCase(), nodeId);
  }
}

function resolveAlias(map: Map<string, string>, hint: string): string | undefined {
  const aliases = hostnameAliases(hint);
  for (const alias of aliases) {
    const found = map.get(alias) ?? map.get(slug(alias));
    if (found) {
      return found;
    }
  }
  return map.get(hint.toLowerCase());
}

export function nodeName(graph: AtlasGraph, id: string): string {
  const service = graph.services.find((node) => node.id === id);
  if (service) {
    return service.name;
  }
  const datastore = graph.datastores.find((node) => node.id === id);
  if (datastore) {
    return datastore.name;
  }
  const queue = graph.queues.find((node) => node.id === id);
  if (queue) {
    return queue.name;
  }
  const external = graph.externals.find((node) => node.id === id);
  if (external) {
    return external.name;
  }
  return id;
}

export function findService(graph: AtlasGraph, query: string): ServiceNode | undefined {
  const needle = query.toLowerCase();
  return graph.services.find(
    (service) =>
      service.id === query ||
      service.name.toLowerCase() === needle ||
      service.id === serviceId(query) ||
      slug(service.name) === slug(query),
  );
}
