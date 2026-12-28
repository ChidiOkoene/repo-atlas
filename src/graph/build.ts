import type {
  AtlasGraph,
  DatastoreNode,
  DiscoveredRepo,
  Edge,
  Evidence,
  ExternalNode,
  IngestInventory,
  QueueNode,
  RawCall,
  ServiceNode,
} from "../domain/types.js";
import {
  UniqueIdAllocator,
  datastoreId,
  edgeId,
  externalId,
  queueId,
  safeFolderName,
  serviceId,
  slug,
  topicSlug,
} from "../domain/ids.js";
import { warning } from "../domain/warnings.js";
import { layerForDatastoreKind } from "../registry/datastores.js";
import { classifyDatastoreName, classifyQueueName, hostnameAliases } from "../util/classify.js";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0"]);

export function buildGraph(inventory: IngestInventory): AtlasGraph {
  const aliasToNode = new Map<string, string>();
  const services = new Map<string, ServiceNode>();
  const datastores = new Map<string, DatastoreNode>();
  const queues = new Map<string, QueueNode>();
  const externals = new Map<string, ExternalNode>();
  const edges = new Map<string, Edge>();
  const repoIdToNode = new Map<string, string>();
  const serviceIds = new UniqueIdAllocator();
  const queueIds = new UniqueIdAllocator();
  const datastoreIds = new UniqueIdAllocator();
  const externalIds = new UniqueIdAllocator();
  const warnings = [...inventory.warnings];

  for (const repo of inventory.repos) {
    const allocated = allocateService(serviceIds, repo.id, warnings);
    const node = serviceFromRepo(repo, allocated.id, allocated.folder, inventory);
    services.set(allocated.id, node);
    repoIdToNode.set(repo.id, allocated.id);
    registerAliases(aliasToNode, allocated.id, [repo.id, repo.name, slug(repo.name), allocated.folder]);
  }

  for (const hint of inventory.infraHints) {
    switch (hint.role) {
      case "datastore": {
        const base = datastoreId(hint.id);
        const id = datastoreIds.allocate(base, hint.name);
        if (id !== base) {
          warnings.push(warning("id-collision", `Datastore id ${base} collided; assigned ${id}`));
        }
        const existing = datastores.get(id);
        if (existing) {
          existing.evidence.push(hint.evidence);
        } else {
          const datastoreKind = hint.datastoreKind ?? classifyDatastoreName(hint.name);
          datastores.set(id, {
            id,
            kind: "datastore",
            name: hint.name,
            datastoreKind,
            layer: hint.layer ?? layerForDatastoreKind(datastoreKind),
            evidence: [hint.evidence],
          });
        }
        registerAliases(aliasToNode, id, [hint.id, hint.name, hint.datastoreKind ?? hint.name]);
        break;
      }
      case "queue": {
        const allocated = allocateQueue(queueIds, hint.id, warnings);
        const existing = queues.get(allocated);
        if (existing) {
          existing.evidence.push(hint.evidence);
        } else {
          queues.set(allocated, {
            id: allocated,
            kind: "queue",
            name: hint.name,
            queueKind: hint.queueKind ?? classifyQueueName(hint.name),
            broker: hint.name,
            evidence: [hint.evidence],
          });
        }
        registerAliases(aliasToNode, allocated, [hint.id, hint.name], topicSlug, false);
        break;
      }
      case "service": {
        const existingId = resolveAlias(aliasToNode, hint.id);
        if (existingId && services.has(existingId)) {
          const service = services.get(existingId);
          if (service) {
            service.evidence.push(hint.evidence);
            const ports = inventory.portsByService[hint.id] ?? [];
            service.ports = [...new Set([...service.ports, ...ports])].sort((a, b) => a - b);
          }
          break;
        }
        if (!inventory.repos.some((repo) => repo.id === hint.id || repo.name === hint.id)) {
          const allocated = allocateService(serviceIds, hint.id, warnings);
          services.set(allocated.id, {
            id: allocated.id,
            kind: "service",
            name: hint.name,
            folderName: allocated.folder,
            repoPath: "",
            language: "unknown",
            ports: inventory.portsByService[hint.id] ?? [],
            endpoints: [],
            evidence: [hint.evidence],
          });
          registerAliases(aliasToNode, allocated.id, [hint.id, hint.name, allocated.folder]);
        }
        break;
      }
      case "external": {
        const id = externalIds.allocate(externalId(hint.id), hint.name);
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
    applyCall(
      call,
      repoIdToNode,
      aliasToNode,
      services,
      datastores,
      queues,
      externals,
      edges,
      queueIds,
      datastoreIds,
      externalIds,
      warnings,
    );
  }

  linkGenericDatastores(datastores, edges, warnings);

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
    warnings,
  };
}

function allocateService(
  allocator: UniqueIdAllocator,
  raw: string,
  warnings: AtlasGraph["warnings"],
): { id: string; folder: string } {
  const safe = safeFolderName(raw);
  if (safe.rejected || safe.sanitized) {
    warnings.push(
      warning(
        "sanitized-name",
        safe.rejected
          ? `Rejected unsafe service name "${raw}"; using folder ${safe.folder}`
          : `Sanitized service name "${raw}" to folder ${safe.folder}`,
      ),
    );
  }
  const base = `service:${safe.folder}`;
  const id = allocator.allocate(base, raw);
  if (id !== base) {
    warnings.push(warning("id-collision", `Service id ${base} collided for "${raw}"; assigned ${id}`));
  }
  const folder = id.slice("service:".length);
  return { id, folder };
}

function allocateQueue(
  allocator: UniqueIdAllocator,
  raw: string,
  warnings: AtlasGraph["warnings"],
): string {
  const base = queueId(raw);
  const id = allocator.allocate(base, raw);
  if (id !== base) {
    warnings.push(warning("id-collision", `Queue/topic id ${base} collided for "${raw}"; assigned ${id}`));
  }
  return id;
}

function serviceFromRepo(
  repo: DiscoveredRepo,
  id: string,
  folder: string,
  inventory: IngestInventory,
): ServiceNode {
  const node: ServiceNode = {
    id,
    kind: "service",
    name: repo.id,
    folderName: folder,
    repoPath: repo.relPath,
    language: repo.language,
    ports: inventory.portsByService[repo.id] ?? inventory.portsByService[repo.name] ?? [],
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
  if (repo.packageManager) {
    node.packageManager = repo.packageManager;
  }
  if (repo.scripts) {
    node.scripts = repo.scripts;
  }
  if (repo.pythonInstall) {
    node.pythonInstall = repo.pythonInstall;
  }
  return node;
}

function applyCall(
  call: RawCall,
  repoIdToNode: Map<string, string>,
  aliasToNode: Map<string, string>,
  services: Map<string, ServiceNode>,
  datastores: Map<string, DatastoreNode>,
  queues: Map<string, QueueNode>,
  externals: Map<string, ExternalNode>,
  edges: Map<string, Edge>,
  queueIds: UniqueIdAllocator,
  datastoreIds: UniqueIdAllocator,
  externalIds: UniqueIdAllocator,
  warnings: AtlasGraph["warnings"],
): void {
  const from = repoIdToNode.get(call.fromServiceId) ?? resolveAlias(aliasToNode, call.fromServiceId);
  if (!from || !services.has(from)) {
    return;
  }

  if (call.protocol === "queue") {
    const topic = call.targetHint;
    let id = resolveQueueAlias(aliasToNode, topic);
    if (!id || !queues.has(id)) {
      id = allocateQueue(queueIds, topic, warnings);
      queues.set(id, {
        id,
        kind: "queue",
        name: topic,
        queueKind: "kafka",
        evidence: [call.evidence],
      });
      registerAliases(aliasToNode, id, [topic], topicSlug, false);
    } else {
      queues.get(id)?.evidence.push(call.evidence);
    }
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
    let target = resolveDatastoreHint(aliasToNode, datastores, call.targetHint);
    if (!target) {
      const kind = classifyDatastoreName(call.targetHint);
      const name = kind === "unknown" ? call.targetHint : kind;
      const base = datastoreId(name);
      const existing = [...datastores.values()].find((node) => node.id === base || node.name === name);
      if (existing) {
        target = existing.id;
      } else {
        const id = datastoreIds.allocate(base, name);
        const datastoreKind = kind === "unknown" && (name === "prisma" || name === "DATABASE_URL") ? "unknown" : kind;
        datastores.set(id, {
          id,
          kind: "datastore",
          name,
          datastoreKind,
          layer: layerForDatastoreKind(datastoreKind),
          evidence: [call.evidence],
        });
        registerAliases(aliasToNode, id, [name, call.targetHint]);
        target = id;
      }
    }
    addEdge(edges, from, target, "db-access", undefined, call.evidence);
    return;
  }

  if (LOCAL_HOSTS.has(call.targetHint.toLowerCase())) {
    return;
  }

  if (call.protocol === "grpc") {
    const target =
      repoIdToNode.get(call.targetHint) ??
      resolveAlias(aliasToNode, call.targetHint);
    if (!target || !services.has(target) || target === from) {
      return;
    }
    addEdge(edges, from, target, "grpc", call.contract, call.evidence);
    return;
  }

  let target = resolveAlias(aliasToNode, call.targetHint);
  if (!target) {
    const base = externalId(call.targetHint);
    const id = externalIds.allocate(base, call.targetHint);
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

  const kind = target.startsWith("datastore:")
    ? "db-access"
    : target.startsWith("queue:")
      ? "depends-on"
      : "http";
  addEdge(edges, from, target, kind, call.contract, call.evidence);
}

function resolveDatastoreHint(
  aliasToNode: Map<string, string>,
  datastores: Map<string, DatastoreNode>,
  hint: string,
): string | undefined {
  const direct = resolveAlias(aliasToNode, hint);
  if (direct?.startsWith("datastore:")) {
    return direct;
  }
  if (hint === "DATABASE_URL" || hint === "prisma") {
    const concrete = [...datastores.values()].filter((node) => node.datastoreKind !== "unknown" && node.datastoreKind !== "redis");
    if (concrete.length === 1) {
      return concrete[0]?.id;
    }
    const postgres = [...datastores.values()].find((node) => node.datastoreKind === "postgres");
    return postgres?.id;
  }
  if (hint === "REDIS_URL") {
    return [...datastores.values()].find((node) => node.datastoreKind === "redis")?.id;
  }
  if (hint === "QDRANT_URL" || hint === "QDRANT_HOST" || hint === "qdrant") {
    return [...datastores.values()].find((node) => node.datastoreKind === "qdrant")?.id;
  }
  if (hint === "bigquery" || hint.startsWith("BIGQUERY_")) {
    return [...datastores.values()].find((node) => node.datastoreKind === "bigquery")?.id;
  }
  return undefined;
}

function linkGenericDatastores(
  datastores: Map<string, DatastoreNode>,
  edges: Map<string, Edge>,
  warnings: AtlasGraph["warnings"],
): void {
  const generic = [...datastores.values()].filter(
    (node) => node.name === "DATABASE_URL" || node.name === "prisma" || node.datastoreKind === "unknown",
  );
  const concrete = [...datastores.values()].filter(
    (node) => node.datastoreKind !== "unknown" && node.name !== "DATABASE_URL" && node.name !== "prisma",
  );
  if (generic.length === 0 || concrete.length === 0) {
    return;
  }
  const target = concrete.find((node) => node.datastoreKind === "postgres") ?? concrete[0];
  if (!target) {
    return;
  }
  for (const node of generic) {
    if (node.id === target.id) {
      continue;
    }
    for (const edge of edges.values()) {
      if (edge.to === node.id) {
        edge.to = target.id;
        edge.id = edgeId(edge.from, edge.to, edge.kind, edge.contract);
      }
    }
    datastores.delete(node.id);
    warnings.push(warning("datastore-dedup", `Linked generic datastore ${node.name} to ${target.name}`));
  }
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

function registerAliases(
  map: Map<string, string>,
  nodeId: string,
  aliases: string[],
  slugger: (value: string) => string = slug,
  hostPrefixes = true,
): void {
  for (const alias of aliases) {
    const variants = hostPrefixes ? hostnameAliases(alias) : [alias.toLowerCase()];
    for (const variant of variants) {
      if (!map.has(variant)) {
        map.set(variant, nodeId);
      }
    }
    const slugged = slugger(alias);
    if (slugged && !map.has(slugged)) {
      map.set(slugged, nodeId);
    }
    if (!map.has(alias.toLowerCase())) {
      map.set(alias.toLowerCase(), nodeId);
    }
  }
}

function resolveQueueAlias(map: Map<string, string>, hint: string): string | undefined {
  const lower = hint.toLowerCase();
  return map.get(lower) ?? map.get(topicSlug(hint)) ?? map.get(hint);
}

function resolveAlias(map: Map<string, string>, hint: string): string | undefined {
  const aliases = hostnameAliases(hint);
  for (const alias of aliases) {
    const found = map.get(alias) ?? map.get(topicSlug(alias)) ?? map.get(slug(alias));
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
      service.folderName === query ||
      service.id === serviceId(query) ||
      slug(service.name) === slug(query),
  );
}

export function isAtlasGraph(value: unknown): value is AtlasGraph {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    rec.version === "1" &&
    Array.isArray(rec.services) &&
    Array.isArray(rec.edges) &&
    Array.isArray(rec.datastores) &&
    Array.isArray(rec.queues) &&
    Array.isArray(rec.externals)
  );
}
