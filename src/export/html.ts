import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { elkGzipBase64, explorerCss, explorerFontCss, explorerJs } from "./assets.js";
import { TECH_ICON_PATHS } from "./tech-icons.js";
import type { ExportSource } from "./load.js";
import { escapeHtmlText, escapeInlineScript, serializeForHtml } from "./serialize.js";

export interface AtlasHtmlPayload {
  graph: ExportSource["graph"];
  driftMarkdown: string | null;
  serviceDocs: ExportSource["serviceDocs"];
  icons: Record<string, string>;
}

const ELK_LOADER = `(function(){
  function done(){ window.dispatchEvent(new Event("elk-ready")); }
  function fail(err){ window.__ATLAS_ELK_ERROR = String(err && err.message ? err.message : err); done(); }
  try {
    var node = document.getElementById("elk-gz");
    var b64 = node ? (node.textContent || "").trim() : "";
    if (!b64 || typeof DecompressionStream !== "function") { fail("ELK unavailable"); return; }
    var raw = atob(b64);
    var bytes = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text().then(function(src){
      var script = document.createElement("script");
      script.textContent = src;
      document.body.appendChild(script);
      done();
    }).catch(fail);
  } catch (err) { fail(err); }
})();`;

export function renderAtlasHtml(source: ExportSource): string {
  const payload: AtlasHtmlPayload = {
    graph: source.graph,
    driftMarkdown: source.driftMarkdown,
    serviceDocs: source.serviceDocs,
    icons: TECH_ICON_PATHS,
  };
  const firm = source.graph.firm || "RepoAtlas";
  const title = `${firm} · Atlas Explorer`;
  const json = serializeForHtml(payload);
  const tooLarge = source.graph.warnings.find((item) => item.code === "graph-too-large");
  const css = escapeInlineScript(`${explorerFontCss()}\n${explorerCss()}`);
  const js = escapeInlineScript(explorerJs());
  const elkLoader = escapeInlineScript(ELK_LOADER);
  const elkPayload = elkGzipBase64();

  return `<!DOCTYPE html>
<!--
  Atlas Explorer embeds elkjs 0.12.2, Copyright Eclipse contributors.
  elkjs is licensed under the Eclipse Public License 2.0.
  Corresponding source: https://github.com/kieler/elkjs/releases/tag/0.12.2
  Written offer: for three years after this file is distributed, its distributor
  will provide the corresponding elkjs source on request.
-->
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
        <div class="mark" aria-hidden="true">RA</div>
        <div>
          <h1 id="firm-name">${escapeHtmlText(firm)}</h1>
          <p id="firm-meta">Atlas Explorer</p>
        </div>
      </div>
      <div class="top-actions">
        <button class="ghost" id="export-svg" type="button">Export SVG</button>
        <button class="ghost" id="export-png" type="button">Export PNG</button>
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
          <span class="sep" aria-hidden="true"></span>
          <button class="chip" type="button" data-kind="service" aria-pressed="true">Services</button>
          <button class="chip" type="button" data-kind="datastore" aria-pressed="true">Datastores</button>
          <button class="chip" type="button" data-kind="queue" aria-pressed="true">Queues</button>
          <button class="chip" type="button" data-kind="external" aria-pressed="true">Externals</button>
          <span class="sep" aria-hidden="true"></span>
          <button class="chip" type="button" data-layer="external" aria-pressed="true">External</button>
          <button class="chip" type="button" data-layer="serving" aria-pressed="true">Serving</button>
          <button class="chip" type="button" data-layer="processing" aria-pressed="true">Processing</button>
          <button class="chip" type="button" data-layer="ingestion" aria-pressed="true">Ingestion</button>
          <button class="chip" type="button" data-layer="storage" aria-pressed="true">Storage</button>
          <span class="sep" aria-hidden="true"></span>
          <button class="chip" type="button" data-protocol="http" aria-pressed="true">HTTP</button>
          <button class="chip" type="button" data-protocol="grpc" aria-pressed="true">gRPC</button>
          <button class="chip" type="button" data-protocol="graphql" aria-pressed="true">GraphQL</button>
          <button class="chip" type="button" data-protocol="queue" aria-pressed="true">Queue</button>
          <button class="chip" type="button" data-protocol="db" aria-pressed="true">DB</button>
          <button class="chip" type="button" data-protocol="infra" aria-pressed="true">Infra</button>
          <span class="sep" aria-hidden="true"></span>
          <button class="chip" type="button" data-edge-kind="http" aria-pressed="true">http</button>
          <button class="chip" type="button" data-edge-kind="data-read" aria-pressed="true">data-read</button>
          <button class="chip" type="button" data-edge-kind="data-write" aria-pressed="true">data-write</button>
          <button class="chip" type="button" data-edge-kind="db-access" aria-pressed="true">db-access</button>
          <button class="chip" type="button" data-edge-kind="queue-publish" aria-pressed="true">queue-publish</button>
          <button class="chip" type="button" data-edge-kind="queue-subscribe" aria-pressed="true">queue-subscribe</button>
          <label class="muted" for="inferred-filter">Inferred</label>
          <select id="inferred-filter" aria-label="Filter inferred edges">
            <option value="all">All edges</option>
            <option value="hide">Hide inferred</option>
            <option value="only">Only inferred</option>
          </select>
        </div>
        <div class="canvas-wrap">
          <svg class="graph" id="graph-svg" role="img" aria-label="Architecture graph"></svg>
          <div class="layout-status" id="layout-status" hidden>Laying out graph…</div>
          <div class="empty-canvas" id="empty-canvas" hidden>No nodes match the current filters.</div>
          <div class="legend" id="legend">
            <span><i class="swatch" style="background:var(--service)"></i>Service</span>
            <span><i class="swatch cyl" style="background:var(--datastore)"></i>Datastore</span>
            <span><i class="swatch pipe" style="background:var(--queue)"></i>Queue</span>
            <span><i class="swatch cloud" style="color:var(--external)"></i>External</span>
            <span><i class="edge-swatch"></i>HTTP / RPC</span>
            <span><i class="edge-swatch read"></i>Data read</span>
            <span><i class="edge-swatch write"></i>Data write</span>
            <span><i class="edge-swatch db"></i>DB access</span>
            <span><i class="edge-swatch queue"></i>Queue</span>
            <span><i class="edge-swatch inferred"></i>Inferred</span>
            <span><i class="swatch" style="background:var(--upstream)"></i>Upstream</span>
            <span><i class="swatch" style="background:var(--downstream)"></i>Downstream</span>
          </div>
          <div class="minimap" aria-hidden="true"><svg id="minimap-svg"></svg></div>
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
  <script type="text/plain" id="elk-gz">${elkPayload}</script>
  <script>${elkLoader}</script>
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
