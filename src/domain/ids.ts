const RESERVED_FOLDERS = new Set(["", ".", ".."]);

export function slug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function topicSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
}

export function safeFolderName(value: string): { folder: string; sanitized: boolean; rejected: boolean } {
  const folder = slug(value);
  if (RESERVED_FOLDERS.has(folder) || folder.includes("/") || folder.includes("\\") || folder.includes("..")) {
    return { folder: "unnamed-service", sanitized: true, rejected: true };
  }
  const sanitized = folder !== value.trim();
  return { folder, sanitized, rejected: false };
}

export function serviceId(name: string): string {
  const folder = slug(name) || "unnamed-service";
  return `service:${folder}`;
}

export function datastoreId(name: string): string {
  const folder = slug(name) || "unnamed-datastore";
  return `datastore:${folder}`;
}

export function queueId(name: string): string {
  const folder = topicSlug(name) || "unnamed-queue";
  return `queue:${folder}`;
}

export function externalId(name: string): string {
  const folder = slug(name) || "unnamed-external";
  return `external:${folder}`;
}

export function endpointId(
  service: string,
  protocol: string,
  method: string | undefined,
  path: string | undefined,
): string {
  const methodPart = method ? method.toUpperCase() : "ANY";
  const pathPart = path ?? "unknown";
  return `endpoint:${slug(service) || "unnamed-service"}:${protocol}:${methodPart}:${pathPart}`;
}

const AGGREGATED_EDGE_KINDS = new Set(["data-read", "data-write", "db-access"]);

export function isAggregatedEdgeKind(kind: string): boolean {
  return AGGREGATED_EDGE_KINDS.has(kind);
}

export function edgeId(from: string, to: string, kind: string, contract?: string): string {
  if (isAggregatedEdgeKind(kind)) {
    return `edge:${from}->${to}:${kind}`;
  }
  const contractPart = contract ? `:${contract}` : "";
  return `edge:${from}->${to}:${kind}${contractPart}`;
}

export function mermaidId(nodeId: string): string {
  return nodeId.replace(/[^a-zA-Z0-9_]/g, "_");
}

export class UniqueIdAllocator {
  private readonly used = new Set<string>();
  readonly collisions: Array<{ requested: string; assigned: string; original: string }> = [];

  allocate(baseId: string, original: string): string {
    if (!this.used.has(baseId)) {
      this.used.add(baseId);
      return baseId;
    }
    let suffix = 2;
    let candidate = `${baseId}-${suffix}`;
    while (this.used.has(candidate)) {
      suffix += 1;
      candidate = `${baseId}-${suffix}`;
    }
    this.used.add(candidate);
    this.collisions.push({ requested: baseId, assigned: candidate, original });
    return candidate;
  }
}
