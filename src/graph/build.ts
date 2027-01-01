import path from "node:path";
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
  isAggregatedEdgeKind,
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
const MAX_EDGE_EVIDENCE = 10;
const MAX_EDGE_RESOURCES = 50;
const GRAPH_EDGE_WARN_THRESHOLD = 2000;

interface GraphBuildState {
  evidenceKeys: Map<string, Set<string>>;
  resourceSets: Map<string, Set<string>>;
  writersByResource: Map<string, Set<string>>;
  readersByResource: Map<string, Set<string>>;
  writerDatastores: Map<string, Set<string>>;
  readerDatastores: Map<string, Set<string>>;
  serviceWriteConfidence: Map<string, number>;
  serviceReadConfidence: Map<string, number>;
  dbtOriginDatastores: Set<string>;
  dbtFilesByService: Map<string, Set<string>>;
}

function createBuildState(): GraphBuildState {
  return {
    evidenceKeys: new Map(),
    resourceSets: new Map(),
    writersByResource: new Map(),
    readersByResource: new Map(),
    writerDatastores: new Map(),
    readerDatastores: new Map(),
    serviceWriteConfidence: new Map(),
    serviceReadConfidence: new Map(),
    dbtOriginDatastores: new Set(),
    dbtFilesByService: new Map(),
  };
}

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
  const state = createBuildState();

  for (const repo of inventory.repos) {
    const allocated = allocateService(serviceIds, repo.id, warnings);
    const node = serviceFromRepo(repo, allocated.id, allocated.folder, inventory);
    services.set(allocated.id, node);
    repoIdToNode.set(repo.id, allocated.id);
    registerAliases(aliasToNode, allocated.id, [
      repo.id,
      repo.name,
      slug(repo.name),
      allocated.folder,
      path.basename(repo.relPath === "." ? repo.id : repo.relPath),
    ]);
  }

  for (const [host, serviceName] of Object.entries(inventory.aliases ?? {})) {
    const target =
      repoIdToNode.get(serviceName) ??
      [...services.values()].find(
        (service) =>
          service.id === serviceName ||
          service.name === serviceName ||
          service.folderName === serviceName ||
          service.id === `service:${serviceName}`,
      )?.id;
    if (target) {
      registerAliases(aliasToNode, target, [host], slug, false);
    } else {
      warnings.push(warning("alias-unresolved", `Could not resolve service alias ${host} -> ${serviceName}`));
    }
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
    addEdge(edges, from, to, edgeKindForTarget(to), undefined, dep.evidence, undefined, state);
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
      state,
      inventory.portsByService,
    );
  }

  linkGenericDatastores(datastores, edges, warnings, state);
  inferDataFlowEdges(services, datastores, edges, warnings, state);
  inferObjectStoreFlowEdges(services, datastores, edges, state);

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
  applyOverrides(graph, inventory.overrides, state);
  assignGraphLayers(graph, inventory.overrides?.layers);
  graph.edges = [...graph.edges].sort((a, b) => a.id.localeCompare(b.id));
  warnIfGraphTooLarge(graph);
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
  if (repo.mobile) {
    node.layer = "serving";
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
  state: GraphBuildState,
  portsByService: Record<string, number[]>,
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
      undefined,
      state,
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
    if (isDbtOriginCall(call)) {
      state.dbtOriginDatastores.add(target);
      recordDbtFile(state, from, call.evidence.file);
    }
    if (call.access === "read" || call.access === "write") {
      const kind = call.access === "write" ? "data-write" : "data-read";
      addEdge(
        edges,
        from,
        target,
        kind,
        undefined,
        call.evidence,
        {
          ...(call.resource ? { resource: call.resource } : {}),
          ...(call.confidence !== undefined ? { confidence: call.confidence } : {}),
        },
        state,
      );
      if (call.resource) {
        indexServiceResource(state, call.access, call.resource, from, target, call.confidence);
      }
      return;
    }
    addEdge(edges, from, target, "db-access", undefined, call.evidence, {
      ...(call.resource ? { resource: call.resource } : {}),
      ...(call.confidence !== undefined ? { confidence: call.confidence } : {}),
    }, state);
    return;
  }

  if (LOCAL_HOSTS.has(call.targetHint.toLowerCase())) {
    const mapped = serviceForPublishedPort(services, portsByService, call.port);
    if (!mapped || mapped === from) {
      return;
    }
    addEdge(edges, from, mapped, call.protocol === "grpc" ? "grpc" : "http", call.contract, call.evidence, {
      ...(call.confidence !== undefined ? { confidence: call.confidence } : {}),
    }, state);
    return;
  }

  if (call.protocol === "grpc") {
    const target =
      repoIdToNode.get(call.targetHint) ??
      resolveAlias(aliasToNode, call.targetHint);
    if (!target || !services.has(target) || target === from) {
      return;
    }
    addEdge(edges, from, target, "grpc", call.contract, call.evidence, undefined, state);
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
  }, state);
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
  if (hint === "DATABASE_URL") {
    const concrete = [...datastores.values()].filter((node) => node.datastoreKind !== "unknown" && node.datastoreKind !== "redis");
    if (concrete.length === 1) {
      return concrete[0]?.id;
    }
    const postgres = [...datastores.values()].find((node) => node.datastoreKind === "postgres");
    return postgres?.id;
  }
  if (hint === "prisma" || hint === "dbt") {
    return undefined;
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
  if (hint === "mysql" || hint.startsWith("MYSQL_")) {
    return [...datastores.values()].find((node) => node.datastoreKind === "mysql")?.id;
  }
  if (hint === "postgres" || hint.startsWith("POSTGRES")) {
    return [...datastores.values()].find((node) => node.datastoreKind === "postgres")?.id;
  }
  if (hint === "sqlite") {
    return [...datastores.values()].find((node) => node.datastoreKind === "sqlite")?.id;
  }
  if (hint === "gcs" || hint.startsWith("GCS_") || hint === "GOOGLE_CLOUD_STORAGE") {
    return [...datastores.values()].find((node) => node.datastoreKind === "gcs")?.id;
  }
  if (hint === "s3" || hint.startsWith("S3_") || hint.startsWith("AWS_S3_")) {
    return [...datastores.values()].find((node) => node.datastoreKind === "s3")?.id;
  }
  if (hint === "object-store" || hint.startsWith("RAW_STORE_") || hint === "MANIFEST_ROOT") {
    return (
      [...datastores.values()].find((node) => node.datastoreKind === "object-store")?.id ??
      [...datastores.values()].find((node) => node.datastoreKind === "gcs" || node.datastoreKind === "s3")?.id
    );
  }
  return undefined;
}

