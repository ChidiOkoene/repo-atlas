import type { AtlasGraph, Edge } from "../domain/types.js";
import { mermaidId } from "../domain/ids.js";
import { nodeName } from "../graph/build.js";
import { escapeMermaidLabel } from "../util/escape.js";

/** Stay safely below Mermaid's 500-edge rendering limit. */
export const MAX_MERMAID_EDGES = 450;

export interface MermaidDiagram {
  source: string;
  truncated: boolean;
  omittedEdges: number;
  renderedEdges: number;
}

export function renderSystemContext(graph: AtlasGraph): MermaidDiagram {
  const gateway = graph.services.find((service) => service.name === "gateway") ?? graph.services[0];
  const lines = ["flowchart TB"];
  let renderedEdges = 0;
  if (gateway) {
    lines.push(`  user["Engineer / Client"] --> ${mermaidId(gateway.id)}`);
    renderedEdges += 1;
  }

  for (const service of graph.services) {
    lines.push(`  ${mermaidId(service.id)}["${escapeMermaidLabel(service.name)}"]`);
  }
  for (const datastore of graph.datastores) {
    lines.push(`  ${mermaidId(datastore.id)}[("${escapeMermaidLabel(datastore.name)}")]`);
  }
  for (const queue of graph.queues) {
    lines.push(`  ${mermaidId(queue.id)}{{"${escapeMermaidLabel(queue.name)}"}}`);
  }
  for (const external of graph.externals) {
    lines.push(`  ${mermaidId(external.id)}["${escapeMermaidLabel(external.name)}"]`);
  }

  const unique = uniqueEdges(graph.edges.filter((edge) => edge.kind !== "depends-on"), (edge) => `${edge.from}->${edge.to}:${edge.kind}`);
  const budget = Math.max(0, MAX_MERMAID_EDGES - renderedEdges);
  const capped = capEdges(unique, budget);
  for (const edge of capped.kept) {
    lines.push(`  ${mermaidId(edge.from)} -->|${escapeMermaidLabel(edge.kind)}| ${mermaidId(edge.to)}`);
  }

  return diagramResult(lines, renderedEdges + capped.kept.length, capped.omitted);
}

export function renderContainerDiagram(graph: AtlasGraph): MermaidDiagram {
  const lines = ["flowchart TB", `  subgraph firm["${escapeMermaidLabel(graph.firm)}"]`];
  const layers: Array<{ id: string; title: string; layer: string }> = [
    { id: "layer_ingestion", title: "Ingestion", layer: "ingestion" },
    { id: "layer_processing", title: "Processing", layer: "processing" },
    { id: "layer_storage", title: "Storage", layer: "storage" },
    { id: "layer_serving", title: "Serving", layer: "serving" },
  ];
  for (const layer of layers) {
    lines.push(`    subgraph ${layer.id}["${layer.title}"]`);
    for (const service of graph.services.filter((node) => (node.layer ?? "processing") === layer.layer)) {
      const ports = service.ports.length > 0 ? ` :${service.ports.join(",")}` : "";
      lines.push(`      ${mermaidId(service.id)}["${escapeMermaidLabel(`${service.name}${ports}`)}"]`);
    }
    for (const datastore of graph.datastores.filter((node) => (node.layer ?? "storage") === layer.layer)) {
      lines.push(`      ${mermaidId(datastore.id)}[("${escapeMermaidLabel(`${datastore.name} / ${datastore.datastoreKind}`)}")]`);
    }
    for (const queue of graph.queues.filter((node) => (node.layer ?? "storage") === layer.layer)) {
      lines.push(`      ${mermaidId(queue.id)}{{"${escapeMermaidLabel(queue.name)}"}}`);
    }
    lines.push("    end");
  }
  lines.push("  end");

  for (const external of graph.externals) {
    lines.push(`  ${mermaidId(external.id)}["${escapeMermaidLabel(external.name)}"]`);
  }

  const unique = uniqueEdges(graph.edges, (edge) => `${edge.from}->${edge.to}`);
  const capped = capEdges(unique, MAX_MERMAID_EDGES);
  for (const edge of capped.kept) {
    const label = edge.contract ?? edge.kind;
    lines.push(`  ${mermaidId(edge.from)} -->|"${escapeMermaidLabel(label)}"| ${mermaidId(edge.to)}`);
  }
  return diagramResult(lines, capped.kept.length, capped.omitted);
}

export function renderServiceNeighborhood(graph: AtlasGraph, serviceId: string): MermaidDiagram {
  const related = graph.edges.filter((edge) => edge.from === serviceId || edge.to === serviceId);
  const unique = uniqueEdges(related, (edge) => `${edge.from}->${edge.to}:${edge.kind}`);
  const nodeIds = new Set<string>([serviceId]);
  for (const edge of unique) {
    nodeIds.add(edge.from);
    nodeIds.add(edge.to);
  }
  const lines = ["flowchart LR"];
  for (const id of [...nodeIds].sort()) {
    lines.push(`  ${mermaidId(id)}["${escapeMermaidLabel(nodeName(graph, id))}"]`);
  }
  const capped = capEdges(unique, MAX_MERMAID_EDGES);
  for (const edge of capped.kept) {
    lines.push(`  ${mermaidId(edge.from)} -->|${escapeMermaidLabel(edge.kind)}| ${mermaidId(edge.to)}`);
  }
  return diagramResult(lines, capped.kept.length, capped.omitted);
}

export function mermaidTruncationNote(diagram: MermaidDiagram, detailsPath: string): string {
  if (!diagram.truncated) {
    return "";
  }
  return `\n> Diagram truncated to ${diagram.renderedEdges} edges (omitted ${diagram.omittedEdges}). See [${detailsPath}](${detailsPath}) and [atlas-graph.json](atlas-graph.json) for the full graph.\n`;
}

function uniqueEdges(edges: Edge[], keyOf: (edge: Edge) => string): Edge[] {
  const seen = new Set<string>();
  const unique: Edge[] = [];
  for (const edge of edges) {
    const key = keyOf(edge);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(edge);
  }
  return unique;
}

function capEdges(edges: Edge[], limit: number): { kept: Edge[]; omitted: number } {
  if (edges.length <= limit) {
    return { kept: edges, omitted: 0 };
  }
  return { kept: edges.slice(0, limit), omitted: edges.length - limit };
}

function diagramResult(lines: string[], renderedEdges: number, omittedEdges: number): MermaidDiagram {
  return {
    source: lines.join("\n"),
    truncated: omittedEdges > 0,
    omittedEdges,
    renderedEdges,
  };
}
