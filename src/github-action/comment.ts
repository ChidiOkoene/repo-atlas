import type { DriftReport } from "../domain/types.js";
import type { PrImpactReport, RiskLevel } from "../pr-impact/analyze.js";
import { GITHUB_COMMENT_MAX_CHARS, STICKY_MARKER, type CommentFormatInput } from "./types.js";

const TRUNCATION_NOTICE = "\n\n_Comment truncated to stay within GitHub's 65,536 character limit._\n";

export function formatGithubPrComment(input: CommentFormatInput): string {
  for (const limit of [50, 25, 12, 6, 3, 1]) {
    const rendered = renderComment(input, limit);
    if (rendered.length <= GITHUB_COMMENT_MAX_CHARS) {
      return rendered;
    }
  }
  return hardTruncate(renderComment(input, 1));
}

export function riskMeetsThreshold(risk: RiskLevel, threshold: "" | "high" | "medium"): boolean {
  if (threshold === "") {
    return false;
  }
  return riskRank(risk) >= riskRank(threshold);
}

function riskRank(risk: RiskLevel): number {
  switch (risk) {
    case "low":
      return 1;
    case "medium":
      return 2;
    case "high":
      return 3;
    default: {
      const exhaustive: never = risk;
      return exhaustive;
    }
  }
}

function renderComment(input: CommentFormatInput, listLimit: number): string {
  const { report, drift } = input;
  const downstream = uniqueJoin(report.downstreamServices, report.transitiveDownstreamServices);
  const lines = [
    STICKY_MARKER,
    "## RepoAtlas blast radius",
    "",
    `**Risk:** \`${report.risk.toUpperCase()}\``,
    "",
    summarySentence(report, downstream.length),
    "",
    "### Touched services",
    formatList(report.touchedServices, listLimit),
    "",
    "### Downstream services",
    `- Direct: ${inlineList(report.downstreamServices, listLimit)}`,
    `- Transitive: ${inlineList(report.transitiveDownstreamServices, listLimit)}`,
    "",
    "### Shared datastores and queues",
    `- Datastores: ${inlineList(report.sharedDatastores, listLimit)}`,
    `- Queues/topics: ${inlineList(report.sharedQueues, listLimit)}`,
    "",
    "### Changed contract and infra files",
    formatFileFlags(report, listLimit),
    "",
    "### Why this risk",
    formatList(report.reasons, listLimit, false),
  ];

  if (drift) {
    lines.push("", "### Architecture drift", ...formatDriftSummary(drift, listLimit));
  }

  lines.push(
    "",
    "_RepoAtlas updates this comment on later pushes. Marker: `repo-atlas:pr-impact`._",
    "",
  );
  return lines.join("\n");
}

function summarySentence(report: PrImpactReport, downstreamCount: number): string {
  const files = report.changedFiles.length;
  const services = report.touchedServices.length;
  return `This pull request changes **${files}** file${files === 1 ? "" : "s"}, touches **${services}** service${services === 1 ? "" : "s"}, and can affect **${downstreamCount}** downstream service${downstreamCount === 1 ? "" : "s"}.`;
}

function formatFileFlags(report: PrImpactReport, listLimit: number): string {
  const rows = [
    ...report.contractFiles.map((file) => `${inlineCode(file)} (contract)`),
    ...report.infraFiles.map((file) => `${inlineCode(file)} (infra)`),
  ];
  if (rows.length === 0) {
    return "- (none)";
  }
  return formatRawList(rows, listLimit);
}

function formatDriftSummary(drift: DriftReport, listLimit: number): string[] {
  if (drift.baseline) {
    return ["No previous graph snapshot was available, so drift was not compared."];
  }
  if (!drift.hasDrift) {
    return ["No architecture drift detected versus the previous graph snapshot."];
  }
  return [
    "Architecture drift detected versus the previous graph snapshot.",
    "",
    `- Added services: ${drift.summary.addedServices}`,
    `- Removed services: ${drift.summary.removedServices}`,
    `- Added datastores: ${drift.summary.addedDatastores}`,
    `- Removed datastores: ${drift.summary.removedDatastores}`,
    `- Added queues/topics: ${drift.summary.addedQueues}`,
    `- Removed queues/topics: ${drift.summary.removedQueues}`,
    `- Added edges: ${drift.summary.addedEdges}`,
    `- Removed edges: ${drift.summary.removedEdges}`,
    `- Added endpoints: ${drift.summary.endpointsAdded}`,
    `- Removed endpoints: ${drift.summary.endpointsRemoved}`,
    `- Blast-radius changes: ${drift.summary.blastRadiusChanges}`,
    "",
    "**Added services**",
    formatList(
      drift.addedServices.map((node) => node.name),
      listLimit,
    ),
    "",
    "**Removed services**",
    formatList(
      drift.removedServices.map((node) => node.name),
      listLimit,
    ),
  ];
}

function formatList(values: string[], limit: number, code = true): string {
  if (values.length === 0) {
    return "- (none)";
  }
  return formatRawList(
    values.map((value) => (code ? inlineCode(value) : escapeMarkdownText(value))),
    limit,
  );
}

function formatRawList(values: string[], limit: number): string {
  const shown = values.slice(0, limit).map((value) => `- ${value}`);
  if (values.length > limit) {
    shown.push(`- _and ${values.length - limit} more_`);
  }
  return shown.join("\n");
}

function inlineList(values: string[], limit: number): string {
  if (values.length === 0) {
    return "(none)";
  }
  const shown = values.slice(0, limit).map((value) => inlineCode(value));
  if (values.length > limit) {
    shown.push(`_and ${values.length - limit} more_`);
  }
  return shown.join(", ");
}

function uniqueJoin(left: string[], right: string[]): string[] {
  return [...new Set([...left, ...right])];
}

function inlineCode(value: string): string {
  return `\`${escapeMarkdownText(value).replace(/`/g, "'")}\``;
}

function escapeMarkdownText(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/<!--/g, "&lt;!--").replace(/-->/g, "--&gt;");
}

function hardTruncate(markdown: string): string {
  if (markdown.length <= GITHUB_COMMENT_MAX_CHARS) {
    return markdown;
  }
  const budget = GITHUB_COMMENT_MAX_CHARS - TRUNCATION_NOTICE.length;
  const sliced = markdown.slice(0, Math.max(STICKY_MARKER.length, budget));
  const withMarker = sliced.startsWith(STICKY_MARKER) ? sliced : `${STICKY_MARKER}\n${sliced}`;
  const truncated = `${withMarker}${TRUNCATION_NOTICE}`;
  return truncated.length <= GITHUB_COMMENT_MAX_CHARS
    ? truncated
    : truncated.slice(0, GITHUB_COMMENT_MAX_CHARS);
}
