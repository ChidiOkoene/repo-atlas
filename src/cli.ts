#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { formatWarnings } from "./domain/warnings.js";
import { diffGraphs } from "./drift/diff.js";
import { formatDriftMarkdown, formatDriftText } from "./drift/format.js";
import { loadAtlasGraphFile } from "./drift/load.js";
import { analyzeBlastRadius, formatBlastRadius } from "./graph/blast-radius.js";
import { buildGraph, isAtlasGraph } from "./graph/build.js";
import { discoverRepos } from "./ingest/discover.js";
import { ingestWorkspace } from "./ingest/pipeline.js";
import { isInside } from "./util/fs.js";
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
      case "drift":
        return await runDrift(args.slice(1), io);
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
  const force = args.includes("--force");
  if (!workspace || !out) {
    io.stderr.write("Usage: repo-atlas ingest <workspace> --out <vault> [--force]\n");
    return 1;
  }

  const workspaceAbs = path.resolve(workspace);
  const outAbs = path.resolve(out);
  if (!force) {
    if (outAbs === workspaceAbs) {
      io.stderr.write("Refusing to write vault onto the workspace itself. Pass --force to override.\n");
      return 1;
    }
    const discovered = await discoverRepos(workspaceAbs);
    for (const repo of discovered.repos) {
      if (isInside(repo.absPath, outAbs)) {
        io.stderr.write(
          `Refusing to write vault inside discovered service repo ${repo.relPath}. Pass --force to override.\n`,
        );
        return 1;
      }
    }
  }

  const inventory = await ingestWorkspace(workspaceAbs);
  const graph = buildGraph(inventory);
  const drift = await writeVault(graph, outAbs);
  io.stdout.write(
    `Wrote vault for ${graph.firm} to ${outAbs} (${graph.services.length} services, ${graph.edges.length} edges)\n`,
  );
  if (drift.baseline && drift.previousGraphUnreadable) {
    io.stdout.write("Previous atlas-graph.json was unreadable; started a fresh drift baseline and wrote DRIFT.md\n");
  } else if (drift.baseline) {
    io.stdout.write("Drift baseline established; wrote DRIFT.md\n");
  } else if (drift.hasDrift) {
    io.stdout.write("Architecture drift detected; wrote DRIFT.md\n");
  } else {
    io.stdout.write("No architecture drift detected; wrote DRIFT.md\n");
  }
  if (graph.services.length === 0) {
    io.stderr.write("Warning: workspace yielded 0 services\n");
  }
  const warningText = formatWarnings(graph.warnings);
  if (warningText) {
    io.stderr.write(warningText);
  }
  return 0;
}

async function runBlastRadius(args: string[], io: CliIo): Promise<number> {
  const positional = positionalArgs(args);
  const graphPath = positional[0];
  const service = positional[1];
  if (!graphPath || !service) {
    io.stderr.write("Usage: repo-atlas blast-radius <graph> <service> [--json] [--files a,b]\n");
    return 1;
  }
  const raw = await readFile(path.resolve(graphPath), "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr.write(`Invalid graph JSON: ${message}\n`);
    return 1;
  }
  if (!isAtlasGraph(parsed)) {
    io.stderr.write("Invalid atlas graph: expected version 1 with services, edges, datastores, queues, and externals arrays\n");
    return 1;
  }
  const filesFlag = flagValue(args, "--files");
  const files = filesFlag ? filesFlag.split(",").map((item) => item.trim()).filter(Boolean) : [];
  const report = analyzeBlastRadius(parsed, service, files);
  if (files.length > 0 && !report.fileFilterMatched) {
    io.stderr.write("Warning: --files matched no evidence on this service; returning an empty filtered edge set\n");
  }
  if (args.includes("--json")) {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    io.stdout.write(formatBlastRadius(report));
  }
  return 0;
}

async function runDrift(args: string[], io: CliIo): Promise<number> {
  const positional = positionalArgs(args);
  const oldPath = positional[0];
  const newPath = positional[1];
  if (!oldPath || !newPath) {
    io.stderr.write("Usage: repo-atlas drift <old-graph.json> <new-graph.json> [--out <DRIFT.md>] [--json] [--fail-on-drift]\n");
    return 1;
  }

  let previous;
  let next;
  try {
    previous = await loadAtlasGraphFile(path.resolve(oldPath), "old");
    next = await loadAtlasGraphFile(path.resolve(newPath), "new");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr.write(`${message}\n`);
    return 1;
  }

  const report = diffGraphs(previous, next);
  const outFlagPresent = args.includes("--out") || args.some((arg) => arg.startsWith("--out="));
  const out = flagValue(args, "--out");
  if (outFlagPresent && (!out || out.startsWith("-"))) {
    io.stderr.write("Missing path for --out. Usage: repo-atlas drift <old-graph.json> <new-graph.json> [--out <DRIFT.md>] [--json] [--fail-on-drift]\n");
    return 1;
  }
  if (out) {
    const outAbs = path.resolve(out);
    const oldAbs = path.resolve(oldPath);
    const newAbs = path.resolve(newPath);
    if (outAbs === oldAbs || outAbs === newAbs) {
      io.stderr.write("Refusing to write --out onto an input graph path.\n");
      return 1;
    }
  }
  if (args.includes("--json")) {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (!out) {
    io.stdout.write(formatDriftText(report));
  }

  if (out) {
    await writeFile(path.resolve(out), formatDriftMarkdown(report), "utf8");
    if (!args.includes("--json")) {
      io.stdout.write(`Wrote drift report to ${path.resolve(out)}\n`);
    }
  }

  if (args.includes("--fail-on-drift") && report.hasDrift) {
    return 2;
  }
  return 0;
}

function flagValue(args: string[], flag: string): string | undefined {
  for (const arg of args) {
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1);
    }
  }
  const index = args.indexOf(flag);
  if (index < 0) {
    return undefined;
  }
  return args[index + 1];
}

function positionalArgs(args: string[]): string[] {
  const positional: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg.startsWith("--")) {
      if (!arg.includes("=") && args[i + 1] && !(args[i + 1] ?? "").startsWith("-")) {
        i += 1;
      }
      continue;
    }
    positional.push(arg);
  }
  return positional;
}

function helpText(): string {
  return `RepoAtlas — firm-level multi-repo architecture vault

Usage:
  repo-atlas ingest <workspace> --out <vault> [--force]
  repo-atlas blast-radius <graph> <service> [--json] [--files path1,path2]
  repo-atlas drift <old-graph.json> <new-graph.json> [--out <DRIFT.md>] [--json] [--fail-on-drift]
  repo-atlas --help
`;
}

const entry = process.argv[1] ?? "";
if (entry.endsWith("cli.js") || entry.endsWith("cli.ts")) {
  const code = await runCli(process.argv);
  process.exit(code);
}
