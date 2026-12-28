import type { Readable, Writable } from "node:stream";
import type { AtlasGraph } from "../domain/types.js";
import { callMcpTool, MCP_TOOLS } from "./tools.js";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

export interface McpServerIo {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

export async function runMcpServer(graph: AtlasGraph, io: McpServerIo): Promise<void> {
  const writeMessage = (message: unknown): void => {
    io.stdout.write(`${JSON.stringify(message)}\n`);
  };

  let buffer = Buffer.alloc(0);

  const consume = (): void => {
    while (true) {
      const headerEnd = indexOfHeaderEnd(buffer);
      if (headerEnd >= 0 && looksLikeContentLength(buffer)) {
        const header = buffer.subarray(0, headerEnd).toString("utf8");
        const length = parseContentLength(header);
        const bodyStart = headerEnd + headerSeparatorLength(buffer, headerEnd);
        if (length === undefined) {
          writeMessage(rpcError(null, -32700, "Invalid Content-Length header"));
          buffer = buffer.subarray(bodyStart);
          continue;
        }
        if (buffer.length < bodyStart + length) {
          return;
        }
        const payload = buffer.subarray(bodyStart, bodyStart + length).toString("utf8");
        buffer = buffer.subarray(bodyStart + length);
        dispatchRaw(payload, writeMessage, io.stderr, graph);
        continue;
      }

      const newline = buffer.indexOf(0x0a);
      if (newline < 0) {
        return;
      }
      const line = buffer.subarray(0, newline).toString("utf8").replace(/\r$/, "").trim();
      buffer = buffer.subarray(newline + 1);
      if (!line) {
        continue;
      }
      dispatchRaw(line, writeMessage, io.stderr, graph);
    }
  };

  await new Promise<void>((resolve, reject) => {
    io.stdin.on("data", (chunk: string | Buffer) => {
      const piece = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      buffer = Buffer.concat([buffer, piece]);
      try {
        consume();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        io.stderr.write(`MCP server recovered from handler error: ${message}\n`);
        writeMessage(rpcError(null, -32603, "Internal error"));
      }
    });
    io.stdin.on("end", () => {
      try {
        if (buffer.toString("utf8").trim()) {
          consume();
          const leftover = buffer.toString("utf8").trim();
          if (leftover) {
            dispatchRaw(leftover, writeMessage, io.stderr, graph);
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        io.stderr.write(`MCP server recovered from trailing input error: ${message}\n`);
      }
      resolve();
    });
    io.stdin.on("error", (error) => reject(error));
  });
}

function looksLikeContentLength(buffer: Buffer): boolean {
  const prefix = buffer.subarray(0, Math.min(buffer.length, 32)).toString("utf8");
  return /^content-length:/i.test(prefix);
}

function indexOfHeaderEnd(buffer: Buffer): number {
  const crlf = buffer.indexOf("\r\n\r\n");
  if (crlf >= 0) {
    return crlf;
  }
  return buffer.indexOf("\n\n");
}

function headerSeparatorLength(buffer: Buffer, headerEnd: number): number {
  return buffer.subarray(headerEnd, headerEnd + 4).toString("utf8") === "\r\n\r\n" ? 4 : 2;
}

function parseContentLength(header: string): number | undefined {
  for (const line of header.split(/\r?\n/)) {
    const match = line.match(/^content-length:\s*(\d+)\s*$/i);
    if (match?.[1]) {
      return Number(match[1]);
    }
  }
  return undefined;
}

function dispatchRaw(
  raw: string,
  writeMessage: (message: unknown) => void,
  stderr: Writable,
  graph: AtlasGraph,
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`Invalid JSON-RPC frame: ${message}\n`);
    writeMessage(rpcError(null, -32700, "Parse error"));
    return;
  }

  if (Array.isArray(parsed)) {
    writeMessage(rpcError(null, -32600, "JSON-RPC batches are not supported"));
    return;
  }
  if (typeof parsed !== "object" || parsed === null) {
    writeMessage(rpcError(null, -32600, "Invalid JSON-RPC request"));
    return;
  }

  const request = parsed as JsonRpcRequest;
  const isNotification = request.id === undefined;
  const id = isNotification ? null : request.id;

  try {
    const response = handleRequest(graph, request);
    if (!isNotification && response) {
      writeMessage(response);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`MCP request failed: ${message}\n`);
    if (!isNotification) {
      writeMessage(rpcError(id, -32603, "Internal error"));
    }
  }
}

function handleRequest(graph: AtlasGraph, request: JsonRpcRequest): unknown {
  if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    return rpcError(request.id ?? null, -32600, "Invalid JSON-RPC request");
  }

  switch (request.method) {
    case "initialize":
      return rpcResult(request.id ?? null, initializeResult(request.params));
    case "notifications/initialized":
    case "initialized":
    case "notifications/cancelled":
      return undefined;
    case "ping":
      return rpcResult(request.id ?? null, {});
    case "tools/list":
      return rpcResult(request.id ?? null, { tools: MCP_TOOLS });
    case "tools/call":
      return rpcResult(request.id ?? null, callTool(graph, request.params));
    case "shutdown":
      return rpcResult(request.id ?? null, {});
    default:
      if (request.method.startsWith("notifications/")) {
        return undefined;
      }
      return rpcError(request.id ?? null, -32601, `Method not found: ${request.method}`);
  }
}

function initializeResult(params: unknown): Record<string, unknown> {
  const requested =
    typeof params === "object" && params !== null && "protocolVersion" in params
      ? (params as { protocolVersion?: unknown }).protocolVersion
      : undefined;
  const protocolVersion =
    typeof requested === "string" &&
    (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
      ? requested
      : DEFAULT_PROTOCOL_VERSION;
  return {
    protocolVersion,
    capabilities: {
      tools: {},
    },
    serverInfo: {
      name: "repo-atlas",
      version: "0.1.0",
    },
    instructions:
      "Read-only RepoAtlas architecture graph. Use list_services, get_service_overview, get_blast_radius, trace_path, get_shared_contracts, and search_architecture. Treat evidence file paths as mandatory when proposing code changes.",
  };
}

function callTool(graph: AtlasGraph, params: unknown): Record<string, unknown> {
  if (typeof params !== "object" || params === null) {
    return toolErrorResult("invalid_arguments", "tools/call requires params.name");
  }
  const rec = params as { name?: unknown; arguments?: unknown };
  if (typeof rec.name !== "string" || rec.name.trim().length === 0) {
    return toolErrorResult("invalid_arguments", "tools/call requires a tool name");
  }
  const result = callMcpTool(graph, rec.name, rec.arguments);
  if (!result.ok) {
    return {
      content: [{ type: "text", text: JSON.stringify(result.error, null, 2) }],
      structuredContent: result.error,
      isError: true,
    };
  }
  return {
    content: [{ type: "text", text: JSON.stringify(result.data, null, 2) }],
    structuredContent: asStructured(result.data),
    isError: false,
  };
}

function toolErrorResult(code: string, message: string): Record<string, unknown> {
  const error = { code, message };
  return {
    content: [{ type: "text", text: JSON.stringify(error, null, 2) }],
    structuredContent: error,
    isError: true,
  };
}

function asStructured(data: unknown): Record<string, unknown> {
  if (typeof data === "object" && data !== null && !Array.isArray(data)) {
    return data as Record<string, unknown>;
  }
  return { result: data };
}

function rpcResult(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function rpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  };
}
