export function slug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function serviceId(name: string): string {
  return `service:${slug(name)}`;
}

export function datastoreId(name: string): string {
  return `datastore:${slug(name)}`;
}

export function queueId(name: string): string {
  return `queue:${slug(name)}`;
}

export function externalId(name: string): string {
  return `external:${slug(name)}`;
}

export function endpointId(
  service: string,
  protocol: string,
  method: string | undefined,
  path: string | undefined,
): string {
  const methodPart = method ? method.toUpperCase() : "ANY";
  const pathPart = path ?? "unknown";
  return `endpoint:${slug(service)}:${protocol}:${methodPart}:${pathPart}`;
}

export function edgeId(from: string, to: string, kind: string, contract?: string): string {
  const contractPart = contract ? `:${contract}` : "";
  return `edge:${from}->${to}:${kind}${contractPart}`;
}

export function mermaidId(nodeId: string): string {
  return nodeId.replace(/[^a-zA-Z0-9_]/g, "_");
}
