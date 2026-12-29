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
  WorkspaceOverrides,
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
import { isGenericResourceName, normalizeQualifiedResource } from "../ingest/resources.js";
import { layerForDatastoreKind } from "../registry/datastores.js";
import { classifyDatastoreName, classifyQueueName, hostnameAliases } from "../util/classify.js";
import { assignGraphLayers } from "./layers.js";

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
            layer: "storage",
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
  inferDataFlowEdges(services, datastores, edges);

  const graph: AtlasGraph = {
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
  applyOverrides(graph, inventory.overrides);
  assignGraphLayers(graph, inventory.overrides?.layers);
  graph.edges = [...graph.edges].sort((a, b) => a.id.localeCompare(b.id));
  return graph;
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
        layer: "storage",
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
    if (call.access === "read" || call.access === "write") {
      addEdge(
        edges,
        from,
        target,
        call.access === "write" ? "data-write" : "data-read",
        call.resource ?? call.contract,
        call.evidence,
        {
          ...(call.resource ? { resource: call.resource } : {}),
          ...(call.confidence !== undefined ? { confidence: call.confidence } : {}),
        },
      );
      return;
    }
    addEdge(edges, from, target, "db-access", call.resource, call.evidence, {
      ...(call.resource ? { resource: call.resource } : {}),
      ...(call.confidence !== undefined ? { confidence: call.confidence } : {}),
    });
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

  const workflow = call.evidence.extractor === "workflow-trigger";
  const kind = workflow
    ? "workflow-trigger"
    : target.startsWith("datastore:")
      ? "db-access"
      : target.startsWith("queue:")
        ? "depends-on"
        : "http";
  addEdge(edges, from, target, kind, call.contract, call.evidence, {
    ...(call.confidence !== undefined ? { confidence: call.confidence } : {}),
  });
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
  extra?: { resource?: string; confidence?: number; inferred?: boolean },
): void {
  const id = edgeId(from, to, kind, contract);
  const existing = edges.get(id);
  if (existing) {
    if (!existing.evidence.some((item) => item.file === evidence.file && item.line === evidence.line)) {
      existing.evidence.push(evidence);
    }
    if (extra?.confidence !== undefined) {
      existing.confidence = Math.max(existing.confidence ?? 0, extra.confidence);
    }
    return;
  }
  const edge: Edge = { id, from, to, kind, evidence: [evidence] };
  if (contract) {
    edge.contract = contract;
  }
  if (extra?.resource) {
    edge.resource = extra.resource;
  }
  if (extra?.confidence !== undefined) {
    edge.confidence = extra.confidence;
  }
  if (extra?.inferred) {
    edge.inferred = true;
  }
  edges.set(id, edge);
}

function inferDataFlowEdges(
  services: Map<string, ServiceNode>,
  datastores: Map<string, DatastoreNode>,
  edges: Map<string, Edge>,
): void {
  const writes = new Map<string, Edge[]>();
  const reads = new Map<string, Edge[]>();
  for (const edge of edges.values()) {
    const rawResource = edge.resource ?? resourceFromAccessContract(edge.contract);
    if (!rawResource || !services.has(edge.from) || edge.inferred) {
      continue;
    }
    const resource = normalizeQualifiedResource(rawResource);
    if (isGenericResourceName(resource)) {
      continue;
    }
    if (edge.kind === "data-write") {
      const list = writes.get(resource) ?? [];
      list.push(edge);
      writes.set(resource, list);
    } else if (edge.kind === "data-read") {
      const list = reads.get(resource) ?? [];
      list.push(edge);
      reads.set(resource, list);
    }
  }

  for (const [resource, writeEdges] of writes) {
    const readEdges = reads.get(resource) ?? [];
    for (const write of writeEdges) {
      for (const read of readEdges) {
        if (write.from === read.from) {
          continue;
        }
        if (!datastoresCompatible(datastores, write.to, read.to)) {
          continue;
        }
        const confidence = Math.min(write.confidence ?? 0.6, read.confidence ?? 0.6);
        const evidence = write.evidence[0] ?? read.evidence[0];
        if (!evidence) {
          continue;
        }
        addEdge(edges, write.from, read.from, "data-read", `flow:${resource}`, evidence, {
          resource,
          confidence,
          inferred: true,
        });
        const inferred = edges.get(edgeId(write.from, read.from, "data-read", `flow:${resource}`));
        if (inferred) {
          for (const item of read.evidence) {
            if (!inferred.evidence.some((existing) => existing.file === item.file && existing.line === item.line)) {
              inferred.evidence.push(item);
            }
          }
        }
      }
    }
  }
}

