import type { AtlasGraph, DataLayer, DatastoreNode, QueueNode, ServiceNode } from "../domain/types.js";

const LAYER_ORDER: DataLayer[] = ["ingestion", "processing", "storage", "serving"];

export function layerRank(layer: DataLayer | undefined): number {
  const index = LAYER_ORDER.indexOf(layer ?? "processing");
  return index >= 0 ? index : 1;
}

export function inferServiceLayer(service: ServiceNode): DataLayer {
  const haystack = `${service.name} ${service.folderName} ${service.repoPath}`.toLowerCase();
  if (/(^|[^a-z])(ingest|ingestion|scrape|scraper|miner|mining|crawl|crawler|collector|extract)([^a-z]|$)/.test(haystack)) {
    return "ingestion";
  }
  if (/(^|[^a-z])(rag|ml|predict|predictive|pipeline|dbt|transform|embed|embedding|train|feature)([^a-z]|$)/.test(haystack)) {
    return "processing";
  }
  if (/(^|[^a-z])(api|gateway|serve|serving|web|frontend|bff)([^a-z]|$)/.test(haystack)) {
    return "serving";
  }
  if (service.endpoints.length > 0) {
    return "serving";
  }
  return "processing";
}

export function assignGraphLayers(graph: AtlasGraph, overrides?: Record<string, DataLayer>): void {
  for (const service of graph.services) {
    service.layer = overrideLayer(overrides, service) ?? service.layer ?? inferServiceLayer(service);
  }
  for (const datastore of graph.datastores) {
    datastore.layer = overrideLayer(overrides, datastore) ?? datastore.layer ?? "storage";
  }
  for (const queue of graph.queues) {
    queue.layer = overrideLayer(overrides, queue) ?? queue.layer ?? "storage";
  }
}

function overrideLayer(
  overrides: Record<string, DataLayer> | undefined,
  node: ServiceNode | DatastoreNode | QueueNode,
): DataLayer | undefined {
  if (!overrides) {
    return undefined;
  }
  return overrides[node.id] ?? overrides[node.name] ?? ("folderName" in node ? overrides[node.folderName] : undefined);
}
