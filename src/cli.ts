#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatWarnings } from "./domain/warnings.js";
import { diffGraphs } from "./drift/diff.js";
import { formatDriftMarkdown, formatDriftText } from "./drift/format.js";
import { loadAtlasGraphFile } from "./drift/load.js";
import { writeAtlasHtml } from "./export/html.js";
import { loadExportSource } from "./export/load.js";
import { findOverwriteConflict } from "./export/paths.js";
import { analyzeBlastRadius, formatBlastRadius } from "./graph/blast-radius.js";
import { buildGraph, isAtlasGraph } from "./graph/build.js";
import { parseCommentMode, parseFailOnRisk } from "./github-action/inputs.js";
import { runGithubAction } from "./github-action/run.js";
import { discoverRepos } from "./ingest/discover.js";
import { ingestWorkspace } from "./ingest/pipeline.js";
import { runMcpServer } from "./mcp/server.js";
import { analyzePrImpact } from "./pr-impact/analyze.js";
import { formatPrImpactMarkdown } from "./pr-impact/format.js";
import { changedFilesFromGitRange, parseFilesFlag, readDiffFiles } from "./pr-impact/parse.js";
import { runInit } from "./firstrun/init.js";
import { runFirstRun } from "./firstrun/run.js";
import { runSync } from "./sync/cli.js";
import { isInside, pathExists, sameFile } from "./util/fs.js";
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
    if (command === "--help" || command === "-h") {
      io.stdout.write(helpText());
      return 0;
    }

    if (!command || command.startsWith("-") || (await looksLikeWorkspacePath(command))) {
      return await runDefault(args, io);
    }

    switch (command) {
      case "init":
        return await runInitCommand(args.slice(1), io);
      case "sync":
        return await runSync(args.slice(1), io, runCli);
      case "ingest":
        return await runIngest(args.slice(1), io);
      case "blast-radius":
        return await runBlastRadius(args.slice(1), io);
      case "drift":
        return await runDrift(args.slice(1), io);
      case "export-html":
        return await runExportHtml(args.slice(1), io);
      case "mcp":
        return await runMcp(args.slice(1), io);
      case "pr-impact":
        return await runPrImpact(args.slice(1), io);
      case "pr-comment":
        return await runPrComment(args.slice(1), io);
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
  const includeTooling = args.includes("--include-tooling");
  if (!workspace || !out) {
    io.stderr.write("Usage: repo-atlas ingest <workspace> --out <vault> [--force] [--include-tooling]\n");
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

  const inventory = await ingestWorkspace(workspaceAbs, includeTooling ? { includeTooling: true } : {});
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

async function runMcp(args: string[], io: CliIo): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout.write(helpText());
    return 0;
  }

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
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout.write(helpText());
    return 0;
  }

  const unknown = unknownPrImpactFlag(args);
  if (unknown) {
    io.stderr.write(`Unknown flag: ${unknown}\n${prImpactUsage()}`);
    return 1;
  }

  const filesFlags = requiredFlagValues(args, "--files");
  if (filesFlags.error) {
    io.stderr.write(`${filesFlags.error}\n${prImpactUsage()}`);
    return 1;
  }
  const diffFlag = requiredFlagValue(args, "--diff");
  if (diffFlag.error) {
    io.stderr.write(`${diffFlag.error}\n${prImpactUsage()}`);
    return 1;
  }
  const gitRange = requiredFlagValue(args, "--git-range");
  if (gitRange.error) {
    io.stderr.write(`${gitRange.error}\n${prImpactUsage()}`);
    return 1;
  }
  const repoRootFlag = requiredFlagValue(args, "--repo-root");
  if (repoRootFlag.error) {
    io.stderr.write(`${repoRootFlag.error}\n${prImpactUsage()}`);
    return 1;
  }
  const outFlag = requiredFlagValue(args, "--out");
  if (outFlag.error) {
    io.stderr.write(`${outFlag.error}\n${prImpactUsage()}`);
    return 1;
  }

  const positional = positionalArgs(args);
  const graphPath = positional[0];
  if (!graphPath) {
    io.stderr.write(prImpactUsage());
    return 1;
  }

  if (filesFlags.values.length === 0 && !diffFlag.value && !gitRange.value) {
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
    for (const file of parseFilesFlag(filesFlags.values)) {
      changed.add(file);
    }
    if (diffFlag.value) {
      for (const file of await readDiffFiles(diffFlag.value === "-" ? "-" : path.resolve(diffFlag.value))) {
        changed.add(file);
      }
    }
    if (gitRange.value) {
      const repoRoot = path.resolve(repoRootFlag.value ?? process.cwd());
      for (const file of changedFilesFromGitRange(gitRange.value, repoRoot)) {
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

  if (outFlag.value) {
    const outAbs = path.resolve(outFlag.value);
    if (sameFile(graphAbs, outAbs)) {
      io.stderr.write("Refusing to overwrite the input graph file with --out\n");
      return 1;
    }
    if (diffFlag.value && diffFlag.value !== "-" && sameFile(path.resolve(diffFlag.value), outAbs)) {
      io.stderr.write("Refusing to overwrite the --diff file with --out\n");
      return 1;
    }
    await writeFile(outAbs, rendered, "utf8");
  }
  io.stdout.write(rendered);
  return 0;
}

async function runPrComment(args: string[], io: CliIo): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout.write(helpText());
    return 0;
  }

  const parsed = parsePrCommentArgs(args);
  if (!parsed.ok) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }

  try {
    const commentMode = parseCommentMode(parsed.commentMode ?? "none");
    const failOnRisk = parseFailOnRisk(parsed.failOnRisk ?? "");

    return await runGithubAction({
      io,
      inputs: {
        graph: parsed.graph ?? "",
        workspace: parsed.workspace ?? "",
        previousGraph: parsed.previousGraph ?? "",
        commentMode,
        failOnRisk,
        repoRoot: parsed.repoRoot ?? process.cwd(),
        ...(parsed.baseRef ? { baseRef: parsed.baseRef } : {}),
        ...(parsed.headRef ? { headRef: parsed.headRef } : {}),
        ...(parsed.reportPath ? { reportPath: parsed.reportPath } : {}),
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr.write(`${message}\n`);
    return 1;
  }
}

const PR_COMMENT_VALUE_FLAGS = new Set([
  "--graph",
  "--workspace",
  "--previous-graph",
  "--base-ref",
  "--head-ref",
  "--repo-root",
  "--out",
  "--comment-mode",
  "--fail-on-risk",
]);

function parsePrCommentArgs(args: string[]):
  | {
      ok: true;
      graph?: string;
      workspace?: string;
      previousGraph?: string;
      baseRef?: string;
      headRef?: string;
      repoRoot?: string;
      reportPath?: string;
      commentMode?: string;
      failOnRisk?: string;
    }
  | { ok: false; error: string } {
  const values: Record<string, string> = {};

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!arg.startsWith("-")) {
      return { ok: false, error: `Unexpected argument: ${arg}\n${prCommentUsage()}` };
    }
    const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (!PR_COMMENT_VALUE_FLAGS.has(flag)) {
      return { ok: false, error: `Unknown flag: ${flag}\n${prCommentUsage()}` };
    }
    let value: string | undefined;
    if (arg.includes("=")) {
      value = arg.slice(flag.length + 1);
    } else {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        return { ok: false, error: `Missing value for ${flag}\n${prCommentUsage()}` };
      }
      value = next;
      i += 1;
    }
    if (!value) {
      return { ok: false, error: `Missing value for ${flag}\n${prCommentUsage()}` };
    }
    values[flag] = value;
  }

  return {
    ok: true,
    ...(values["--graph"] ? { graph: values["--graph"] } : {}),
    ...(values["--workspace"] ? { workspace: values["--workspace"] } : {}),
    ...(values["--previous-graph"] ? { previousGraph: values["--previous-graph"] } : {}),
    ...(values["--base-ref"] ? { baseRef: values["--base-ref"] } : {}),
    ...(values["--head-ref"] ? { headRef: values["--head-ref"] } : {}),
    ...(values["--repo-root"] ? { repoRoot: values["--repo-root"] } : {}),
    ...(values["--out"] ? { reportPath: values["--out"] } : {}),
    ...(values["--comment-mode"] ? { commentMode: values["--comment-mode"] } : {}),
    ...(values["--fail-on-risk"] ? { failOnRisk: values["--fail-on-risk"] } : {}),
  };
}

