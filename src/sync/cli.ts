import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { CliIo } from "../cli.js";
import { isAtlasGraph } from "../graph/build.js";
import { pathExists } from "../util/fs.js";
import { loadRepoAtlasConfig, resolveConfigPath } from "./config.js";
import { assertSafeOutputPath, assertWorkspacePath } from "./paths.js";
import { redactSecrets } from "./redact.js";
import { mapPool, planRepoSync, syncRepo } from "./run.js";
import {
  DEFAULT_SYNC_CONCURRENCY,
  MAX_SYNC_CONCURRENCY,
  type RepoAtlasConfig,
  type SyncReport,
  type SyncRepoResult,
} from "./types.js";

const VALUE_FLAGS = new Set(["--config", "--workspace", "--out", "--vault", "--html", "--only", "--concurrency"]);
const BOOLEAN_FLAGS = new Set(["--dry-run", "--ingest", "--export-html", "--json", "--help", "-h"]);

export interface SyncCliOptions {
  configPath?: string;
  workspace?: string;
  vault?: string;
  html?: string;
  only?: string[];
  dryRun: boolean;
  ingest: boolean;
  exportHtml: boolean;
  concurrency: number;
  json: boolean;
}

export function syncHelpText(): string {
  return `Usage:
  repo-atlas sync [--config <repo-atlas.yaml>] [--workspace <dir>] [--out <dir>]
                  [--vault <dir>] [--html <file.html>] [--only name1,name2]
                  [--concurrency <n>] [--dry-run] [--ingest] [--export-html] [--json]

Clone or update every repository listed in repo-atlas.yaml into a workspace.
--out is an alias for --workspace. --ingest runs ingest after a successful sync.
--export-html runs ingest if needed, then writes an HTML Atlas Explorer.
`;
}

export async function runSync(args: string[], io: CliIo, runCli: (argv: string[], io: CliIo) => Promise<number>): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout.write(syncHelpText());
    return 0;
  }

  const parsed = parseSyncArgs(args);
  if (!parsed.ok) {
    io.stderr.write(`${parsed.error}\n${syncHelpText()}`);
    return 1;
  }

  try {
    const report = await executeSync(parsed.options, io, runCli);
    writeReport(report, parsed.options.json, io);
    return report.ok ? 0 : 1;
  } catch (error) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    if (parsed.options.json) {
      io.stdout.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
    } else {
      io.stderr.write(`${message}\n`);
    }
    return 1;
  }
}

function parseSyncArgs(args: string[]): { ok: true; options: SyncCliOptions } | { ok: false; error: string } {
  const options: SyncCliOptions = {
    dryRun: false,
    ingest: false,
    exportHtml: false,
    concurrency: DEFAULT_SYNC_CONCURRENCY,
    json: false,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!arg.startsWith("-") || arg === "-") {
      return { ok: false, error: `Unexpected argument: ${arg}` };
    }
    const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (BOOLEAN_FLAGS.has(flag)) {
      if (arg.includes("=")) {
        return { ok: false, error: `Flag ${flag} does not take a value` };
      }
      if (flag === "--dry-run") {
        options.dryRun = true;
      } else if (flag === "--ingest") {
        options.ingest = true;
      } else if (flag === "--export-html") {
        options.exportHtml = true;
        options.ingest = true;
      } else if (flag === "--json") {
        options.json = true;
      }
      continue;
    }
    if (!VALUE_FLAGS.has(flag)) {
      return { ok: false, error: `Unknown flag: ${flag}` };
    }
    const value = arg.includes("=") ? arg.slice(flag.length + 1) : args[i + 1];
    if (!arg.includes("=")) {
      if (!value || value.startsWith("-")) {
        return { ok: false, error: `Missing value for ${flag}` };
      }
      i += 1;
    } else if (!value) {
      return { ok: false, error: `Missing value for ${flag}` };
    }

    switch (flag) {
      case "--config":
        options.configPath = value;
        break;
      case "--workspace":
      case "--out":
        if (options.workspace && options.workspace !== value) {
          return { ok: false, error: "Pass only one of --workspace or --out, or use the same path for both" };
        }
        options.workspace = value;
        break;
      case "--vault":
        options.vault = value;
        break;
      case "--html":
        options.html = value;
        break;
      case "--only":
        options.only = value
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
        if (options.only.length === 0) {
          return { ok: false, error: "Missing value for --only" };
        }
        break;
      case "--concurrency": {
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_SYNC_CONCURRENCY) {
          return { ok: false, error: `--concurrency must be an integer between 1 and ${MAX_SYNC_CONCURRENCY}` };
        }
        options.concurrency = parsed;
        break;
      }
      default:
        return { ok: false, error: `Unknown flag: ${flag}` };
    }
  }

  return { ok: true, options };
}

