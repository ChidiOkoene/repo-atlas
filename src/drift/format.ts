import type { DriftEdgeRef, DriftEndpointRef, DriftNodeRef, DriftReport } from "../domain/types.js";

export function formatDriftMarkdown(report: DriftReport): string {
  if (report.baseline) {
    if (report.previousGraphUnreadable) {
      return `# Architecture drift

The previous \`atlas-graph.json\` was unreadable, so a fresh baseline was started from this ingest.

Re-run \`repo-atlas ingest\` after architecture changes to populate this report, or compare two snapshots with \`repo-atlas drift <old-graph.json> <new-graph.json>\`.
`;
    }
    return `# Architecture drift

Baseline established. No previous \`atlas-graph.json\` was present in this vault, so this ingest recorded the first architecture snapshot.

Re-run \`repo-atlas ingest\` after architecture changes to populate this report, or compare two snapshots with \`repo-atlas drift <old-graph.json> <new-graph.json>\`.
`;
  }

  if (!report.hasDrift) {
    return `# Architecture drift

No architecture drift detected between the previous vault snapshot and the current graph.

${summaryBlock(report)}
`;
  }

  return `# Architecture drift

Architecture drift was detected between the previous vault snapshot and the current graph.

${summaryBlock(report)}
## Services

${nodeSection("Added services", report.addedServices)}
${nodeSection("Removed services", report.removedServices)}
## Datastores

${nodeSection("Added datastores", report.addedDatastores)}
${nodeSection("Removed datastores", report.removedDatastores)}
## Queues and topics

${nodeSection("Added queues / topics", report.addedQueues)}
${nodeSection("Removed queues / topics", report.removedQueues)}
## External APIs

${nodeSection("Added external APIs", report.addedExternals)}
${nodeSection("Removed external APIs", report.removedExternals)}
## Edges and contracts

${edgeSection("Added edges", report.addedEdges)}
${edgeSection("Removed edges", report.removedEdges)}
## Endpoints

${endpointSection("Added endpoints", report.endpointsAdded)}
${endpointSection("Removed endpoints", report.endpointsRemoved)}
## Blast-radius changes

${blastSection(report)}
`;
}

export function formatDriftText(report: DriftReport): string {
  if (report.baseline) {
    return report.previousGraphUnreadable
      ? "Baseline established: previous graph snapshot was unreadable.\n"
      : "Baseline established: no previous graph snapshot.\n";
  }
  const lines = [
    report.hasDrift ? "Architecture drift detected" : "No architecture drift detected",
    "",
    `Added services: ${report.summary.addedServices}`,
    `Removed services: ${report.summary.removedServices}`,
    `Added datastores: ${report.summary.addedDatastores}`,
    `Removed datastores: ${report.summary.removedDatastores}`,
    `Added queues/topics: ${report.summary.addedQueues}`,
    `Removed queues/topics: ${report.summary.removedQueues}`,
    `Added external APIs: ${report.summary.addedExternals}`,
    `Removed external APIs: ${report.summary.removedExternals}`,
    `Added edges: ${report.summary.addedEdges}`,
    `Removed edges: ${report.summary.removedEdges}`,
    `Added endpoints: ${report.summary.endpointsAdded}`,
    `Removed endpoints: ${report.summary.endpointsRemoved}`,
    `Blast-radius changes: ${report.summary.blastRadiusChanges}`,
  ];
  return `${lines.join("\n")}\n`;
}

function summaryBlock(report: DriftReport): string {
  return `## Summary

- Added services: ${report.summary.addedServices}
- Removed services: ${report.summary.removedServices}
- Added datastores: ${report.summary.addedDatastores}
- Removed datastores: ${report.summary.removedDatastores}
- Added queues / topics: ${report.summary.addedQueues}
- Removed queues / topics: ${report.summary.removedQueues}
- Added external APIs: ${report.summary.addedExternals}
- Removed external APIs: ${report.summary.removedExternals}
- Added edges: ${report.summary.addedEdges}
- Removed edges: ${report.summary.removedEdges}
- Added endpoints: ${report.summary.endpointsAdded}
- Removed endpoints: ${report.summary.endpointsRemoved}
- Blast-radius changes: ${report.summary.blastRadiusChanges}
- Drift detected: ${report.hasDrift ? "yes" : "no"}
`;
}

function nodeSection(title: string, nodes: DriftNodeRef[]): string {
  const body = nodes.length > 0 ? nodes.map((node) => `- \`${node.id}\` (${node.name})`).join("\n") : "- None";
  return `### ${title}

${body}
`;
}

function edgeSection(title: string, edges: DriftEdgeRef[]): string {
  const body =
    edges.length > 0
      ? edges
          .map((edge) => {
            const contract = edge.contract ? `, ${edge.contract}` : "";
            const evidence = edge.evidencePaths.length > 0 ? ` — ${edge.evidencePaths.join(", ")}` : "";
            return `- \`${edge.from}\` → \`${edge.to}\` (${edge.kind}${contract})${evidence}`;
          })
          .join("\n")
      : "- None";
  return `### ${title}

${body}
`;
}

function endpointSection(title: string, endpoints: DriftEndpointRef[]): string {
  const body =
    endpoints.length > 0
      ? endpoints
          .map((endpoint) => {
            const contract = `${endpoint.method ?? endpoint.protocol} ${endpoint.path ?? endpoint.id}`.trim();
            return `- \`${endpoint.serviceName}\`: ${contract} (\`${endpoint.id}\`)`;
          })
          .join("\n")
      : "- None";
  return `### ${title}

${body}
`;
}

function blastSection(report: DriftReport): string {
  if (report.blastRadiusChanges.length === 0) {
    return "- None\n";
  }
  return `${report.blastRadiusChanges
    .map(
      (change) =>
        `- \`${change.serviceName}\`: upstream ${change.previousUpstreamCount} → ${change.nextUpstreamCount}, downstream ${change.previousDownstreamCount} → ${change.nextDownstreamCount}`,
    )
    .join("\n")}
`;
}