function prCommentUsage(): string {
  return "Usage: repo-atlas pr-comment [--graph <atlas-graph.json>] [--workspace <dir>] [--base-ref <ref>] [--head-ref <ref>] [--previous-graph <atlas-graph.json>] [--fail-on-risk high|medium] [--comment-mode sticky|new|none] [--out <file>]";
}

const PR_IMPACT_VALUE_FLAGS = new Set(["--files", "--diff", "--git-range", "--repo-root", "--out"]);
const PR_IMPACT_BOOLEAN_FLAGS = new Set(["--json", "--markdown", "--help", "-h"]);

function unknownPrImpactFlag(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!arg.startsWith("-") || arg === "-") {
      continue;
    }
    const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (PR_IMPACT_BOOLEAN_FLAGS.has(flag) || PR_IMPACT_VALUE_FLAGS.has(flag)) {
      if (PR_IMPACT_VALUE_FLAGS.has(flag) && !arg.includes("=")) {
        i += 1;
      }
      continue;
    }
    return flag;
  }
  return undefined;
}

function requiredFlagValue(args: string[], flag: string): { value?: string; error?: string } {
  let seen = false;
  let value: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg.startsWith(`${flag}=`)) {
      seen = true;
      value = arg.slice(flag.length + 1);
      continue;
    }
    if (arg === flag) {
      seen = true;
      const next = args[i + 1];
      if (isMissingFlagValue(flag, next)) {
        return { error: `Missing value for ${flag}` };
      }
      value = next;
      i += 1;
    }
  }
  if (seen && (!value || value.length === 0)) {
    return { error: `Missing value for ${flag}` };
  }
  return value ? { value } : {};
}

