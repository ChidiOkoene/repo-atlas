import type { AtlasGraph } from "../domain/types.js";
import { mermaidId } from "../domain/ids.js";
import { nodeName } from "../graph/build.js";
import { escapeMermaidLabel } from "../util/escape.js";

export function renderSystemContext(graph: AtlasGraph): string {
  const gateway = graph.services.find((service) => service.name === "gateway") ?? graph.services[0];
  const lines = ["flowchart LR"];
  if (gateway) {
    lines.push(`  user["Engineer / Client"] --> ${mermaidId(gateway.id)}`);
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

  const seen = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.kind === "depends-on") {
      continue;
    }
    const key = `${edge.from}->${edge.to}:${edge.kind}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    lines.push(`  ${mermaidId(edge.from)} -->|${escapeMermaidLabel(edge.kind)}| ${mermaidId(edge.to)}`);
  }

  return lines.join("\n");
}

export function renderContainerDiagram(graph: AtlasGraph): string {
  const lines = ["flowchart TB", `  subgraph firm["${escapeMermaidLabel(graph.firm)}"]`];
  for (const service of graph.services) {
    const ports = service.ports.length > 0 ? ` :${service.ports.join(",")}` : "";
    lines.push(`    ${mermaidId(service.id)}["${escapeMermaidLabel(`${service.name}${ports}`)}"]`);
  }
  for (const datastore of graph.datastores) {
    lines.push(`    ${mermaidId(datastore.id)}[("${escapeMermaidLabel(`${datastore.name} / ${datastore.datastoreKind}`)}")]`);
  }
  for (const queue of graph.queues) {
    lines.push(`    ${mermaidId(queue.id)}{{"${escapeMermaidLabel(queue.name)}"}}`);
  }
  lines.push("  end");

  for (const external of graph.externals) {
    lines.push(`  ${mermaidId(external.id)}["${escapeMermaidLabel(external.name)}"]`);
  }

  const seen = new Set<string>();
  for (const edge of graph.edges) {
    const key = `${edge.from}->${edge.to}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const label = edge.contract ?? edge.kind;
    lines.push(`  ${mermaidId(edge.from)} -->|"${escapeMermaidLabel(label)}"| ${mermaidId(edge.to)}`);
  }
  return lines.join("\n");
}

export function renderServiceNeighborhood(graph: AtlasGraph, serviceId: string): string {
  const related = graph.edges.filter((edge) => edge.from === serviceId || edge.to === serviceId);
  const nodeIds = new Set<string>([serviceId]);
  for (const edge of related) {
    nodeIds.add(edge.from);
    nodeIds.add(edge.to);
  }
  const lines = ["flowchart LR"];
  for (const id of [...nodeIds].sort()) {
    lines.push(`  ${mermaidId(id)}["${escapeMermaidLabel(nodeName(graph, id))}"]`);
  }
  for (const edge of related) {
    lines.push(`  ${mermaidId(edge.from)} -->|${escapeMermaidLabel(edge.kind)}| ${mermaidId(edge.to)}`);
  }
  return lines.join("\n");
}
