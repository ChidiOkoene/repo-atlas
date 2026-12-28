export const EXPLORER_CSS = `
:root {
  color-scheme: dark;
  --bg: #0e1116;
  --bg-elev: #161b22;
  --bg-soft: #1c2330;
  --line: #2b3444;
  --text: #e8edf5;
  --muted: #93a0b5;
  --accent: #3ecfbf;
  --accent-2: #7aa2ff;
  --warn: #f0b429;
  --danger: #f07178;
  --upstream: #7aa2ff;
  --downstream: #f0b429;
  --selected: #3ecfbf;
  --service: #3ecfbf;
  --datastore: #c792ea;
  --queue: #82aaff;
  --external: #f78c6c;
  --shadow: 0 10px 30px rgba(0, 0, 0, 0.28);
  --radius: 12px;
  --font: "Segoe UI", "Helvetica Neue", ui-sans-serif, system-ui, sans-serif;
  --mono: "SFMono-Regular", ui-monospace, Menlo, Consolas, monospace;
}
[data-theme="light"] {
  color-scheme: light;
  --bg: #f4f6f8;
  --bg-elev: #ffffff;
  --bg-soft: #eef2f6;
  --line: #d5dde8;
  --text: #17202b;
  --muted: #5b6778;
  --accent: #0f8f82;
  --accent-2: #2f5fd0;
  --warn: #b58100;
  --danger: #c2414b;
  --upstream: #2f5fd0;
  --downstream: #b58100;
  --selected: #0f8f82;
  --shadow: 0 10px 24px rgba(23, 32, 43, 0.08);
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; overflow: hidden; background: var(--bg); color: var(--text); font-family: var(--font); }
button, input, select { font: inherit; color: inherit; }
button { cursor: pointer; }
.app { height: 100%; display: flex; flex-direction: column; }
.topbar {
  display: flex; align-items: center; justify-content: space-between; gap: 16px;
  padding: 14px 20px; border-bottom: 1px solid var(--line); background: var(--bg-elev);
}
.brand { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.brand h1 { margin: 0; font-size: 16px; letter-spacing: 0.02em; }
.brand p { margin: 0; color: var(--muted); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.top-actions { display: flex; gap: 8px; align-items: center; }
.ghost, .chip, .tab {
  border: 1px solid var(--line); background: var(--bg-soft); border-radius: 999px; padding: 6px 10px;
}
.ghost:hover, .chip:hover, .tab:hover { border-color: var(--accent); }
.tabs { display: flex; gap: 8px; padding: 10px 20px; border-bottom: 1px solid var(--line); background: var(--bg); overflow-x: auto; }
.tab[aria-selected="true"] { background: var(--accent); color: #06221f; border-color: transparent; font-weight: 650; }
[data-theme="light"] .tab[aria-selected="true"] { color: #ffffff; }
.banner {
  margin: 12px 20px 0; padding: 10px 12px; border: 1px solid var(--warn); border-radius: 10px;
  background: color-mix(in srgb, var(--warn) 12%, var(--bg-elev)); color: var(--text); font-size: 13px;
}
.view { display: none; min-height: 0; overflow: hidden; }
.view.active { display: block; flex: 1; min-height: 0; }
#view-graph.active { display: grid; grid-template-columns: minmax(0, 1fr) 340px; }
.graph-pane { min-height: 0; display: grid; grid-template-rows: auto minmax(0, 1fr); }
.side-pane, .panel { min-height: 0; }
.toolbar {
  display: flex; flex-wrap: wrap; gap: 8px; align-items: center;
  padding: 12px 16px; border-bottom: 1px solid var(--line);
}
.toolbar input, .panel input, .panel select {
  background: var(--bg-soft); border: 1px solid var(--line); border-radius: 8px; padding: 7px 10px; min-width: 148px;
}
.chip[aria-pressed="true"] { background: color-mix(in srgb, var(--accent) 22%, var(--bg-soft)); border-color: var(--accent); }
.canvas-wrap { position: relative; min-height: 0; height: 100%; background:
  radial-gradient(circle at 1px 1px, color-mix(in srgb, var(--line) 80%, transparent) 1px, transparent 0) 0 0 / 22px 22px;
}
svg.graph { width: 100%; height: 100%; display: block; touch-action: none; }
.legend { position: absolute; left: 12px; bottom: 12px; display: flex; gap: 8px; flex-wrap: wrap; }
.legend span, .badge {
  display: inline-flex; align-items: center; gap: 6px; font-size: 11px; padding: 4px 8px;
  border-radius: 999px; background: var(--bg-elev); border: 1px solid var(--line);
}
.swatch { width: 8px; height: 8px; border-radius: 50%; }
.side-pane { border-left: 1px solid var(--line); background: var(--bg-elev); overflow: auto; }
.side-pane h2, .panel h2 { margin: 0 0 8px; font-size: 15px; }
.side-pane section, .panel section { padding: 16px; border-bottom: 1px solid var(--line); }
.muted { color: var(--muted); }
.kv { display: grid; grid-template-columns: 110px 1fr; gap: 6px 10px; font-size: 13px; }
.kv dt { color: var(--muted); }
.kv dd { margin: 0; overflow-wrap: anywhere; }
.list { margin: 0; padding-left: 18px; font-size: 13px; }
.list li { margin: 4px 0; overflow-wrap: anywhere; }
.panel { padding: 16px 20px 28px; overflow: auto; height: 100%; }
.panel h2 { margin-bottom: 12px; }
.table-wrap { overflow: auto; border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg-elev); }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { color: var(--muted); font-weight: 600; background: var(--bg-soft); position: sticky; top: 0; }
.markdown { line-height: 1.55; font-size: 14px; }
.markdown h1, .markdown h2, .markdown h3 { line-height: 1.25; }
.markdown pre, .markdown code { font-family: var(--mono); }
.markdown pre { background: var(--bg-soft); border: 1px solid var(--line); border-radius: 10px; padding: 12px; overflow: auto; }
.markdown code { background: var(--bg-soft); padding: 1px 5px; border-radius: 5px; }
.markdown pre code { background: transparent; padding: 0; }
.markdown a { color: var(--accent-2); }
.node-label { font-size: 12px; fill: var(--text); pointer-events: none; }
.node-kind { font-size: 9px; fill: var(--muted); pointer-events: none; letter-spacing: 0.04em; text-transform: uppercase; }
.edge-label { font-size: 10px; fill: var(--muted); pointer-events: none; }
.empty { color: var(--muted); padding: 24px 4px; }
@media (max-width: 980px) {
  html, body { overflow: auto; }
  .app { height: auto; min-height: 100%; }
  #view-graph.active { grid-template-columns: 1fr; }
  .side-pane { border-left: 0; border-top: 1px solid var(--line); max-height: 42vh; }
  .canvas-wrap { height: 52vh; }
}
`;