function linkGenericDatastores(
  datastores: Map<string, DatastoreNode>,
  edges: Map<string, Edge>,
  warnings: AtlasGraph["warnings"],
  state: GraphBuildState,
): void {
  const generic = [...datastores.values()].filter(
    (node) =>
      (node.name === "DATABASE_URL" ||
        (node.datastoreKind === "unknown" && node.name !== "prisma" && node.name !== "dbt")) &&
      !isDbtOriginDatastore(node, state),
  );
  const concrete = [...datastores.values()].filter(
    (node) => node.datastoreKind !== "unknown" && node.name !== "DATABASE_URL" && node.name !== "prisma" && node.name !== "dbt",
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
    const snapshot = [...edges.values()];
    for (const edge of snapshot) {
      if (edge.to !== node.id) {
        continue;
      }
      retargetEdge(edges, edge, edge.from, target.id, edge.kind, edge.contract, state);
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
  extra?: { resource?: string; confidence?: number; inferred?: boolean; reason?: string },
  state?: GraphBuildState,
): void {
  const id = edgeId(from, to, kind, contract);
  const existing = edges.get(id);
  const aggregated = isAggregatedEdgeKind(kind);
  if (existing) {
    mergeEvidence(existing, evidence, state, aggregated);
    if (extra?.resource) {
      mergeResource(existing, extra.resource, state, aggregated);
    }
    if (extra?.confidence !== undefined) {
      existing.confidence = Math.max(existing.confidence ?? 0, extra.confidence);
    }
    if (extra?.reason && !existing.reason) {
      existing.reason = extra.reason;
    }
    if (extra?.inferred) {
      existing.inferred = true;
    }
    return;
  }
  const edge: Edge = { id, from, to, kind, evidence: [evidence] };
  if (contract && !aggregated) {
    edge.contract = contract;
  }
  if (extra?.confidence !== undefined) {
    edge.confidence = extra.confidence;
  }
  if (extra?.inferred) {
    edge.inferred = true;
  }
  if (extra?.reason) {
    edge.reason = extra.reason;
  }
  if (aggregated) {
    edge.evidenceCount = 1;
    rememberEvidenceKey(state, id, evidence);
    if (extra?.resource) {
      mergeResource(edge, extra.resource, state, true);
    }
  } else if (extra?.resource) {
    edge.resource = extra.resource;
  }
  edges.set(id, edge);
}

function inferDataFlowEdges(
  services: Map<string, ServiceNode>,
  datastores: Map<string, DatastoreNode>,
  edges: Map<string, Edge>,
  warnings: AtlasGraph["warnings"],
  state: GraphBuildState,
): void {
  const shared = new Map<string, { writer: string; reader: string; resources: Set<string> }>();
  for (const [resource, writers] of state.writersByResource) {
    if (isGenericResourceName(resource)) {
      continue;
    }
    const readers = state.readersByResource.get(resource);
    if (!readers) {
      continue;
    }
    for (const writer of writers) {
      if (!services.has(writer)) {
        continue;
      }
      for (const reader of readers) {
        if (writer === reader || !services.has(reader)) {
          continue;
        }
        if (!resourceDatastoresCompatible(datastores, state, resource, writer, reader)) {
          continue;
        }
        const key = `${writer}\0${reader}`;
        const current = shared.get(key) ?? { writer, reader, resources: new Set<string>() };
        current.resources.add(resource);
        shared.set(key, current);
      }
    }
  }

  const duplicatePairs = findDuplicateDbtPairs(services, state, warnings);

  for (const pair of [...shared.values()].sort((a, b) => `${a.writer}->${a.reader}`.localeCompare(`${b.writer}->${b.reader}`))) {
    if (duplicatePairs.has(`${pair.writer}\0${pair.reader}`) || duplicatePairs.has(`${pair.reader}\0${pair.writer}`)) {
      continue;
    }
    const writeEdge = findServiceDatastoreEdge(edges, pair.writer, "data-write");
    const readEdge = findServiceDatastoreEdge(edges, pair.reader, "data-read");
    const evidence = writeEdge?.evidence[0] ?? readEdge?.evidence[0];
    if (!evidence) {
      continue;
    }
    const writeConfidence = state.serviceWriteConfidence.get(pair.writer) ?? writeEdge?.confidence ?? 0.6;
    const readConfidence = state.serviceReadConfidence.get(pair.reader) ?? readEdge?.confidence ?? 0.6;
    const resources = [...pair.resources].sort((a, b) => a.localeCompare(b));
    const firstResource = resources[0];
    const reason =
      resources.length === 1
        ? `writer and reader share resource ${firstResource}`
        : `writer and reader share ${resources.length} resources`;
    addEdge(edges, pair.writer, pair.reader, "data-read", undefined, evidence, {
      ...(firstResource ? { resource: firstResource } : {}),
      confidence: Math.min(writeConfidence, readConfidence),
      inferred: true,
      reason,
    }, state);
    const created = edges.get(edgeId(pair.writer, pair.reader, "data-read"));
    if (created) {
      for (const resource of resources.slice(1)) {
        mergeResource(created, resource, state, true);
      }
      if (readEdge) {
        for (const item of readEdge.evidence) {
          mergeEvidence(created, item, state, true);
        }
      }
      created.reason = reason;
    }
  }
}

function resourceDatastoresCompatible(
  datastores: Map<string, DatastoreNode>,
  state: GraphBuildState,
  resource: string,
  writer: string,
  reader: string,
): boolean {
  const writeStores = state.writerDatastores.get(`${resource}\0${writer}`) ?? new Set<string>();
  const readStores = state.readerDatastores.get(`${resource}\0${reader}`) ?? new Set<string>();
  if (writeStores.size === 0 || readStores.size === 0) {
    return true;
  }
  for (const writeTo of writeStores) {
    for (const readTo of readStores) {
      if (datastoresCompatible(datastores, writeTo, readTo)) {
        return true;
      }
    }
  }
  return false;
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

function inferObjectStoreFlowEdges(
  services: Map<string, ServiceNode>,
  datastores: Map<string, DatastoreNode>,
  edges: Map<string, Edge>,
  state: GraphBuildState,
): void {
  const objectStoreIds = new Set(
    [...datastores.values()]
      .filter((node) => node.datastoreKind === "gcs" || node.datastoreKind === "s3" || node.datastoreKind === "object-store")
      .map((node) => node.id),
  );
  if (objectStoreIds.size === 0) {
    return;
  }

  const writes = new Map<string, Edge[]>();
  const reads = new Map<string, Edge[]>();
  const mentions = new Map<string, Edge[]>();

  for (const edge of edges.values()) {
    if (!services.has(edge.from) || !objectStoreIds.has(edge.to)) {
      continue;
    }
    const resources = resourcesForEdge(edge, state);
    for (const resource of resources) {
      if (edge.kind === "data-write") {
        pushEdge(writes, resource, edge);
      } else if (edge.kind === "data-read" && !edge.inferred) {
        pushEdge(reads, resource, edge);
      }
      if (resource.startsWith("config:")) {
        pushEdge(mentions, resource, edge);
      }
    }
  }

  for (const [resource, writeEdges] of writes) {
    const readEdges = reads.get(resource) ?? [];
    for (const write of writeEdges) {
      for (const read of readEdges) {
        if (write.from === read.from) {
          continue;
        }
        emitObjectStoreFlow(edges, write, read, resource, objectStoreReason(resource), state);
      }
    }
  }

  for (const [resource, mentionEdges] of mentions) {
    if ((writes.get(resource) ?? []).length > 0 && (reads.get(resource) ?? []).length > 0) {
      continue;
    }
    const uniqueServices = [...new Set(mentionEdges.map((edge) => edge.from))].sort();
    if (uniqueServices.length < 2) {
      continue;
    }
    const from = uniqueServices[0];
    const evidence = mentionEdges.find((edge) => edge.from === from)?.evidence[0];
    if (!from || !evidence) {
      continue;
    }
    for (const to of uniqueServices.slice(1)) {
      addEdge(edges, from, to, "data-read", undefined, evidence, {
        resource,
        confidence: 0.45,
        inferred: true,
        reason: `services share raw-store config ${resource.slice("config:".length)}; producer direction is unknown`,
      }, state);
    }
  }
}

function emitObjectStoreFlow(
  edges: Map<string, Edge>,
  write: Edge,
  read: Edge,
  resource: string,
  reason: string,
  state: GraphBuildState,
): void {
  const confidence = Math.min(write.confidence ?? 0.6, read.confidence ?? 0.6);
  const evidence = write.evidence[0] ?? read.evidence[0];
  if (!evidence) {
    return;
  }
  addEdge(edges, write.from, read.from, "data-read", undefined, evidence, {
    resource,
    confidence,
    inferred: true,
    reason,
  }, state);
  const inferred = edges.get(edgeId(write.from, read.from, "data-read"));
  if (!inferred) {
    return;
  }
  inferred.reason = reason;
  for (const item of read.evidence) {
    mergeEvidence(inferred, item, state, true);
  }
}

function objectStoreReason(resource: string): string {
  if (resource.startsWith("config:")) {
    return `producer and consumer share raw-store config ${resource.slice("config:".length)}`;
  }
  return `producer and consumer share object-store bucket or prefix ${resource}`;
}

function resourceFromContract(contract: string | undefined): string | undefined {
  if (!contract) {
    return undefined;
  }
  const match = contract.match(/^(?:read|write):(.+)$/);
  return match?.[1];
}

function pushEdge(map: Map<string, Edge[]>, key: string, edge: Edge): void {
  const list = map.get(key) ?? [];
  list.push(edge);
  map.set(key, list);
}

function applyOverrides(graph: AtlasGraph, overrides: WorkspaceOverrides | undefined, state: GraphBuildState): void {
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
    const edgeMap = new Map(graph.edges.map((edge) => [edge.id, edge]));
    for (const edge of [...edgeMap.values()]) {
      if (!from || !to || edge.from !== from || edge.to !== to) {
        continue;
      }
      if (relabel.kind && edge.kind !== relabel.kind) {
        continue;
      }
      const nextKind = relabel.newKind ?? "manual-override";
      const nextFrom = relabel.newFrom ? (resolve(relabel.newFrom) ?? edge.from) : edge.from;
      const nextTo = relabel.newTo ? (resolve(relabel.newTo) ?? edge.to) : edge.to;
      if (relabel.resource) {
        edge.resource = relabel.resource;
        mergeResource(edge, relabel.resource, state, isAggregatedEdgeKind(nextKind));
      }
      retargetEdge(edgeMap, edge, nextFrom, nextTo, nextKind, isAggregatedEdgeKind(nextKind) ? undefined : edge.contract, state);
    }
    graph.edges = [...edgeMap.values()];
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
    }, state);
    graph.edges = [...edgeMap.values()];
  }
}