function isMissingFlagValue(flag: string, next: string | undefined): boolean {
  if (!next) {
    return true;
  }
  // `--diff -` reads a unified diff from stdin; `-` is a value, not a flag.
  if (flag === "--diff" && next === "-") {
    return false;
  }
  return next.startsWith("-");
}

function requiredFlagValues(args: string[], flag: string): { values: string[]; error?: string } {
  const values: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg.startsWith(`${flag}=`)) {
      const value = arg.slice(flag.length + 1);
      if (!value) {
        return { values, error: `Missing value for ${flag}` };
      }
      values.push(value);
      continue;
    }
    if (arg === flag) {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        return { values, error: `Missing value for ${flag}` };
      }
      values.push(next);
      i += 1;
    }
  }
  return { values };
}

function prImpactUsage(): string {
  return "Usage: repo-atlas pr-impact <atlas-graph.json> (--files <f1,f2,...> | --diff <patch-file> | --git-range <base..head> [--repo-root <dir>]) [--json] [--markdown] [--out <file>]\n";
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

async function looksLikeWorkspacePath(command: string): Promise<boolean> {
  if (command === "." || command === ".." || command.startsWith("./") || command.startsWith("../") || path.isAbsolute(command)) {
    return true;
  }
  return pathExists(path.resolve(command));
}

async function runDefault(args: string[], io: CliIo): Promise<number> {
  const parsed = parseFirstRunArgs(args, false);
  if (!parsed.ok) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  return await runFirstRun(
    {
      cwd: process.cwd(),
      html: parsed.html,
      ...(parsed.includeTooling ? { includeTooling: true } : {}),
      ...(parsed.workspace ? { workspace: parsed.workspace } : {}),
      ...(parsed.out ? { out: parsed.out } : {}),
      ...(parsed.github ? { github: parsed.github } : {}),
      ...(parsed.token ? { token: parsed.token } : {}),
    },
    io,
  );
}

async function runInitCommand(args: string[], io: CliIo): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout.write(helpText());
    return 0;
  }
  const parsed = parseFirstRunArgs(args, true);
  if (!parsed.ok) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  return await runInit(
    {
      cwd: process.cwd(),
      force: parsed.force,
      ...(parsed.workspace ? { workspace: parsed.workspace } : {}),
      ...(parsed.github ? { github: parsed.github } : {}),
      ...(parsed.token ? { token: parsed.token } : {}),
    },
    io,
  );
}

