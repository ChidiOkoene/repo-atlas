#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const benchRoot = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(benchRoot, "..");
const cloneRoot = path.join(benchRoot, ".clones");
const outRoot = path.join(benchRoot, ".out");
const catalog = JSON.parse(readFileSync(path.join(benchRoot, "repos.json"), "utf8"));

function normalize(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/^(service|datastore|queue|external):/, "")
    .replace(/[^a-z0-9]+/g, "");
}

function aliasesForNode(node) {
  const values = [node.id, node.name, node.folderName, node.repoPath, node.datastoreKind, node.queueKind];
  if (node.repoPath && node.repoPath !== ".") {
    values.push(path.posix.basename(node.repoPath));
  }
  return values.filter(Boolean).map(normalize).filter((alias) => alias.length > 0);
}

function nodeMatches(node, expected) {
  const want = normalize(expected);
  if (!want) {
    return false;
  }
  return aliasesForNode(node).some((alias) => alias === want || alias.endsWith(want) || want.endsWith(alias));
}

function findNode(nodes, expected) {
  return nodes.find((node) => nodeMatches(node, expected));
}

function scoreSet(expected, predicted, matcher) {
  const matchedExpected = expected.filter((item) => predicted.some((node) => matcher(node, item)));
  const matchedPredicted = predicted.filter((node) => expected.some((item) => matcher(node, item)));
  const precision = predicted.length === 0 ? (expected.length === 0 ? 1 : 0) : matchedPredicted.length / predicted.length;
  const recall = expected.length === 0 ? 1 : matchedExpected.length / expected.length;
  return { precision, recall, matched: matchedExpected.length, expected: expected.length, predicted: predicted.length };
}

function edgeMatches(edge, expected, graph) {
  const fromNode =
    findNode(graph.services, expected.from) ??
    findNode(graph.datastores, expected.from) ??
    findNode(graph.queues, expected.from);
  const toNode =
    findNode(graph.services, expected.to) ??
    findNode(graph.datastores, expected.to) ??
    findNode(graph.queues, expected.to);
  if (!fromNode || !toNode) {
    return false;
  }
  if (edge.from !== fromNode.id || edge.to !== toNode.id) {
    return false;
  }
  if (expected.kind && edge.kind !== expected.kind && !(expected.kind === "db-access" && edge.kind.startsWith("data-"))) {
    return false;
  }
  return true;
}

function scoreEdges(expected, graph) {
  const unique = [];
  const seen = new Set();
  for (const edge of graph.edges) {
    const key = `${edge.from}|${edge.kind}|${edge.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(edge);
  }
  const matchedExpected = expected.filter((item) => unique.some((edge) => edgeMatches(edge, item, graph)));
  const matchedPredicted = unique.filter((edge) => expected.some((item) => edgeMatches(edge, item, graph)));
  const precision = unique.length === 0 ? (expected.length === 0 ? 1 : 0) : matchedPredicted.length / unique.length;
  const recall = expected.length === 0 ? 1 : matchedExpected.length / expected.length;
  return { precision, recall, matched: matchedExpected.length, expected: expected.length, predicted: unique.length };
}

function cloneRepo(entry) {
  const dest = path.join(cloneRoot, entry.id);
  if (!existsSync(path.join(dest, ".git"))) {
    mkdirSync(cloneRoot, { recursive: true });
    execFileSync("git", ["clone", "--filter=blob:none", "--no-checkout", entry.url, dest], { stdio: "inherit" });
  }
  execFileSync("git", ["-C", dest, "fetch", "--depth", "1", "origin", entry.sha], { stdio: "inherit" });
  execFileSync("git", ["-C", dest, "checkout", "--detach", entry.sha], { stdio: "inherit" });
  return dest;
}

function ingest(workspace, outDir) {
  rmSync(outDir, { recursive: true, force: true });
  execFileSync("node", [path.join(repoRoot, "dist", "cli.js"), "ingest", workspace, "--out", outDir, "--force"], {
    stdio: "inherit",
  });
  return JSON.parse(readFileSync(path.join(outDir, "atlas-graph.json"), "utf8"));
}

function formatScore(score) {
  return `${(score.precision * 100).toFixed(1)}% / ${(score.recall * 100).toFixed(1)}%`;
}

const skipClone = process.argv.includes("--skip-clone");
const rows = [];

if (!existsSync(path.join(repoRoot, "dist", "cli.js"))) {
  execFileSync("npm", ["run", "build"], { cwd: repoRoot, stdio: "inherit" });
}

for (const entry of catalog.repos) {
  const cloneDir =
    skipClone && process.env.BENCH_SRC
      ? path.join(process.env.BENCH_SRC, entry.cloneDir ?? entry.id)
      : cloneRepo(entry);
  const workspace = path.resolve(cloneDir, entry.workspace);
  const graph = ingest(workspace, path.join(outRoot, entry.id));
  const expected = JSON.parse(readFileSync(path.join(benchRoot, entry.expected), "utf8"));
  const services = scoreSet(expected.services ?? [], graph.services, nodeMatches);
  const datastores = scoreSet(expected.datastores ?? [], graph.datastores, nodeMatches);
  const queues = scoreSet(expected.queues ?? [], graph.queues, nodeMatches);
  const edges = scoreEdges(expected.edges ?? [], graph);
  rows.push({ id: entry.id, services, datastores, queues, edges });
}

console.log("RepoAtlas public benchmark");
console.log("repo                  services P/R     datastores P/R    queues P/R        edges P/R");
for (const row of rows) {
  console.log(
    `${row.id.padEnd(22)} ${formatScore(row.services).padEnd(16)} ${formatScore(row.datastores).padEnd(16)} ${formatScore(row.queues).padEnd(16)} ${formatScore(row.edges)}`,
  );
}

const reportPath = path.join(outRoot, "report.json");
mkdirSync(outRoot, { recursive: true });
await import("node:fs/promises").then((fs) => fs.writeFile(reportPath, `${JSON.stringify(rows, null, 2)}\n`));
console.log(`Wrote ${reportPath}`);