function mergeEvidence(edge: Edge, evidence: Evidence, state: GraphBuildState | undefined, aggregated: boolean): void {
  if (!aggregated) {
    if (!edge.evidence.some((item) => item.file === evidence.file && item.line === evidence.line)) {
      edge.evidence.push(evidence);
    }
    return;
  }
  edge.evidenceCount = (edge.evidenceCount ?? edge.evidence.length) + 1;
  const key = `${evidence.file}:${evidence.line}`;
  const keys = evidenceKeySet(state, edge.id);
  if (keys.has(key)) {
    return;
  }
  keys.add(key);
  if (edge.evidence.length < MAX_EDGE_EVIDENCE) {
    edge.evidence.push(evidence);
  }
}

function rememberEvidenceKey(state: GraphBuildState | undefined, edgeIdValue: string, evidence: Evidence): void {
  evidenceKeySet(state, edgeIdValue).add(`${evidence.file}:${evidence.line}`);
}

function evidenceKeySet(state: GraphBuildState | undefined, edgeIdValue: string): Set<string> {
  if (!state) {
    return new Set();
  }
  const existing = state.evidenceKeys.get(edgeIdValue);
  if (existing) {
    return existing;
  }
  const created = new Set<string>();
  state.evidenceKeys.set(edgeIdValue, created);
  return created;
}

