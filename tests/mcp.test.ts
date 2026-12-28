import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { runMcpServer } from "../src/mcp/server.js";
import { buildGraph } from "../src/graph/build.js";
import { getSharedContracts } from "../src/graph/query.js";
import { ingestWorkspace } from "../src/ingest/pipeline.js";
import { ingestFixture, repoRoot } from "./helpers.js";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

const children: ChildProcessWithoutNullStreams[] = [];

afterEach(() => {
  for (const child of children) {
    if (!child.killed) {
      child.kill("SIGTERM");
    }
  }
  children.length = 0;
});

describe("MCP stdio server", () => {
  it("rejects a missing graph on stderr and writes nothing to stdout", async () => {
    const io = captureIo();
    const code = await runCli(["node", "repo-atlas", "mcp", "--graph", path.join(os.tmpdir(), "missing-atlas-graph.json")], io.io);
    expect(code).toBe(1);
    expect(io.stdout).toBe("");
    expect(io.stderr).toMatch(/Could not read mcp graph|no such file|ENOENT/i);
  });

  it("rejects an invalid graph on stderr", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-mcp-"));
    const graphPath = path.join(dir, "atlas-graph.json");
    await writeFile(graphPath, "{not-json", "utf8");
    const io = captureIo();
    const code = await runCli(["node", "repo-atlas", "mcp", `--graph=${graphPath}`], io.io);
    expect(code).toBe(1);
    expect(io.stdout).toBe("");
    expect(io.stderr).toContain("Invalid mcp graph JSON");
  });

  it("drives initialize, tools/list, and all six tools over JSON-RPC streams", async () => {
    const { graph } = await ingestFixture();
    const client = await startInProcessServer(graph);

    const initialized = await client.request(1, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "vitest", version: "0.0.0" },
    });
    expect(initialized.result?.protocolVersion).toBe("2025-03-26");
    expect(initialized.result?.serverInfo).toMatchObject({ name: "repo-atlas" });
    client.notify("notifications/initialized");

    const listed = await client.request(2, "tools/list", {});
    const tools = (listed.result?.tools ?? []) as Array<{ name: string }>;
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "get_blast_radius",
      "get_service_overview",
      "get_shared_contracts",
      "list_services",
      "search_architecture",
      "trace_path",
    ]);

    const services = await client.callTool(3, "list_services", { language: "python" });
    expect(services.isError).toBe(false);
    expect(JSON.stringify(services.data)).toContain("orders");

    const overview = await client.callTool(4, "get_service_overview", { service: "orders" });
    expect(overview.isError).toBe(false);
    expect(overview.data).toMatchObject({ name: "orders" });
    expect(JSON.stringify(overview.data)).toContain("/v1/orders");
    expect(JSON.stringify(overview.data)).toContain("postgres");

    const blast = await client.callTool(5, "get_blast_radius", { service: "service:orders" });
    expect(blast.isError).toBe(false);
    expect(JSON.stringify(blast.data)).toContain("gateway");
    expect(JSON.stringify(blast.data)).toContain("notifications");

    const traced = await client.callTool(6, "trace_path", { from: "gateway", to: "notifications" });
    expect(traced.isError).toBe(false);
    expect(traced.data).toMatchObject({ found: true });
    expect(JSON.stringify(traced.data)).toContain("orders");
    expect(JSON.stringify(traced.data)).toContain("order.created");

    const contracts = await client.callTool(7, "get_shared_contracts", { protocol: "queue" });
    expect(contracts.isError).toBe(false);
    expect(JSON.stringify(contracts.data)).toContain("order.created");

    const search = await client.callTool(8, "search_architecture", { query: "stripe" });
    expect(search.isError).toBe(false);
    expect(JSON.stringify(search.data)).toContain("api.stripe.example");

    const unknownService = await client.callTool(9, "get_service_overview", { service: "does-not-exist" });
    expect(unknownService.isError).toBe(true);
    expect(JSON.stringify(unknownService.data)).toContain("unknown_service");

    const unknownTool = await client.callTool(10, "not_a_tool", {});
    expect(unknownTool.isError).toBe(true);
    expect(JSON.stringify(unknownTool.data)).toContain("unknown_tool");

    const invalidArgs = await client.callTool(11, "trace_path", { from: "orders" });
    expect(invalidArgs.isError).toBe(true);
    expect(JSON.stringify(invalidArgs.data)).toContain("invalid_arguments");

    const arrayArgs = await client.request(12, "tools/call", { name: "list_services", arguments: ["python"] });
    expect(arrayArgs.error).toBeUndefined();
    expect(arrayArgs.result?.isError).toBe(true);
    expect(JSON.stringify(arrayArgs.result)).toContain("invalid_arguments");

    const stringArgs = await client.request(13, "tools/call", { name: "list_services", arguments: "python" });
    expect(stringArgs.error).toBeUndefined();
    expect(stringArgs.result?.isError).toBe(true);
    expect(JSON.stringify(stringArgs.result)).toContain("invalid_arguments");

    const grpcContracts = await client.callTool(14, "get_shared_contracts", { protocol: "grpc" });
    expect(grpcContracts.isError).toBe(false);
    const grpcData = grpcContracts.data as { http?: Array<{ path?: string }>; queues?: unknown[] };
    expect(grpcData.http ?? []).toEqual([]);
    expect(JSON.stringify(grpcData.http ?? [])).not.toContain("/v1/charges");

    const httpContracts = await client.callTool(15, "get_shared_contracts", { protocol: "http" });
    expect(httpContracts.isError).toBe(false);
    expect(JSON.stringify(httpContracts.data)).toContain("/v1/charges");

    await client.close();
  });

  it("returns Cedar Relay gRPC and GraphQL contracts for protocol filters", async () => {
    const graph = buildGraph(await ingestWorkspace(path.join(repoRoot, "examples", "cedar-relay")));
    const client = await startInProcessServer(graph);

    const grpcContracts = await client.callTool(1, "get_shared_contracts", { protocol: "grpc" });
    expect(grpcContracts.isError).toBe(false);
    const grpcData = grpcContracts.data as {
      http?: Array<{ protocol?: string; path?: string; consumers?: string[]; evidenceFiles?: string[] }>;
    };
    expect(grpcData.http?.some((item) => item.protocol === "grpc" && item.path === "CatalogService/GetItem")).toBe(true);
    expect(grpcData.http?.every((item) => item.protocol === "grpc")).toBe(true);
    expect(grpcData.http?.some((item) => item.consumers?.includes("storefront"))).toBe(true);
    expect(grpcData.http?.some((item) => item.evidenceFiles?.some((file) => file.endsWith(".proto")))).toBe(true);
    expect(JSON.stringify(grpcData.http ?? [])).not.toContain("QUERY");

    const graphqlContracts = await client.callTool(2, "get_shared_contracts", { protocol: "graphql" });
    expect(graphqlContracts.isError).toBe(false);
    const graphqlData = graphqlContracts.data as { http?: Array<{ protocol?: string; path?: string }> };
    expect(graphqlData.http?.some((item) => item.protocol === "graphql" && item.path === "item")).toBe(true);
    expect(graphqlData.http?.every((item) => item.protocol === "graphql")).toBe(true);

    const queried = getSharedContracts(graph, { protocol: "grpc", service: "catalog" });
    expect(queried.http.every((item) => item.protocol === "grpc")).toBe(true);
    expect(queried.queues).toEqual([]);

    await client.close();
  });

  it("spawns the real CLI MCP server and answers JSON-RPC over stdio", async () => {
    const { vaultDir } = await ingestFixture();
    const cliPath = await ensureBuiltCli();
    const child = spawn(process.execPath, [cliPath, "mcp", "--vault", vaultDir], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(child);

    const responses: JsonRpcResponse[] = [];
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      const lines = stdout.split("\n");
      stdout = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) {
          responses.push(JSON.parse(line) as JsonRpcResponse);
        }
      }
    });

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    const waitFor = async (id: number): Promise<JsonRpcResponse> => {
      const started = Date.now();
      while (Date.now() - started < 5000) {
        const found = responses.find((item) => item.id === id);
        if (found) {
          return found;
        }
        await delay(20);
      }
      throw new Error(`Timed out waiting for MCP response ${id}. stderr=${stderr} stdout=${stdout}`);
    };

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "spawn-test", version: "0" } },
      })}\n`,
    );
    const initialized = await waitFor(1);
    expect(initialized.result?.protocolVersion).toBe("2024-11-05");

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
    const listed = await waitFor(2);
    expect(((listed.result?.tools ?? []) as unknown[]).length).toBe(6);

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "list_services", arguments: {} },
      })}\n`,
    );
    const listedServices = await waitFor(3);
    expect(listedServices.result?.isError).toBe(false);
    expect(JSON.stringify(listedServices.result)).toContain("gateway");

    child.stdin.end();
    const exitCode = await new Promise<number | null>((resolve) => {
      child.on("exit", (code) => resolve(code));
    });
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
  });
});

