import type { PrImpactReport } from "./analyze.js";

export function formatPrImpactMarkdown(report: PrImpactReport): string {
  const lines = [
    "## RepoAtlas PR impact",
    "",
    `**Risk:** ${report.risk}`,
    "",
    "### Reasons",
    ...report.reasons.map((reason) => `- ${reason}`),
    "",
    "### Changed files",
    ...(report.files.length === 0
      ? ["- (none)"]
      : report.files.map((file) => {
          const owners = file.services.length > 0 ? file.services.join(", ") : "unmatched";
          const flags = [
            file.contractFile ? "contract" : undefined,
            file.infraFile ? "infra" : undefined,
            file.evidenceFile ? "evidence" : undefined,
          ].filter((flag): flag is string => Boolean(flag));
          const suffix = flags.length > 0 ? ` [${flags.join(", ")}]` : "";
          return `- \`${file.path}\` → ${owners}${suffix}`;
        })),
    "",
    "### Touched services",
    listOrNone(report.touchedServices),
    "",
    "### Downstream blast radius",
    `- Direct: ${report.downstreamServices.join(", ") || "(none)"}`,
    `- Transitive: ${report.transitiveDownstreamServices.join(", ") || "(none)"}`,
    "",
    "### Shared datastores and queues",
    `- Datastores: ${report.sharedDatastores.join(", ") || "(none)"}`,
    `- Queues/topics: ${report.sharedQueues.join(", ") || "(none)"}`,
    "",
    "### Contracts",
    listOrNone(report.contracts),
    "",
    "### Unmatched files",
    listOrNone(report.unmatchedFiles),
    "",
  ];
  return `${lines.join("\n")}\n`;
}

function listOrNone(values: string[]): string {
  return values.length > 0 ? values.map((value) => `- ${value}`).join("\n") : "- (none)";
}