function mergeResource(edge: Edge, resource: string, state: GraphBuildState | undefined, aggregated: boolean): void {
  if (!aggregated) {
    edge.resource = resource;
    return;
  }
  const resources = resourceSet(state, edge);
  resources.add(resource);
  const sorted = [...resources].sort((a, b) => a.localeCompare(b));
  edge.resourceCount = sorted.length;
  edge.resources = sorted.slice(0, MAX_EDGE_RESOURCES);
  const only = sorted[0];
  if (sorted.length === 1 && only) {
    edge.resource = only;
  } else {
    delete edge.resource;
  }
}

function resourceSet(state: GraphBuildState | undefined, edge: Edge): Set<string> {
  if (state) {
    const existing = state.resourceSets.get(edge.id);
    if (existing) {
      return existing;
    }
    const created = new Set<string>(edge.resources ?? (edge.resource ? [edge.resource] : []));
    state.resourceSets.set(edge.id, created);
    return created;
  }
  return new Set<string>(edge.resources ?? (edge.resource ? [edge.resource] : []));
}

function resourcesForEdge(edge: Edge, state: GraphBuildState): string[] {
  const stored = state.resourceSets.get(edge.id);
  if (stored && stored.size > 0) {
    return [...stored];
  }
  if (edge.resources && edge.resources.length > 0) {
    return edge.resources;
  }
  if (edge.resource) {
    return [edge.resource];
  }
  const fromContract = resourceFromContract(edge.contract);
  return fromContract ? [fromContract] : [];
}

