#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AtlasGraph } from "./domain/types.js";
import { analyzeBlastRadius, formatBlastRadius } from "./graph/blast-radius.js";
import { buildGraph } from "./graph/build.js";
import { ingestWorkspace } from "./ingest/pipeline.js";
import { writeVault } from "./vault/render.js";

export interface CliIo {
  stdout: { write(chunk: string): void };
  stderr: { write(chunk: string): void };
}

const defaultIo: CliIo = {
  stdout: process.stdout,
  stderr: process.stderr,
};

export async function runCli(argv: string[], io: CliIo = defaultIo): Promise<number> {
  const args = argv.slice(2);
  const command = args[0];

  try {
    if (!command || command === "--help" || command === "-h") {
      io.stdout.write(helpText());
      return 0;
    }

    switch (command) {
      case "ingest":
        return await runIngest(args.slice(1), io);
      case "blast-radius":
        return await runBlastRadius(args.slice(1), io);
      default:
        io.stderr.write(`Unknown command: ${command}\n\n${helpText()}`);
        return 1;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr.write(`${message}\n`);
    return 1;
  }
}

async function runIngest(args: string[], io: CliIo): Promise<number> {
  const workspace = args.find((arg) => !arg.startsWith("-"));
  const out = flagValue(args, "--out");
  if (!workspace || !out) {
    io.stderr.write("Usage: repo-atlas ingest <workspace> --out <vault>\n");
    return 1;
  }
  const inventory = await ingestWorkspace(workspace);
  const graph = buildGraph(inventory);
  await writeVault(graph, path.resolve(out));
  io.stdout.write(
    `Wrote vault for ${graph.firm} to ${path.resolve(out)} (${graph.services.length} services, ${graph.edges.length} edges)\n`,
  );
  return 0;
}

async function runBlastRadius(args: string[], io: CliIo): Promise<number> {
  const positional = args.filter((arg) => !arg.startsWith("-"));
  const graphPath = positional[0];
  const service = positional[1];
  if (!graphPath || !service) {
    io.stderr.write("Usage: repo-atlas blast-radius <graph> <service> [--json] [--files a,b]\n");
    return 1;
  }
  const raw = await readFile(path.resolve(graphPath), "utf8");
  const graph = JSON.parse(raw) as AtlasGraph;
  const filesFlag = flagValue(args, "--files");
  const files = filesFlag ? filesFlag.split(",").map((item) => item.trim()).filter(Boolean) : [];
  const report = analyzeBlastRadius(graph, service, files);
  if (args.includes("--json")) {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    io.stdout.write(formatBlastRadius(report));
  }
  return 0;
}

function flagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) {
    return undefined;
  }
  return args[index + 1];
}

function helpText(): string {
  return `RepoAtlas — firm-level multi-repo architecture vault

Usage:
  repo-atlas ingest <workspace> --out <vault>
  repo-atlas blast-radius <graph> <service> [--json] [--files path1,path2]
  repo-atlas --help
`;
}

const entry = process.argv[1] ?? "";
if (entry.endsWith("cli.js") || entry.endsWith("cli.ts")) {
  const code = await runCli(process.argv);
  process.exit(code);
}
