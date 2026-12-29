import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { EXPLORER_CSS } from "./explorer-css.js";
import { EXPLORER_JS } from "./explorer-js.js";
import type { ExportSource } from "./load.js";
import { escapeHtmlText, escapeInlineScript, serializeForHtml } from "./serialize.js";

export interface AtlasHtmlPayload {
  graph: ExportSource["graph"];
  driftMarkdown: string | null;
  serviceDocs: ExportSource["serviceDocs"];
}

export function renderAtlasHtml(source: ExportSource): string {
  const payload: AtlasHtmlPayload = {
    graph: source.graph,
    driftMarkdown: source.driftMarkdown,
    serviceDocs: source.serviceDocs,
  };
  const firm = source.graph.firm || "RepoAtlas";
  const title = `${firm} · Atlas Explorer`;
  const json = serializeForHtml(payload);
  const tooLarge = source.graph.warnings.find((item) => item.code === "graph-too-large");
  const css = escapeInlineScript(EXPLORER_CSS);
  const js = escapeInlineScript(EXPLORER_JS);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtmlText(title)}</title>
  <style>${css}</style>
</head>
<body>
  <div class="app">
    <header class="topbar">
      <div class="brand">
        <h1 id="firm-name">${escapeHtmlText(firm)}</h1>
        <p id="firm-meta">Atlas Explorer</p>
      </div>
      <div class="top-actions">
        <button class="ghost" id="theme-toggle" type="button">Light theme</button>
      </div>
    </header>
    <nav class="tabs" aria-label="Atlas views">
      <button class="tab" type="button" data-tab="graph" aria-selected="true">Graph</button>
      <button class="tab" type="button" data-tab="contracts" aria-selected="false">Contracts</button>
      <button class="tab" type="button" data-tab="onboarding" aria-selected="false">Onboarding</button>
      <button class="tab" type="button" data-tab="drift" id="tab-drift" aria-selected="false">Drift</button>
    </nav>
    <div class="banner" id="size-banner"${tooLarge ? "" : " hidden"}>${tooLarge ? escapeHtmlText(tooLarge.message) : ""}</div>
    <section class="view active" id="view-graph">
      <div class="graph-pane">
        <div class="toolbar">
          <input id="graph-search" type="search" placeholder="Search nodes" aria-label="Search nodes">
          <button class="ghost" type="button" id="fit-graph">Fit</button>
          <button class="chip" type="button" data-kind="service" aria-pressed="true">Services</button>
          <button class="chip" type="button" data-kind="datastore" aria-pressed="true">Datastores</button>
          <button class="chip" type="button" data-kind="queue" aria-pressed="true">Queues</button>
          <button class="chip" type="button" data-kind="external" aria-pressed="true">Externals</button>
          <button class="chip" type="button" data-protocol="http" aria-pressed="true">HTTP</button>
          <button class="chip" type="button" data-protocol="grpc" aria-pressed="true">gRPC</button>
          <button class="chip" type="button" data-protocol="graphql" aria-pressed="true">GraphQL</button>
          <button class="chip" type="button" data-protocol="queue" aria-pressed="true">Queue</button>
          <button class="chip" type="button" data-protocol="db" aria-pressed="true">DB</button>
          <button class="chip" type="button" data-protocol="infra" aria-pressed="true">Infra</button>
        </div>
        <div class="canvas-wrap">
          <svg class="graph" id="graph-svg" role="img" aria-label="Architecture graph"></svg>
          <div class="legend">
            <span><i class="swatch" style="background:var(--service)"></i>Service</span>
            <span><i class="swatch" style="background:var(--datastore)"></i>Datastore</span>
            <span><i class="swatch" style="background:var(--queue)"></i>Queue</span>
            <span><i class="swatch" style="background:var(--external)"></i>External</span>
            <span><i class="swatch" style="background:var(--upstream)"></i>Upstream</span>
            <span><i class="swatch" style="background:var(--downstream)"></i>Downstream</span>
          </div>
        </div>
      </div>
      <aside class="side-pane" id="inspector"></aside>
    </section>
    <section class="view panel" id="view-contracts">
      <h2>Shared contracts</h2>
      <div class="toolbar">
        <input id="contract-search" type="search" placeholder="Filter contracts" aria-label="Filter contracts">
        <select id="contract-protocol" aria-label="Filter by protocol">
          <option value="all">All protocols</option>
          <option value="http">HTTP</option>
          <option value="grpc">gRPC</option>
          <option value="graphql">GraphQL</option>
          <option value="queue">Queue</option>
          <option value="db">Datastore</option>
          <option value="infra">Infra</option>
        </select>
      </div>
      <div class="table-wrap" id="contracts-table"></div>
    </section>
    <section class="view panel" id="view-onboarding">
      <h2>Onboarding</h2>
      <div class="toolbar">
        <select id="onboarding-service" aria-label="Choose a service"></select>
      </div>
      <div class="markdown" id="onboarding-guide"></div>
    </section>
    <section class="view panel" id="view-drift">
      <h2>Architecture drift</h2>
      <div class="markdown" id="drift-body"></div>
    </section>
  </div>
  <script type="application/json" id="atlas-payload">${json}</script>
  <script>${js}</script>
</body>
</html>
`;
}

export async function writeAtlasHtml(source: ExportSource, outFile: string): Promise<void> {
  const abs = path.resolve(outFile);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, renderAtlasHtml(source), "utf8");
}