function retargetEdge(
  edges: Map<string, Edge>,
  edge: Edge,
  nextFrom: string,
  nextTo: string,
  nextKind: Edge["kind"],
  nextContract: string | undefined,
  state: GraphBuildState,
): void {
  const oldId = edge.id;
  const nextId = edgeId(nextFrom, nextTo, nextKind, nextContract);
  edge.from = nextFrom;
  edge.to = nextTo;
  edge.kind = nextKind;
  if (nextContract && !isAggregatedEdgeKind(nextKind)) {
    edge.contract = nextContract;
  } else if (isAggregatedEdgeKind(nextKind)) {
    delete edge.contract;
  }
  if (nextId === oldId) {
    edge.id = nextId;
    edges.set(nextId, edge);
    return;
  }
  edges.delete(oldId);
  rekeyState(state, oldId, nextId);
  const existing = edges.get(nextId);
  if (existing && existing !== edge) {
    mergeEdges(existing, edge, state);
    return;
  }
  edge.id = nextId;
  edges.set(nextId, edge);
}

function rekeyState(state: GraphBuildState, oldId: string, nextId: string): void {
  const evidence = state.evidenceKeys.get(oldId);
  if (evidence) {
    state.evidenceKeys.delete(oldId);
    const target = state.evidenceKeys.get(nextId) ?? new Set<string>();
    for (const key of evidence) {
      target.add(key);
    }
    state.evidenceKeys.set(nextId, target);
  }
  const resources = state.resourceSets.get(oldId);
  if (resources) {
    state.resourceSets.delete(oldId);
    const target = state.resourceSets.get(nextId) ?? new Set<string>();
    for (const resource of resources) {
      target.add(resource);
    }
    state.resourceSets.set(nextId, target);
  }
}

