import type { AtlasGraph } from "../domain/types.js";
import {
  getBlastRadiusQuery,
  getServiceOverview,
  getSharedContracts,
  listServices,
  searchArchitecture,
  tracePath,
} from "../graph/query.js";

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: boolean;
  };
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: true;
    openWorldHint: false;
  };
}

export interface McpToolSuccess {
  ok: true;
  data: unknown;
}

export interface McpToolFailure {
  ok: false;
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

export type McpToolResult = McpToolSuccess | McpToolFailure;

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "list_services",
    description:
      "List services in the architecture graph with IDs, paths, datastores, queues, and edge counts. Optional language or kind filter.",
    inputSchema: {
      type: "object",
      properties: {
        language: { type: "string", description: "Filter by service language, e.g. python or typescript" },
        kind: { type: "string", description: "Filter by node kind (service) or language alias" },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "get_service_overview",
    description:
      "Return metadata, endpoints, datastores, queues/topics, upstream/downstream neighbors, and evidence files for one service.",
    inputSchema: {
      type: "object",
      properties: {
        service: { type: "string", description: "Service name or ID, e.g. orders or service:orders" },
      },
      required: ["service"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "get_blast_radius",
    description:
      "Return upstream, downstream, transitive impacted services, shared datastores/queues, and contracts for a service. Optional files filter.",
    inputSchema: {
      type: "object",
      properties: {
        service: { type: "string", description: "Service name or ID" },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Optional changed-file filter",
        },
      },
      required: ["service"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "trace_path",
    description:
      "Find the shortest dependency path(s) between two services, including intermediate services, queues, or datastores, with file-level evidence.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Source service name or ID" },
        to: { type: "string", description: "Target service name or ID" },
      },
      required: ["from", "to"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "get_shared_contracts",
    description:
      "List cross-service contracts: HTTP, gRPC, and GraphQL endpoints, queue topics, and shared datastores. Optional service or protocol/kind filter.",
    inputSchema: {
      type: "object",
      properties: {
        service: { type: "string", description: "Optional service name or ID" },
        protocol: { type: "string", description: "Optional protocol filter: http, grpc, graphql, queue, or db" },
        kind: { type: "string", description: "Alias for protocol" },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "search_architecture",
    description:
      "Case-insensitive substring search across services, endpoints, queues, datastores, external APIs, and evidence file paths.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keyword or substring to search for" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
];

export function callMcpTool(graph: AtlasGraph, name: string, rawArgs: unknown): McpToolResult {
  try {
    const args = asObject(rawArgs);
    switch (name) {
      case "list_services": {
        const language = optionalString(args, "language");
        const kind = optionalString(args, "kind");
        const filters: { language?: string; kind?: string } = {};
        if (language) {
          filters.language = language;
        }
        if (kind) {
          filters.kind = kind;
        }
        return ok(listServices(graph, filters));
      }
      case "get_service_overview":
        return ok(getServiceOverview(graph, requiredString(args, "service")));
      case "get_blast_radius":
        return ok(getBlastRadiusQuery(graph, requiredString(args, "service"), optionalStringArray(args, "files")));
      case "trace_path":
        return ok(tracePath(graph, requiredString(args, "from"), requiredString(args, "to")));
      case "get_shared_contracts": {
        const service = optionalString(args, "service");
        const protocol = optionalString(args, "protocol");
        const kind = optionalString(args, "kind");
        const filters: { service?: string; protocol?: string; kind?: string } = {};
        if (service) {
          filters.service = service;
        }
        if (protocol) {
          filters.protocol = protocol;
        }
        if (kind) {
          filters.kind = kind;
        }
        return ok(getSharedContracts(graph, filters));
      }
      case "search_architecture":
        return ok(searchArchitecture(graph, requiredString(args, "query")));
      default:
        return fail("unknown_tool", `Unknown tool: ${name}`, { tool: name });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("Unknown service:")) {
      return fail("unknown_service", message, { service: message.slice("Unknown service: ".length) });
    }
    if (message.includes("require") || message.includes("must be")) {
      return fail("invalid_arguments", message);
    }
    return fail("tool_error", message);
  }
}

function ok(data: unknown): McpToolSuccess {
  return { ok: true, data };
}

function fail(code: string, message: string, details?: Record<string, unknown>): McpToolFailure {
  const error: McpToolFailure["error"] = { code, message };
  if (details) {
    error.details = details;
  }
  return { ok: false, error };
}

function asObject(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) {
    return {};
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Tool arguments must be an object");
  }
  return value as Record<string, unknown>;
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Tool arguments require a non-empty string '${key}'`);
  }
  return value.trim();
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error(`Tool argument '${key}' must be a string`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function optionalStringArray(args: Record<string, unknown>, key: string): string[] {
  const value = args[key];
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`Tool argument '${key}' must be an array of strings`);
  }
  return value.map((item) => item.trim()).filter(Boolean);
}