async function startInProcessServer(graph: Awaited<ReturnType<typeof ingestFixture>>["graph"]): Promise<{
  request(id: number, method: string, params?: unknown): Promise<JsonRpcResponse>;
  notify(method: string, params?: unknown): void;
  callTool(id: number, name: string, args: unknown): Promise<{ isError: boolean; data: unknown }>;
  close(): Promise<void>;
}> {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const pending = new Map<number, (value: JsonRpcResponse) => void>();
  let buffer = "";
  stdout.setEncoding("utf8");
  stdout.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) {
        continue;
      }
      const message = JSON.parse(line) as JsonRpcResponse;
      if (typeof message.id === "number") {
        pending.get(message.id)?.(message);
        pending.delete(message.id);
      }
    }
  });

  const done = runMcpServer(graph, { stdin, stdout, stderr });

  const request = (id: number, method: string, params?: unknown): Promise<JsonRpcResponse> => {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${method}`)), 5000);
      pending.set(id, (value) => {
        clearTimeout(timer);
        resolve(value);
      });
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  };

  return {
    request,
    notify(method, params) {
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    },
    async callTool(id, name, args) {
      const response = await request(id, "tools/call", { name, arguments: args });
      const result = response.result ?? {};
      const structured = result.structuredContent ?? result;
      return { isError: result.isError === true, data: structured };
    },
    async close() {
      stdin.end();
      await done;
    },
  };
}

async function ensureBuiltCli(): Promise<string> {
  const cliPath = path.join(repoRoot, "dist", "cli.js");
  if (!existsSync(cliPath)) {
    execFileSync("npm", ["run", "build"], { cwd: repoRoot, stdio: "pipe" });
  }
  return cliPath;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function captureIo(): {
  stdout: string;
  stderr: string;
  io: { stdout: { write(chunk: string): void }; stderr: { write(chunk: string): void } };
} {
  const state = { stdout: "", stderr: "" };
  return {
    get stdout() {
      return state.stdout;
    },
    get stderr() {
      return state.stderr;
    },
    io: {
      stdout: {
        write(chunk: string) {
          state.stdout += chunk;
        },
      },
      stderr: {
        write(chunk: string) {
          state.stderr += chunk;
        },
      },
    },
  };
}
