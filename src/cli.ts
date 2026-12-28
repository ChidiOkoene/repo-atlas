#!/usr/bin/env node
import { readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { formatWarnings } from "./domain/warnings.js";
import { diffGraphs } from "./drift/diff.js";
import { formatDriftMarkdown, formatDriftText } from "./drift/format.js";
import { loadAtlasGraphFile } from "./drift/load.js";
import { analyzeBlastRadius, formatBlastRadius } from "./graph/blast-radius.js";
import { buildGraph, isAtlasGraph } from "./graph/build.js";
import { discoverRepos } from "./ingest/discover.js";
import { ingestWorkspace } from "./ingest/pipeline.js";
import { runMcpServer } from "./mcp/server.js";
import { analyzePrImpact } from "./pr-impact/analyze.js";
import { formatPrImpactMarkdown } from "./pr-impact/format.js";
import { changedFilesFromGitRange, parseFilesFlag, readDiffFiles } from "./pr-impact/parse.js";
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
      case "mcp":
        return await runMcp(args.slice(1), io);
      case "pr-impact":
        return await runPrImpact(args.slice(1), io);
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
  if (drift.baseline) {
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
  const out = flagValue(args, "--out");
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

async function runMcp(args: string[], io: CliIo): Promise<number> {
  const graphFlag = flagValue(args, "--graph");
  const vaultFlag = flagValue(args, "--vault");
  if ((graphFlag && vaultFlag) || (!graphFlag && !vaultFlag)) {
    io.stderr.write("Usage: repo-atlas mcp --graph <atlas-graph.json> | --vault <vault-dir>\n");
    return 1;
  }

  const graphPath = graphFlag
    ? path.resolve(graphFlag)
    : path.resolve(vaultFlag ?? "", "atlas-graph.json");

  let graph;
  try {
    graph = await loadAtlasGraphFile(graphPath, "mcp");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr.write(`${message}\n`);
    return 1;
  }

  await runMcpServer(graph, {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
  });
  return 0;
}

async function runPrImpact(args: string[], io: CliIo): Promise<number> {
  const positional = positionalArgs(args);
  const graphPath = positional[0];
  if (!graphPath) {
    io.stderr.write(prImpactUsage());
    return 1;
  }

  const filesFlags = flagValues(args, "--files");
  const diffFlag = flagValue(args, "--diff");
  const gitRange = flagValue(args, "--git-range");
  if (filesFlags.length === 0 && !diffFlag && !gitRange) {
    io.stderr.write(prImpactUsage());
    return 1;
  }
  if (args.includes("--json") && args.includes("--markdown")) {
    io.stderr.write("Pass only one of --json or --markdown\n");
    return 1;
  }

  const graphAbs = path.resolve(graphPath);
  let graph;
  try {
    graph = await loadAtlasGraphFile(graphAbs, "pr-impact");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr.write(`${message}\n`);
    return 1;
  }

  const changed = new Set<string>();
  try {
    for (const file of parseFilesFlag(filesFlags)) {
      changed.add(file);
    }
    if (diffFlag) {
      for (const file of await readDiffFiles(diffFlag === "-" ? "-" : path.resolve(diffFlag))) {
        changed.add(file);
      }
    }
    if (gitRange) {
      const repoRoot = path.resolve(flagValue(args, "--repo-root") ?? process.cwd());
      for (const file of changedFilesFromGitRange(gitRange, repoRoot)) {
        changed.add(file);
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr.write(`${message}\n`);
    return 1;
  }

  if (changed.size === 0) {
    io.stderr.write("No changed files found for pr-impact\n");
    return 1;
  }

  const report = analyzePrImpact(graph, [...changed], graphAbs);
  if (report.unmatchedFiles.length > 0) {
    io.stderr.write(`Warning: unmatched files: ${report.unmatchedFiles.join(", ")}\n`);
  }

  const rendered = args.includes("--json")
    ? `${JSON.stringify(report, null, 2)}\n`
    : formatPrImpactMarkdown(report);

  const out = flagValue(args, "--out");
  if (out) {
    const outAbs = path.resolve(out);
    if (await sameFile(graphAbs, outAbs)) {
      io.stderr.write("Refusing to overwrite the input graph file with --out\n");
      return 1;
    }
    await writeFile(outAbs, rendered, "utf8");
  }
  io.stdout.write(rendered);
  return 0;
}

async function sameFile(left: string, right: string): Promise<boolean> {
  if (path.resolve(left) === path.resolve(right)) {
    return true;
  }
  try {
    const [leftReal, rightReal] = await Promise.all([realpath(left), realpath(right)]);
    return leftReal === rightReal;
  } catch {
    return false;
  }
}

function prImpactUsage(): string {
  return "Usage: repo-atlas pr-impact <atlas-graph.json> (--files <f1,f2,...> | --diff <patch-file> | --git-range <base..head> [--repo-root <dir>]) [--json] [--markdown] [--out <file>]\n";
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

function flagValues(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg.startsWith(`${flag}=`)) {
      values.push(arg.slice(flag.length + 1));
      continue;
    }
    if (arg === flag && args[i + 1] && !(args[i + 1] ?? "").startsWith("-")) {
      values.push(args[i + 1] ?? "");
      i += 1;
    }
  }
  return values;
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
  repo-atlas mcp --graph <atlas-graph.json>
  repo-atlas mcp --vault <vault-dir>
  repo-atlas pr-impact <atlas-graph.json> (--files <f1,f2,...> | --diff <patch-file> | --git-range <base..head> [--repo-root <dir>]) [--json] [--markdown] [--out <file>]
  repo-atlas --help
`;
}

const entry = process.argv[1] ?? "";
if (entry.endsWith("cli.js") || entry.endsWith("cli.ts")) {
  const code = await runCli(process.argv);
  process.exit(code);
}