async function executeSync(
  options: SyncCliOptions,
  io: CliIo,
  runCli: (argv: string[], io: CliIo) => Promise<number>,
): Promise<SyncReport> {
  const configPath = await resolveConfigPath(options.configPath);
  const config = await loadRepoAtlasConfig(configPath);
  const workspace = path.resolve(options.workspace ?? config.workspace);
  await assertWorkspacePath(workspace);

  const selected = selectRepos(config, options.only);
  const vault = options.vault ? path.resolve(options.vault) : config.vault;
  const html = options.html ? path.resolve(options.html) : config.html;
  const repoDests = selected.map((repo) => path.resolve(workspace, repo.name));

  if (options.ingest) {
    if (!vault) {
      throw new Error("ingest requires --vault <dir> or vault: in repo-atlas.yaml");
    }
    assertSafeOutputPath("vault", vault, workspace, repoDests);
  }
  if (options.exportHtml) {
    const htmlOut = html ?? (vault ? path.join(vault, "atlas.html") : undefined);
    if (!htmlOut) {
      throw new Error("export-html requires --html <file> or html: in repo-atlas.yaml");
    }
    if (htmlOut === config.configPath) {
      throw new Error(`Refusing to overwrite config file ${config.configPath} with HTML output`);
    }
    assertSafeOutputPath("html", htmlOut, workspace, repoDests);
  }

  if (!options.dryRun) {
    await mkdir(workspace, { recursive: true });
  }

  const plans = [];
  for (const repo of selected) {
    plans.push(await planRepoSync(workspace, repo));
  }

  const results = await mapPool(plans, options.concurrency, (plan) => syncRepo(plan, options.dryRun));
  const failed = results.some((item) => item.status === "error");

  const report: SyncReport = {
    ok: !failed,
    dryRun: options.dryRun,
    configPath: config.configPath,
    workspace,
    repos: results,
  };
  if (vault) {
    report.vault = vault;
  }
  if (html) {
    report.html = html;
  }

  if (failed || options.dryRun) {
    if (options.dryRun && options.ingest && vault) {
      report.ingest = { ok: true, vault };
    }
    if (options.dryRun && options.exportHtml) {
      report.exportHtml = { ok: true, html: html ?? path.join(vault ?? workspace, "atlas.html") };
    }
    return report;
  }

  if (options.ingest && vault) {
    const ingestIo = captureIo();
    const code = await runCli(["node", "repo-atlas", "ingest", workspace, "--out", vault], ingestIo.io);
    if (!options.json) {
      io.stdout.write(ingestIo.stdout);
      io.stderr.write(ingestIo.stderr);
    }
    const ingestResult: NonNullable<SyncReport["ingest"]> = { ok: code === 0, vault };
    if (code === 0) {
      const graph = await readGraphCounts(path.join(vault, "atlas-graph.json"));
      if (graph) {
        ingestResult.services = graph.services;
        ingestResult.edges = graph.edges;
      }
    } else {
      ingestResult.error = ingestIo.stderr.trim() || "ingest failed";
      report.ok = false;
    }
    report.ingest = ingestResult;
    if (code !== 0) {
      return report;
    }
  }

  if (options.exportHtml && vault) {
    const htmlOut = html ?? path.join(vault, "atlas.html");
    const exportIo = captureIo();
    const code = await runCli(["node", "repo-atlas", "export-html", vault, "--out", htmlOut], exportIo.io);
    if (!options.json) {
      io.stdout.write(exportIo.stdout);
      io.stderr.write(exportIo.stderr);
    }
    report.exportHtml = code === 0 ? { ok: true, html: htmlOut } : { ok: false, html: htmlOut, error: exportIo.stderr.trim() || "export-html failed" };
    report.html = htmlOut;
    if (code !== 0) {
      report.ok = false;
    }
  }

  return report;
}

function selectRepos(config: RepoAtlasConfig, only: string[] | undefined) {
  if (!only) {
    return config.repos;
  }
  const wanted = new Set(only);
  const selected = config.repos.filter((repo) => wanted.has(repo.name));
  const missing = only.filter((name) => !config.repos.some((repo) => repo.name === name));
  if (missing.length > 0) {
    throw new Error(`Unknown repo name(s) for --only: ${missing.join(", ")}`);
  }
  return selected;
}

function writeReport(report: SyncReport, json: boolean, io: CliIo): void {
  if (json) {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  const verb = report.dryRun ? "Planned" : "Synced";
  io.stdout.write(`${verb} ${report.repos.length} repositor${report.repos.length === 1 ? "y" : "ies"} into ${report.workspace}\n`);
  for (const repo of report.repos) {
    io.stdout.write(`${formatRepoLine(repo, report.dryRun)}\n`);
    if (repo.error) {
      io.stderr.write(`${repo.name}: ${repo.error}\n`);
    }
  }
  if (report.dryRun && report.ingest) {
    io.stdout.write(`Would ingest ${report.workspace} into ${report.ingest.vault}\n`);
  }
  if (report.dryRun && report.exportHtml) {
    io.stdout.write(`Would export HTML to ${report.exportHtml.html}\n`);
  }
}

function formatRepoLine(repo: SyncRepoResult, dryRun: boolean): string {
  const ref = repo.ref ? ` @ ${repo.ref}` : "";
  const depth = repo.depth === 0 ? "full" : `depth ${repo.depth}`;
  const prefix = dryRun ? "plan" : repo.status;
  return `  [${prefix}] ${repo.action} ${repo.name} <- ${repo.url}${ref} (${depth})`;
}

async function readGraphCounts(graphPath: string): Promise<{ services: number; edges: number } | undefined> {
  if (!(await pathExists(graphPath))) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(await readFile(graphPath, "utf8")) as unknown;
    if (!isAtlasGraph(parsed)) {
      return undefined;
    }
    return { services: parsed.services.length, edges: parsed.edges.length };
  } catch {
    return undefined;
  }
}

function captureIo(): { stdout: string; stderr: string; io: CliIo } {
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