function datastoresCompatible(
  datastores: Map<string, DatastoreNode>,
  writeTo: string,
  readTo: string,
): boolean {
  if (writeTo === readTo) {
    return true;
  }
  const writeStore = datastores.get(writeTo);
  const readStore = datastores.get(readTo);
  if (!writeStore || !readStore) {
    return false;
  }
  return writeStore.datastoreKind !== "unknown" && writeStore.datastoreKind === readStore.datastoreKind;
}

function resourceFromAccessContract(contract: string | undefined): string | undefined {
  if (!contract) {
    return undefined;
  }
  const match = contract.match(/^(?:read|write):(.+)$/);
  return match?.[1];
}

function applyOverrides(graph: AtlasGraph, overrides: WorkspaceOverrides | undefined): void {
  if (!overrides?.edges) {
    return;
  }
  const resolve = (name: string): string | undefined => {
    const service = graph.services.find(
      (node) => node.id === name || node.name === name || node.folderName === name || node.id === `service:${name}`,
    );
    if (service) {
      return service.id;
    }
    const datastore = graph.datastores.find((node) => node.id === name || node.name === name);
    if (datastore) {
      return datastore.id;
    }
    const queue = graph.queues.find((node) => node.id === name || node.name === name);
    if (queue) {
      return queue.id;
    }
    return undefined;
  };

  for (const remove of overrides.edges.remove ?? []) {
    const from = resolve(remove.from);
    const to = resolve(remove.to);
    graph.edges = graph.edges.filter((edge) => {
      if (!from || !to || edge.from !== from || edge.to !== to) {
        return true;
      }
      if (remove.kind && edge.kind !== remove.kind) {
        return true;
      }
      if (remove.contract && edge.contract !== remove.contract) {
        return true;
      }
      return false;
    });
  }

  for (const relabel of overrides.edges.relabel ?? []) {
    const from = resolve(relabel.from);
    const to = resolve(relabel.to);
    for (const edge of graph.edges) {
      if (!from || !to || edge.from !== from || edge.to !== to) {
        continue;
      }
      if (relabel.kind && edge.kind !== relabel.kind) {
        continue;
      }
      edge.kind = relabel.newKind ?? "manual-override";
      if (relabel.newFrom) {
        edge.from = resolve(relabel.newFrom) ?? edge.from;
      }
      if (relabel.newTo) {
        edge.to = resolve(relabel.newTo) ?? edge.to;
      }
      if (relabel.resource) {
        edge.resource = relabel.resource;
      }
      edge.id = edgeId(edge.from, edge.to, edge.kind, edge.contract);
    }
  }

  for (const add of overrides.edges.add ?? []) {
    const from = resolve(add.from);
    const to = resolve(add.to);
    if (!from || !to) {
      graph.warnings.push(warning("override-unresolved", `Could not add override edge ${add.from} -> ${add.to}`));
      continue;
    }
    const evidence: Evidence = {
      file: "repo-atlas.yaml",
      line: 1,
      snippet: `override ${add.from} -> ${add.to}`,
      extractor: "manual-override",
    };
    const edgeMap = new Map(graph.edges.map((edge) => [edge.id, edge]));
    addEdge(edgeMap, from, to, add.kind || "manual-override", add.contract, evidence, {
      ...(add.resource ? { resource: add.resource } : {}),
      confidence: add.confidence ?? 1,
    });
    graph.edges = [...edgeMap.values()];
  }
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