function parseFirstRunArgs(
  args: string[],
  init: boolean,
):
  | {
      ok: true;
      workspace?: string;
      out?: string;
      github?: string;
      token?: string;
      html: boolean;
      force: boolean;
      includeTooling: boolean;
    }
  | { ok: false; error: string } {
  let workspace: string | undefined;
  let out: string | undefined;
  let github: string | undefined;
  let token: string | undefined;
  let html = true;
  let force = false;
  let includeTooling = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--no-html") {
      html = false;
      continue;
    }
    if (arg === "--force") {
      force = true;
      continue;
    }
    if (arg === "--include-tooling") {
      includeTooling = true;
      continue;
    }
    if (arg === "--workspace" || arg === "--out" || arg === "--github" || arg === "--token") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        return { ok: false, error: `Missing value for ${arg}` };
      }
      if (arg === "--workspace") workspace = value;
      if (arg === "--out") out = value;
      if (arg === "--github") github = value;
      if (arg === "--token") token = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--workspace=")) {
      workspace = arg.slice("--workspace=".length);
      continue;
    }
    if (arg.startsWith("--out=")) {
      out = arg.slice("--out=".length);
      continue;
    }
    if (arg.startsWith("--github=")) {
      github = arg.slice("--github=".length);
      continue;
    }
    if (arg.startsWith("--token=")) {
      token = arg.slice("--token=".length);
      continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false, error: `Unknown flag: ${arg}` };
    }
    if (workspace) {
      return { ok: false, error: `Unexpected argument: ${arg}` };
    }
    workspace = arg;
  }

  if (init && out) {
    return { ok: false, error: "init does not take --out; vault paths are written into repo-atlas.yaml" };
  }

  return {
    ok: true,
    html,
    force,
    includeTooling,
    ...(workspace ? { workspace } : {}),
    ...(out ? { out } : {}),
    ...(github ? { github } : {}),
    ...(token ? { token } : {}),
  };
}

function helpText(): string {
  return `RepoAtlas — firm-level multi-repo architecture vault

Usage:
  repo-atlas [--workspace <dir>] [--out <dir>] [--github <org-or-user>] [--token <token>] [--no-html] [--include-tooling]
  repo-atlas init [--workspace <dir>] [--github <org-or-user>] [--token <token>] [--force]
  repo-atlas sync [--config <repo-atlas.yaml>] [--workspace <dir>] [--out <dir>] [--vault <dir>] [--html <file.html>] [--only name1,name2] [--concurrency <n>] [--dry-run] [--ingest] [--export-html] [--json]
  repo-atlas ingest <workspace> --out <vault> [--force] [--include-tooling]
  repo-atlas blast-radius <graph> <service> [--json] [--files path1,path2]
  repo-atlas drift <old-graph.json> <new-graph.json> [--out <DRIFT.md>] [--json] [--fail-on-drift]
  repo-atlas export-html <vault-dir> [--out <file.html>] [--graph <atlas-graph.json>]
  repo-atlas mcp --graph <atlas-graph.json>
  repo-atlas mcp --vault <vault-dir>
  repo-atlas pr-impact <atlas-graph.json> (--files <f1,f2,...> | --diff <patch-file> | --git-range <base..head> [--repo-root <dir>]) [--json] [--markdown] [--out <file>]
  repo-atlas pr-comment [--graph <atlas-graph.json>] [--workspace <dir>] [--base-ref <ref>] [--head-ref <ref>] [--previous-graph <atlas-graph.json>] [--fail-on-risk high|medium] [--comment-mode sticky|new|none] [--out <file>]
  repo-atlas --help

With no command, RepoAtlas detects a single repo, monorepo, or folder of repos in the current directory, writes .repo-atlas/vault, and prints a summary. GitHub org/user scans need --github and a token.
`;
}

function isDirectCliRun(entry: string | undefined): boolean {
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return entry.endsWith("cli.js") || entry.endsWith("cli.ts");
  }
}

if (isDirectCliRun(process.argv[1])) {
  const code = await runCli(process.argv);
  process.exit(code);
}