function mergeEdges(target: Edge, source: Edge, state: GraphBuildState): void {
  const aggregated = isAggregatedEdgeKind(target.kind);
  for (const item of source.evidence) {
    if (aggregated) {
      const key = `${item.file}:${item.line}`;
      const keys = evidenceKeySet(state, target.id);
      if (!keys.has(key) && target.evidence.length < MAX_EDGE_EVIDENCE) {
        keys.add(key);
        target.evidence.push(item);
      } else {
        keys.add(key);
      }
    } else if (!target.evidence.some((existing) => existing.file === item.file && existing.line === item.line)) {
      target.evidence.push(item);
    }
  }
  if (aggregated) {
    target.evidenceCount = (target.evidenceCount ?? 0) + (source.evidenceCount ?? source.evidence.length);
    for (const resource of resourcesForEdge(source, state)) {
      mergeResource(target, resource, state, true);
    }
  }
  if (source.confidence !== undefined) {
    target.confidence = Math.max(target.confidence ?? 0, source.confidence);
  }
  if (source.inferred) {
    target.inferred = true;
  }
  if (source.reason && !target.reason) {
    target.reason = source.reason;
  }
}

function indexServiceResource(
  state: GraphBuildState,
  access: "read" | "write",
  resource: string,
  serviceIdValue: string,
  datastoreIdValue: string,
  confidence: number | undefined,
): void {
  const normalized = normalizeQualifiedResource(resource);
  const map = access === "write" ? state.writersByResource : state.readersByResource;
  const set = map.get(normalized) ?? new Set<string>();
  set.add(serviceIdValue);
  map.set(normalized, set);
  const storeMap = access === "write" ? state.writerDatastores : state.readerDatastores;
  const storeKey = `${normalized}\0${serviceIdValue}`;
  const stores = storeMap.get(storeKey) ?? new Set<string>();
  stores.add(datastoreIdValue);
  storeMap.set(storeKey, stores);
  if (confidence !== undefined) {
    const confMap = access === "write" ? state.serviceWriteConfidence : state.serviceReadConfidence;
    confMap.set(serviceIdValue, Math.max(confMap.get(serviceIdValue) ?? 0, confidence));
  }
}

function isDbtOriginCall(call: RawCall): boolean {
  return call.targetHint === "dbt" || call.evidence.extractor.startsWith("dbt-");
}

function isDbtOriginDatastore(node: DatastoreNode, state: GraphBuildState): boolean {
  return state.dbtOriginDatastores.has(node.id) || node.name === "dbt";
}

function recordDbtFile(state: GraphBuildState, serviceIdValue: string, file: string): void {
  const files = state.dbtFilesByService.get(serviceIdValue) ?? new Set<string>();
  files.add(relativeDbtFile(file));
  state.dbtFilesByService.set(serviceIdValue, files);
}

function relativeDbtFile(file: string): string {
  const parts = file.split("/");
  const markers = ["models", "macros", "snapshots", "seeds", "analyses", "catalog", "dbt"];
  const index = parts.findIndex((part) => markers.includes(part));
  if (index >= 0) {
    return parts.slice(index).join("/");
  }
  return parts[parts.length - 1] ?? file;
}

