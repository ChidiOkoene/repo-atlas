#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { formatWarnings } from "./domain/warnings.js";
import { diffGraphs } from "./drift/diff.js";
import { formatDriftMarkdown, formatDriftText } from "./drift/format.js";
import { loadAtlasGraphFile } from "./drift/load.js";
import { writeAtlasHtml } from "./export/html.js";
import { loadExportSource } from "./export/load.js";
import { findOverwriteConflict } from "./export/paths.js";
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
      case "export-html":
        return await runExportHtml(args.slice(1), io);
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

async function runExportHtml(args: string[], io: CliIo): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout.write(exportHtmlHelp());
    return 0;
  }

  const parsed = parseExportHtmlArgs(args);
  if (!parsed.ok) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }

  const source = await loadExportSource({
    ...(parsed.vaultDir ? { vaultDir: parsed.vaultDir } : {}),
    ...(parsed.graphPath ? { graphPath: parsed.graphPath } : {}),
  });
  const outPath = path.resolve(parsed.outPath ?? defaultExportOut(parsed.vaultDir, source.graphPath));
  const conflict = await findOverwriteConflict(outPath, source.protectedPaths);
  if (conflict && !(await isPreviousHtmlExport(outPath))) {
    io.stderr.write(`Refusing to overwrite input file ${conflict} with --out ${outPath}\n`);
    return 1;
  }

  await writeAtlasHtml(source, outPath);
  io.stdout.write(`Wrote Atlas Explorer to ${outPath}\n`);
  return 0;
}

async function isPreviousHtmlExport(outPath: string): Promise<boolean> {
  try {
    const existing = await readFile(outPath, "utf8");
    return existing.includes('id="atlas-payload"') && existing.includes("Atlas Explorer");
  } catch {
    return false;
  }
}

function parseExportHtmlArgs(args: string[]):
  | { ok: true; vaultDir?: string; graphPath?: string; outPath?: string }
  | { ok: false; error: string } {
  let vaultDir: string | undefined;
  let graphPath: string | undefined;
  let outPath: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--out" || arg === "--graph") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        return { ok: false, error: `Missing value for ${arg}\n\n${exportHtmlHelp()}` };
      }
      if (arg === "--out") {
        outPath = value;
      } else {
        graphPath = value;
      }
      i += 1;
      continue;
    }
    if (arg.startsWith("--out=")) {
      const value = arg.slice("--out=".length);
      if (!value) {
        return { ok: false, error: `Missing value for --out\n\n${exportHtmlHelp()}` };
      }
      outPath = value;
      continue;
    }
    if (arg.startsWith("--graph=")) {
      const value = arg.slice("--graph=".length);
      if (!value) {
        return { ok: false, error: `Missing value for --graph\n\n${exportHtmlHelp()}` };
      }
      graphPath = value;
      continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false, error: `Unknown flag: ${arg}\n\n${exportHtmlHelp()}` };
    }
    if (vaultDir) {
      return { ok: false, error: `Unexpected argument: ${arg}\n\n${exportHtmlHelp()}` };
    }
    vaultDir = arg;
  }

  if (!vaultDir && !graphPath) {
    return { ok: false, error: `export-html requires a vault directory or --graph <atlas-graph.json>\n\n${exportHtmlHelp()}` };
  }

  return {
    ok: true,
    ...(vaultDir ? { vaultDir } : {}),
    ...(graphPath ? { graphPath } : {}),
    ...(outPath ? { outPath } : {}),
  };
}

function defaultExportOut(vaultDir: string | undefined, graphPath: string): string {
  if (vaultDir) {
    return path.join(path.resolve(vaultDir), "atlas.html");
  }
  return path.join(path.dirname(graphPath), "atlas.html");
}

function exportHtmlHelp(): string {
  return `Usage:
  repo-atlas export-html <vault-dir> [--out <file.html>] [--graph <atlas-graph.json>]
  repo-atlas export-html --graph <atlas-graph.json> [--out <file.html>]

Write a single self-contained HTML Atlas Explorer. Defaults --out to
<vault-dir>/atlas.html, or to atlas.html next to --graph when no vault is given.
`;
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
  repo-atlas export-html <vault-dir> [--out <file.html>] [--graph <atlas-graph.json>]
  repo-atlas --help
`;
}

const entry = process.argv[1] ?? "";
if (entry.endsWith("cli.js") || entry.endsWith("cli.ts")) {
  const code = await runCli(process.argv);
  process.exit(code);
}
