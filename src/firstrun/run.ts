import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { CliIo } from "../cli.js";
import { formatWarnings } from "../domain/warnings.js";
import { writeAtlasHtml } from "../export/html.js";
import { loadExportSource } from "../export/load.js";
import { buildGraph } from "../graph/build.js";
import { discoverRepos } from "../ingest/discover.js";
import { ingestWorkspace } from "../ingest/pipeline.js";
import { findComposeFiles } from "../ingest/compose.js";
import { syncRepo, planRepoSync } from "../sync/run.js";
import { writeVault } from "../vault/render.js";
import { pathExists } from "../util/fs.js";
import { mapCloneError, noManifestsError } from "./errors.js";
import { authenticatedCloneUrl, listGithubRepos, resolveGithubToken, type FetchLike } from "./github.js";
import { describeLayout } from "./init.js";
import { detectLayout, type WorkspaceLayout } from "./layout.js";

export interface FirstRunOptions {
  cwd: string;
  workspace?: string;
  out?: string;
  github?: string;
  token?: string;
  html: boolean;
  includeTooling?: boolean;
  fetchImpl?: FetchLike;
}

export async function runFirstRun(options: FirstRunOptions, io: CliIo): Promise<number> {
  const token = resolveGithubToken(options.token);
  let workspace = path.resolve(options.cwd, options.workspace ?? ".");
  let layout: WorkspaceLayout = "single-repo";

  if (options.github) {
    io.stderr.write(`Listing GitHub repositories for ${options.github}...\n`);
    const repos = await listGithubRepos({
      owner: options.github,
      ...(token ? { token } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    if (repos.length === 0) {
      io.stderr.write(`No repositories found for GitHub owner ${options.github}.\n`);
      return 1;
    }
    workspace = path.resolve(options.cwd, options.workspace ?? path.join(".repo-atlas", "workspace"));
    await mkdir(workspace, { recursive: true });
    io.stderr.write(`Cloning ${repos.length} repositor${repos.length === 1 ? "y" : "ies"} into ${workspace}...\n`);
    for (const [index, repo] of repos.entries()) {
      io.stderr.write(`  [${index + 1}/${repos.length}] ${repo.name}\n`);
      const cloneUrl = authenticatedCloneUrl(repo.cloneUrl, token);
      const plan = await planRepoSync(workspace, { name: repo.name, url: cloneUrl, depth: 1 });
      const result = await syncRepo(plan, false);
      if (result.status === "error") {
        throw mapCloneError(repo.name, result.error ?? "clone failed");
      }
    }
    layout = "github";
  } else {
    if (!(await pathExists(workspace))) {
      io.stderr.write(`Workspace not found: ${workspace}\n`);
      return 1;
    }
    const detected = await detectLayout(workspace);
    layout = detected.layout;
    io.stderr.write(`Detected ${describeLayout(layout)} at ${workspace}\n`);
  }

  const discovered = await discoverRepos(workspace);
  const composeFiles = await findComposeFiles([workspace, ...discovered.repos.map((repo) => repo.absPath)]);
  if (discovered.repos.length === 0 && composeFiles.length === 0) {
    throw noManifestsError(workspace);
  }

  io.stderr.write(`Ingesting ${workspace}...\n`);
  const inventory = await ingestWorkspace(workspace, options.includeTooling === true ? { includeTooling: true } : {});
  const graph = buildGraph(inventory);
  if (graph.services.length === 0) {
    throw noManifestsError(workspace);
  }

  const vault = path.resolve(options.cwd, options.out ?? path.join(".repo-atlas", "vault"));
  await writeVault(graph, vault);
  let htmlPath: string | undefined;
  if (options.html) {
    htmlPath = path.join(vault, "atlas.html");
    const source = await loadExportSource({ vaultDir: vault });
    await writeAtlasHtml(source, htmlPath);
  }

  io.stdout.write(
    formatSummary({
      layout,
      workspace,
      vault,
      ...(htmlPath ? { htmlPath } : {}),
      services: graph.services.length,
      datastores: graph.datastores.length,
      queues: graph.queues.length,
      edges: graph.edges.length,
      warnings: graph.warnings.length,
    }),
  );
  const warningText = formatWarnings(graph.warnings);
  if (warningText) {
    io.stderr.write(warningText);
  }
  return 0;
}

function formatSummary(input: {
  layout: WorkspaceLayout;
  workspace: string;
  vault: string;
  htmlPath?: string;
  services: number;
  datastores: number;
  queues: number;
  edges: number;
  warnings: number;
}): string {
  const lines = [
    "RepoAtlas summary",
    `  Layout:     ${describeLayout(input.layout)}`,
    `  Workspace:  ${input.workspace}`,
    `  Services:   ${input.services}`,
    `  Datastores: ${input.datastores}`,
    `  Queues:     ${input.queues}`,
    `  Edges:      ${input.edges}`,
    `  Warnings:   ${input.warnings}`,
    `  Vault:      ${input.vault}`,
  ];
  if (input.htmlPath) {
    lines.push(`  HTML:       ${input.htmlPath}`);
  }
  lines.push("");
  return lines.join("\n");
}