function findDuplicateDbtPairs(
  services: Map<string, ServiceNode>,
  state: GraphBuildState,
  warnings: AtlasGraph["warnings"],
): Set<string> {
  const skipped = new Set<string>();
  const serviceIds = [...services.keys()].sort((a, b) => a.localeCompare(b));
  for (let i = 0; i < serviceIds.length; i += 1) {
    const left = serviceIds[i];
    if (!left) {
      continue;
    }
    const leftFiles = state.dbtFilesByService.get(left);
    if (!leftFiles || leftFiles.size === 0) {
      continue;
    }
    const leftResources = serviceResourceSet(state, left);
    if (leftResources.size === 0) {
      continue;
    }
    for (let j = i + 1; j < serviceIds.length; j += 1) {
      const right = serviceIds[j];
      if (!right) {
        continue;
      }
      const rightFiles = state.dbtFilesByService.get(right);
      if (!rightFiles || !sameStringSet(leftFiles, rightFiles)) {
        continue;
      }
      const rightResources = serviceResourceSet(state, right);
      if (!resourceSetsOverlap(leftResources, rightResources)) {
        continue;
      }
      skipped.add(`${left}\0${right}`);
      skipped.add(`${right}\0${left}`);
      warnings.push(
        warning(
          "duplicate-dbt-project",
          `Services ${services.get(left)?.name ?? left} and ${services.get(right)?.name ?? right} share an identical dbt project or catalog`,
        ),
      );
    }
  }
  return skipped;
}

function serviceResourceSet(state: GraphBuildState, serviceIdValue: string): Set<string> {
  const resources = new Set<string>();
  for (const [resource, writers] of state.writersByResource) {
    if (writers.has(serviceIdValue)) {
      resources.add(resource);
    }
  }
  for (const [resource, readers] of state.readersByResource) {
    if (readers.has(serviceIdValue)) {
      resources.add(resource);
    }
  }
  return resources;
}

function sameStringSet(left: Set<string>, right: Set<string>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const value of left) {
    if (!right.has(value)) {
      return false;
    }
  }
  return true;
}

function resourceSetsOverlap(left: Set<string>, right: Set<string>): boolean {
  if (left.size === 0 || right.size === 0) {
    return false;
  }
  if (sameStringSet(left, right)) {
    return true;
  }
  let shared = 0;
  const smaller = left.size <= right.size ? left : right;
  const larger = left.size <= right.size ? right : left;
  for (const value of smaller) {
    if (larger.has(value)) {
      shared += 1;
    }
  }
  return shared / smaller.size >= 0.9 && shared / larger.size >= 0.9
    ? true
    : shared / left.size >= 0.9 || shared / right.size >= 0.9;
}

function findServiceDatastoreEdge(edges: Map<string, Edge>, serviceIdValue: string, kind: Edge["kind"]): Edge | undefined {
  return [...edges.values()].find((edge) => edge.from === serviceIdValue && edge.kind === kind && !edge.inferred);
}

function warnIfGraphTooLarge(graph: AtlasGraph): void {
  if (graph.edges.length <= GRAPH_EDGE_WARN_THRESHOLD) {
    return;
  }
  const top = [...graph.edges]
    .sort((a, b) => (b.evidenceCount ?? b.evidence.length) - (a.evidenceCount ?? a.evidence.length) || a.id.localeCompare(b.id))
    .slice(0, 5)
    .map((edge) => `${edge.from}->${edge.to}:${edge.kind} (${edge.evidenceCount ?? edge.evidence.length})`)
    .join(", ");
  graph.warnings.push(
    warning("graph-too-large", `Serialized graph has ${graph.edges.length} edges; top pairs by evidenceCount: ${top}`),
  );
}

function serviceForPublishedPort(
  services: Map<string, ServiceNode>,
  portsByService: Record<string, number[]>,
  port: number | undefined,
): string | undefined {
  if (port === undefined) {
    return undefined;
  }
  const matches = [...services.values()].filter((service) => {
    const ports = [
      ...service.ports,
      ...(portsByService[service.name] ?? []),
      ...(portsByService[service.folderName] ?? []),
      ...(portsByService[service.repoPath] ?? []),
      ...(portsByService[path.basename(service.repoPath || service.folderName)] ?? []),
    ];
    return ports.includes(port);
  });
  return matches.length === 1 ? matches[0]?.id : undefined;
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
