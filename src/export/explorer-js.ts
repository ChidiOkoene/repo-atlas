export const EXPLORER_JS = `
(function () {
  "use strict";

  var NODE_CAP = 150;
  var EDGE_CAP = 450;
  var NODE_W = 156;
  var NODE_H = 54;

  var payloadEl = document.getElementById("atlas-payload");
  var payload = JSON.parse(payloadEl ? payloadEl.textContent || "{}" : "{}");
  var graph = payload.graph || { services: [], datastores: [], queues: [], externals: [], edges: [], firm: "RepoAtlas" };
  var serviceDocs = payload.serviceDocs || {};
  var driftMarkdown = payload.driftMarkdown || null;

  var state = {
    tab: "graph",
    query: "",
    kinds: { service: true, datastore: true, queue: true, external: true },
    protocols: { http: true, grpc: true, graphql: true, queue: true, db: true, infra: true },
    selectedId: null,
    panX: 40,
    panY: 40,
    scale: 1,
    dragging: false,
    lastX: 0,
    lastY: 0,
    needsFit: true
  };

  var nodes = collectNodes(graph);
  var nodeById = {};
  nodes.forEach(function (node) { nodeById[node.id] = node; });
  var oversized = nodes.length > NODE_CAP || (graph.edges || []).length > EDGE_CAP;

  function collectNodes(g) {
    var list = [];
    (g.services || []).forEach(function (item) {
      list.push({ id: item.id, kind: "service", name: item.name, layer: item.layer || "processing", raw: item });
    });
    (g.datastores || []).forEach(function (item) {
      list.push({ id: item.id, kind: "datastore", name: item.name, layer: item.layer || "storage", raw: item });
    });
    (g.queues || []).forEach(function (item) {
      list.push({ id: item.id, kind: "queue", name: item.name, layer: item.layer || "storage", raw: item });
    });
    (g.externals || []).forEach(function (item) {
      list.push({ id: item.id, kind: "external", name: item.name, layer: "serving", raw: item });
    });
    list.sort(function (a, b) {
      if (a.kind !== b.kind) return kindOrder(a.kind) - kindOrder(b.kind);
      return a.name.localeCompare(b.name);
    });
    return list;
  }

  function kindOrder(kind) {
    if (kind === "external") return 0;
    if (kind === "service") return 1;
    if (kind === "queue") return 2;
    if (kind === "datastore") return 3;
    return 4;
  }

  function protocolOf(edge) {
    if (edge.kind === "grpc") return "grpc";
    if (edge.kind === "http" || edge.kind === "http-call") return isGraphqlEdge(edge) ? "graphql" : "http";
    if (edge.kind === "queue-publish" || edge.kind === "queue-subscribe") return "queue";
    if (edge.kind === "db-access" || edge.kind === "data-read" || edge.kind === "data-write") return "db";
    return "infra";
  }

  function isGraphqlEdge(edge) {
    var contract = String(edge.contract || "").toLowerCase();
    if (contract.indexOf("graphql") !== -1) return true;
    if (/^(query|mutation|subscription)\\b/.test(contract)) return true;
    var target = nodeById[edge.to];
    if (!target || target.kind !== "service") return false;
    return (target.raw.endpoints || []).some(function (endpoint) {
      if (endpoint.protocol !== "graphql") return false;
      var path = String(endpoint.path || "").toLowerCase();
      return path.length > 0 && contract.indexOf(path) !== -1;
    });
  }

  function protocolLabel(protocol) {
    if (protocol === "http") return "HTTP";
    if (protocol === "grpc") return "gRPC";
    if (protocol === "graphql") return "GraphQL";
    if (protocol === "queue") return "Queue";
    if (protocol === "db") return "DB";
    if (protocol === "infra") return "Infra";
    return protocol || "";
  }

  function formatCount(value) {
    return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  function edgeResourceSummary(edge) {
    var count = edge.resourceCount || (edge.resources && edge.resources.length) || (edge.resource ? 1 : 0);
    if (!count) return "";
    var shown = (edge.resources && edge.resources.length) || edge.resourcesShown || (edge.resource ? 1 : 0);
    var verb = edge.kind === "data-write" ? "writes" : "reads";
    if (count > shown && shown > 0) return verb + " " + formatCount(count) + " tables, showing " + shown;
    return verb + " " + formatCount(count) + (count === 1 ? " table" : " tables");
  }

  function edgeEvidenceSummary(edge) {
    var shown = (edge.evidence || []).map(function (item) { return item.file + ":" + item.line; }).join(", ");
    var count = edge.evidenceCount || (edge.evidence || []).length;
    if (count > (edge.evidence || []).length) {
      return (shown || "—") + " (" + formatCount(count) + " evidence items, showing " + (edge.evidence || []).length + ")";
    }
    return shown;
  }

  function edgeTooltip(edge) {
    var parts = [edge.kind || edge.protocol || "edge"];
    var resources = edgeResourceSummary(edge);
    if (resources) parts.push(resources);
    var evidenceCount = edge.evidenceCount || 0;
    if (evidenceCount) parts.push(formatCount(evidenceCount) + " evidence items");
    return parts.join(" · ");
  }

  function formatEndpoint(endpoint) {
    if (endpoint.protocol === "grpc") return "gRPC " + (endpoint.path || endpoint.operationId || endpoint.id);
    if (endpoint.protocol === "graphql") {
      return ("GraphQL " + (endpoint.method || "QUERY") + " " + (endpoint.path || endpoint.id)).trim();
    }
    return ((endpoint.method || endpoint.protocol || "HTTP") + " " + (endpoint.path || endpoint.id)).trim();
  }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        var value = attrs[key];
        if (value == null) return;
        if (key === "className") node.className = value;
        else if (key === "text") node.textContent = value;
        else if (key.slice(0, 2) === "on" && typeof value === "function") node.addEventListener(key.slice(2).toLowerCase(), value);
        else node.setAttribute(key, String(value));
      });
    }
    (children || []).forEach(function (child) {
      if (child == null) return;
      node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    });
    return node;
  }

  function svgEl(tag, attrs) {
    var node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        if (attrs[key] == null) return;
        node.setAttribute(key, String(attrs[key]));
      });
    }
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function setText(node, value) {
    node.textContent = value == null ? "" : String(value);
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    try { localStorage.setItem("repo-atlas-theme", theme); } catch (err) {}
    var toggle = document.getElementById("theme-toggle");
    if (toggle) toggle.textContent = theme === "light" ? "Dark theme" : "Light theme";
  }

  function initTheme() {
    var stored = null;
    try { stored = localStorage.getItem("repo-atlas-theme"); } catch (err) {}
    var theme = stored || (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
    applyTheme(theme);
  }

  function visibleNodes() {
    var query = state.query.trim().toLowerCase();
    var filtered = nodes.filter(function (node) {
      if (!state.kinds[node.kind]) return false;
      if (!query) return true;
      return node.name.toLowerCase().indexOf(query) !== -1 || node.id.toLowerCase().indexOf(query) !== -1;
    });
    if (!oversized || query) return filtered.slice(0, Math.max(NODE_CAP, filtered.length > NODE_CAP && query ? filtered.length : NODE_CAP));
    var services = filtered.filter(function (node) { return node.kind === "service"; });
    if (services.length > 0 && services.length <= NODE_CAP) return services;
    return filtered.slice(0, NODE_CAP);
  }

  function collapseEdges(edges) {
    var map = {};
    var order = [];
    edges.forEach(function (edge) {
      var key = edge.from + "|" + edge.to;
      var protocol = protocolOf(edge);
      if (!map[key]) {
        map[key] = { from: edge.from, to: edge.to, kind: edge.kind, protocol: protocol, protocols: [protocol], count: 0, resourceCount: 0, evidenceCount: 0, resourcesShown: 0 };
        order.push(key);
      } else if (map[key].protocols.indexOf(protocol) === -1) {
        map[key].protocols.push(protocol);
      }
      map[key].count += 1;
      map[key].resourceCount += edge.resourceCount || (edge.resource ? 1 : 0);
      map[key].evidenceCount += edge.evidenceCount || ((edge.evidence || []).length);
      map[key].resourcesShown += (edge.resources && edge.resources.length) || (edge.resource ? 1 : 0);
    });
    return order.map(function (key) { return map[key]; });
  }

  function visibleEdges(visible) {
    var ids = {};
    visible.forEach(function (node) { ids[node.id] = true; });
    var edges = (graph.edges || []).filter(function (edge) {
      return ids[edge.from] && ids[edge.to] && state.protocols[protocolOf(edge)];
    });
    if (edges.length > EDGE_CAP) return edges.slice(0, EDGE_CAP);
    return edges;
  }

  function layerOrder(layer) {
    if (layer === "ingestion") return 0;
    if (layer === "processing") return 1;
    if (layer === "storage") return 2;
    if (layer === "serving") return 3;
    return 1;
  }

  function layout(visible) {
    var positions = {};
    var rows = {};
    visible.forEach(function (node) {
      var rank = layerOrder(node.layer);
      if (!rows[rank]) rows[rank] = [];
      rows[rank].push(node);
    });
    Object.keys(rows).forEach(function (key) {
      rows[key].sort(function (a, b) {
        if (a.kind !== b.kind) return kindOrder(a.kind) - kindOrder(b.kind);
        return a.name.localeCompare(b.name);
      });
    });
    for (var rank = 0; rank <= 3; rank += 1) {
      var group = rows[rank] || [];
      group.forEach(function (node, index) {
        positions[node.id] = {
          x: 24 + index * (NODE_W + 64),
          y: 36 + rank * (NODE_H + 88)
        };
      });
    }
    return positions;
  }

  function assignRanks(visible) {
    var ids = {};
    visible.forEach(function (node) { ids[node.id] = node; });
    var rank = {};
    visible.forEach(function (node) { rank[node.id] = 0; });
    var edges = visibleEdges(visible);
    var serviceEdges = edges.filter(function (edge) {
      return ids[edge.from] && ids[edge.to] && ids[edge.from].kind === "service" && ids[edge.to].kind === "service" && protocolOf(edge) !== "infra";
    });
    var limit = Math.max(visible.length, 1);
    for (var iter = 0; iter < limit; iter += 1) {
      serviceEdges.forEach(function (edge) {
        var next = Math.min(limit, (rank[edge.from] || 0) + 1);
        if (next > (rank[edge.to] || 0)) rank[edge.to] = next;
      });
    }
    visible.forEach(function (node) {
      if (node.kind === "service") return;
      var neighborRanks = [];
      edges.forEach(function (edge) {
        if (edge.from === node.id && ids[edge.to] && ids[edge.to].kind === "service") neighborRanks.push(rank[edge.to] || 0);
        if (edge.to === node.id && ids[edge.from] && ids[edge.from].kind === "service") neighborRanks.push(rank[edge.from] || 0);
      });
      var base = neighborRanks.length ? Math.max.apply(null, neighborRanks) : 0;
      rank[node.id] = Math.min(limit, base + 1);
    });
    visible.forEach(function (node) {
      if (node.kind !== "service") return;
      edges.forEach(function (edge) {
        if (edge.kind === "queue-subscribe" && edge.to === node.id && ids[edge.from]) {
          rank[node.id] = Math.max(rank[node.id] || 0, Math.min(limit, (rank[edge.from] || 0) + 1));
        }
      });
    });
    return rank;
  }

  function fitView(positions, visible) {
    var svg = document.getElementById("graph-svg");
    if (!svg || visible.length === 0) return;
    var rect = svg.getBoundingClientRect();
    var maxX = 0;
    var maxY = 0;
    visible.forEach(function (node) {
      var pos = positions[node.id];
      if (!pos) return;
      maxX = Math.max(maxX, pos.x + NODE_W);
      maxY = Math.max(maxY, pos.y + NODE_H);
    });
    var pad = 28;
    var width = Math.max(rect.width, 320);
    var height = Math.max(rect.height, 240);
    var scaleX = (width - pad * 2) / Math.max(maxX + 24, 1);
    var scaleY = (height - pad * 2) / Math.max(maxY + 24, 1);
    var fit = Math.min(scaleX, scaleY);
    state.scale = Math.max(0.2, Math.min(1.45, fit));
    state.panX = Math.max(pad, (width - (maxX + 24) * state.scale) / 2);
    state.panY = Math.max(pad, (height - (maxY + 24) * state.scale) / 2);
    state.needsFit = false;
  }

  function blastRadius(serviceId) {
    var service = (graph.services || []).filter(function (item) { return item.id === serviceId; })[0];
    if (!service) return null;
    var serviceIds = {};
    (graph.services || []).forEach(function (item) { serviceIds[item.id] = true; });

    function names(ids) {
      return ids.map(function (id) { return nodeById[id] ? nodeById[id].name : id; }).sort();
    }
    function unique(values) {
      var seen = {};
      var out = [];
      values.forEach(function (value) {
        if (!seen[value]) { seen[value] = true; out.push(value); }
      });
      return out;
    }

    var callers = unique((graph.edges || []).filter(function (edge) {
      return edge.to === serviceId && serviceIds[edge.from];
    }).map(function (edge) { return edge.from; }));

    var published = (graph.edges || []).filter(function (edge) {
      return edge.kind === "queue-publish" && edge.from === serviceId;
    });
    var subscribers = unique(published.reduce(function (acc, publish) {
      (graph.edges || []).forEach(function (edge) {
        if (edge.kind === "queue-subscribe" && edge.from === publish.to) acc.push(edge.to);
      });
      return acc;
    }, []));

    var downstream = unique(callers.concat(subscribers));
    var upstream = unique((graph.edges || []).filter(function (edge) {
      return edge.from === serviceId && serviceIds[edge.to];
    }).map(function (edge) { return edge.to; }));

    var visited = {};
    var queue = [serviceId];
    while (queue.length) {
      var current = queue.shift();
      var deps = unique((graph.edges || []).filter(function (edge) {
        return edge.to === current && serviceIds[edge.from];
      }).map(function (edge) { return edge.from; }).concat(
        (graph.edges || []).filter(function (edge) {
          return edge.kind === "queue-publish" && edge.from === current;
        }).reduce(function (acc, publish) {
          (graph.edges || []).forEach(function (edge) {
            if (edge.kind === "queue-subscribe" && edge.from === publish.to) acc.push(edge.to);
          });
          return acc;
        }, [])
      ));
      deps.forEach(function (id) {
        if (!visited[id]) { visited[id] = true; queue.push(id); }
      });
    }
    delete visited[serviceId];

    var datastores = unique((graph.edges || []).filter(function (edge) {
      return edge.from === serviceId && String(edge.to).indexOf("datastore:") === 0;
    }).map(function (edge) { return edge.to; }));
    var queues = unique((graph.edges || []).filter(function (edge) {
      return (edge.from === serviceId && String(edge.to).indexOf("queue:") === 0) ||
        (edge.to === serviceId && String(edge.from).indexOf("queue:") === 0);
    }).map(function (edge) { return String(edge.from).indexOf("queue:") === 0 ? edge.from : edge.to; }));
    var externals = unique((graph.edges || []).filter(function (edge) {
      return edge.from === serviceId && String(edge.to).indexOf("external:") === 0;
    }).map(function (edge) { return edge.to; }));
    var consumed = unique((graph.edges || []).filter(function (edge) {
      return edge.from === serviceId && edge.contract;
    }).map(function (edge) { return edge.contract; }));
    var evidence = unique((graph.edges || []).filter(function (edge) {
      return edge.from === serviceId || edge.to === serviceId;
    }).reduce(function (acc, edge) {
      (edge.evidence || []).forEach(function (item) { acc.push(item.file + ":" + item.line); });
      return acc;
    }, []));

    return {
      service: service,
      upstream: upstream,
      downstream: downstream,
      transitive: Object.keys(visited),
      datastores: datastores,
      queues: queues,
      externals: externals,
      consumed: consumed,
      evidence: evidence,
      names: names
    };
  }

  function highlightSets() {
    var selected = state.selectedId;
    var blast = selected ? blastRadius(selected) : null;
    var up = {};
    var down = {};
    if (blast) {
      blast.upstream.forEach(function (id) { up[id] = true; });
      blast.downstream.forEach(function (id) { down[id] = true; });
      blast.transitive.forEach(function (id) { down[id] = true; });
      blast.datastores.concat(blast.queues, blast.externals).forEach(function (id) { up[id] = true; });
    }
    return { selected: selected, up: up, down: down };
  }

  function renderGraph() {
    var svg = document.getElementById("graph-svg");
    if (!svg) return;
    clear(svg);
    var visible = visibleNodes();
    var edges = collapseEdges(visibleEdges(visible));
    var positions = layout(visible);
    if (state.needsFit) fitView(positions, visible);
    var marks = highlightSets();

    var defs = svgEl("defs");
    var marker = svgEl("marker", { id: "arrow", viewBox: "0 0 10 10", refX: "9", refY: "5", markerWidth: "7", markerHeight: "7", orient: "auto-start-reverse" });
    marker.appendChild(svgEl("path", { d: "M 0 0 L 10 5 L 0 10 z", fill: "currentColor" }));
    defs.appendChild(marker);
    svg.appendChild(defs);

    var root = svgEl("g", { transform: "translate(" + state.panX + " " + state.panY + ") scale(" + state.scale + ")" });
    edges.forEach(function (edge) {
      var from = positions[edge.from];
      var to = positions[edge.to];
      if (!from || !to) return;
      var forward = to.x >= from.x;
      var x1 = forward ? from.x + NODE_W : from.x;
      var y1 = from.y + NODE_H / 2;
      var x2 = forward ? to.x : to.x + NODE_W;
      var y2 = to.y + NODE_H / 2;
      var mx = (x1 + x2) / 2;
      var skip = Math.abs(to.x - from.x) > NODE_W + 70;
      var midY = (y1 + y2) / 2 + (skip ? (from.y <= to.y ? 42 : -42) : 0);
      var active = !marks.selected || edge.from === marks.selected || edge.to === marks.selected || marks.up[edge.from] || marks.up[edge.to] || marks.down[edge.from] || marks.down[edge.to];
      var path = svgEl("path", {
        d: skip
          ? "M " + x1 + " " + y1 + " C " + mx + " " + midY + ", " + mx + " " + midY + ", " + x2 + " " + y2
          : "M " + x1 + " " + y1 + " C " + mx + " " + y1 + ", " + mx + " " + y2 + ", " + x2 + " " + y2,
        fill: "none",
        stroke: active ? "var(--accent-2)" : "var(--line)",
        "stroke-width": active && marks.selected ? "2" : "1.25",
        "marker-end": "url(#arrow)",
        opacity: marks.selected && !active ? "0.25" : "0.9"
      });
      var title = svgEl("title");
      title.textContent = edgeTooltip(edge);
      path.appendChild(title);
      root.appendChild(path);
      if (marks.selected && (edge.from === marks.selected || edge.to === marks.selected)) {
        var label = svgEl("text", {
          class: "edge-label",
          x: String(mx),
          y: String(midY - 8),
          "text-anchor": "middle"
        });
        var protocols = (edge.protocols && edge.protocols.length ? edge.protocols : [edge.protocol]).map(protocolLabel).join("/");
        label.textContent = edge.count > 1 ? protocols + " ×" + edge.count : protocols;
        root.appendChild(label);
      }
    });

    visible.forEach(function (node) {
      var pos = positions[node.id];
      if (!pos) return;
      var group = svgEl("g", { transform: "translate(" + pos.x + " " + pos.y + ")", "data-id": node.id, style: "cursor:pointer" });
      var stroke = "var(--line)";
      var fill = "var(--bg-elev)";
      var opacity = "1";
      if (marks.selected) {
        if (node.id === marks.selected) stroke = "var(--selected)";
        else if (marks.down[node.id]) stroke = "var(--downstream)";
        else if (marks.up[node.id]) stroke = "var(--upstream)";
        else opacity = "0.35";
      }
      var rect = svgEl("rect", {
        width: String(NODE_W), height: String(NODE_H), rx: "10",
        fill: fill, stroke: stroke, "stroke-width": node.id === marks.selected ? "2.4" : "1.4", opacity: opacity
      });
      var accent = svgEl("rect", { width: "6", height: String(NODE_H), rx: "3", fill: "var(--" + node.kind + ")", opacity: opacity });
      var kind = svgEl("text", { class: "node-kind", x: "16", y: "18" });
      kind.textContent = node.kind;
      var label = svgEl("text", { class: "node-label", x: "16", y: "36" });
      label.textContent = node.name.length > 20 ? node.name.slice(0, 19) + "…" : node.name;
      group.appendChild(rect);
      group.appendChild(accent);
      group.appendChild(kind);
      group.appendChild(label);
      group.addEventListener("click", function (event) {
        event.stopPropagation();
        state.selectedId = node.id;
        renderGraph();
        renderInspector();
      });
      root.appendChild(group);
    });
    svg.appendChild(root);
  }

  function appendList(parent, items, emptyText) {
    if (!items || items.length === 0) {
      parent.appendChild(el("p", { className: "muted", text: emptyText }));
      return;
    }
    var ul = el("ul", { className: "list" });
    items.forEach(function (item) { ul.appendChild(el("li", { text: item })); });
    parent.appendChild(ul);
  }

  function renderInspector() {
    var pane = document.getElementById("inspector");
    if (!pane) return;
    clear(pane);
    var selected = state.selectedId ? nodeById[state.selectedId] : null;
    if (!selected) {
      pane.appendChild(el("section", null, [
        el("h2", { text: "Service inspector" }),
        el("p", { className: "muted", text: "Select a node to inspect contracts, blast radius, evidence, and the first-week guide." })
      ]));
      return;
    }

    var meta = el("section");
    meta.appendChild(el("h2", { text: selected.name }));
    var dl = el("dl", { className: "kv" });
    function addKv(label, value) {
      dl.appendChild(el("dt", { text: label }));
      dl.appendChild(el("dd", { text: value }));
    }
    addKv("Kind", selected.kind);
    addKv("Id", selected.id);
    if (selected.kind === "service") {
      addKv("Repo path", selected.raw.repoPath || "—");
      addKv("Language", selected.raw.language || "unknown");
      addKv("Ports", (selected.raw.ports || []).join(", ") || "—");
    }
    meta.appendChild(dl);
    pane.appendChild(meta);

    if (selected.kind !== "service") {
      var evidence = el("section");
      evidence.appendChild(el("h2", { text: "Evidence" }));
      appendList(evidence, (selected.raw.evidence || []).map(function (item) { return item.file + ":" + item.line; }), "No evidence extracted");
      pane.appendChild(evidence);
      return;
    }

    var dataEdges = el("section");
    dataEdges.appendChild(el("h2", { text: "Data edges" }));
    appendList(
      dataEdges,
      (graph.edges || []).filter(function (edge) {
        return (edge.from === selected.id || edge.to === selected.id) && (edge.kind === "data-read" || edge.kind === "data-write" || edge.kind === "db-access");
      }).map(function (edge) {
        var summary = edgeResourceSummary(edge);
        var evidence = edge.evidenceCount ? formatCount(edge.evidenceCount) + " evidence items" : "";
        return (nodeById[edge.from] ? nodeById[edge.from].name : edge.from) + " → " + (nodeById[edge.to] ? nodeById[edge.to].name : edge.to) + " (" + edge.kind + (summary ? ", " + summary : "") + (evidence ? ", " + evidence : "") + ")";
      }),
      "None extracted"
    );
    pane.appendChild(dataEdges);

    var blast = blastRadius(selected.id);
    var contracts = el("section");
    contracts.appendChild(el("h2", { text: "Contracts" }));
    contracts.appendChild(el("p", { className: "muted", text: "Exposed" }));
    appendList(contracts, (selected.raw.endpoints || []).map(formatEndpoint), "None extracted");
    contracts.appendChild(el("p", { className: "muted", text: "Consumed" }));
    appendList(contracts, blast ? blast.consumed : [], "None extracted");
    pane.appendChild(contracts);

    var radius = el("section");
    radius.appendChild(el("h2", { text: "Blast radius" }));
    radius.appendChild(el("p", { className: "muted", text: "Upstream" }));
    appendList(radius, blast ? blast.names(blast.upstream) : [], "None");
    radius.appendChild(el("p", { className: "muted", text: "Downstream" }));
    appendList(radius, blast ? blast.names(blast.downstream) : [], "None");
    radius.appendChild(el("p", { className: "muted", text: "Transitive downstream" }));
    appendList(radius, blast ? blast.names(blast.transitive) : [], "None");
    pane.appendChild(radius);

    var ev = el("section");
    ev.appendChild(el("h2", { text: "Evidence" }));
    appendList(ev, blast ? blast.evidence : [], "None");
    pane.appendChild(ev);

    var docs = serviceDocs[selected.id] || {};
    var guide = el("section");
    guide.appendChild(el("h2", { text: "First-week guide" }));
    var md = el("div", { className: "markdown" });
    renderMarkdown(md, docs.firstWeekGuide || docs.readme || "No onboarding guide was found in this vault.");
    guide.appendChild(md);
    pane.appendChild(guide);
  }

  function renderMarkdown(target, source) {
    clear(target);
    var lines = String(source || "").replace(/\\r\\n/g, "\\n").split("\\n");
    var i = 0;
    while (i < lines.length) {
      var line = lines[i];
      if (line.indexOf("\`\`\`") === 0) {
        var fence = [];
        i += 1;
        while (i < lines.length && lines[i].indexOf("\`\`\`") !== 0) {
          fence.push(lines[i]);
          i += 1;
        }
        var pre = el("pre");
        pre.appendChild(el("code", { text: fence.join("\\n") }));
        target.appendChild(pre);
        i += 1;
        continue;
      }
      if (/^### /.test(line)) { target.appendChild(el("h3", { text: line.slice(4) })); i += 1; continue; }
      if (/^## /.test(line)) { target.appendChild(el("h2", { text: line.slice(3) })); i += 1; continue; }
      if (/^# /.test(line)) { target.appendChild(el("h1", { text: line.slice(2) })); i += 1; continue; }
      if (/^[-*] /.test(line)) {
        var ul = el("ul");
        while (i < lines.length && /^[-*] /.test(lines[i])) {
          ul.appendChild(inlineMarkdown(el("li"), lines[i].slice(2)));
          i += 1;
        }
        target.appendChild(ul);
        continue;
      }
      if (/^\\d+\\. /.test(line)) {
        var ol = el("ol");
        while (i < lines.length && /^\\d+\\. /.test(lines[i])) {
          ol.appendChild(inlineMarkdown(el("li"), lines[i].replace(/^\\d+\\. /, "")));
          i += 1;
        }
        target.appendChild(ol);
        continue;
      }
      if (line.trim() === "") { i += 1; continue; }
      var para = [];
      while (i < lines.length && lines[i].trim() !== "" && lines[i].indexOf("\`\`\`") !== 0 && !/^#{1,3} /.test(lines[i]) && !/^[-*] /.test(lines[i]) && !/^\\d+\\. /.test(lines[i])) {
        para.push(lines[i]);
        i += 1;
      }
      var p = el("p");
      para.forEach(function (part, index) {
        if (index > 0) p.appendChild(el("br"));
        inlineMarkdown(p, part);
      });
      target.appendChild(p);
    }
  }

  function inlineMarkdown(node, text) {
    var remaining = String(text);
    var pattern = /(\\*\\*[^*]+\\*\\*|\\\`[^\\\`]+\\\`|\\[[^\\]]+\\]\\([^)]+\\))/;
    while (remaining.length) {
      var match = remaining.match(pattern);
      if (!match || match.index == null) {
        node.appendChild(document.createTextNode(remaining));
        break;
      }
      if (match.index > 0) node.appendChild(document.createTextNode(remaining.slice(0, match.index)));
      var token = match[0];
      if (token.indexOf("**") === 0) node.appendChild(el("strong", { text: token.slice(2, -2) }));
      else if (token.charAt(0) === "\`") node.appendChild(el("code", { text: token.slice(1, -1) }));
      else {
        var link = token.match(/^\\[([^\\]]+)\\]\\(([^)]+)\\)$/);
        var label = link ? link[1] : token;
        var href = link ? link[2] : "";
        if (/^(https?:|javascript:|data:)/i.test(href)) node.appendChild(document.createTextNode(label));
        else node.appendChild(el("span", { text: label, title: href }));
      }
      remaining = remaining.slice(match.index + token.length);
    }
    return node;
  }

  function contractRows() {
    var rows = [];
    (graph.services || []).forEach(function (service) {
      (service.endpoints || []).forEach(function (endpoint) {
        rows.push({
          service: service.name,
          direction: "exposes",
          protocol: endpoint.protocol || "http",
          contract: formatEndpoint(endpoint),
          evidence: (endpoint.evidence || []).map(function (item) { return item.file + ":" + item.line; }).join(", ")
        });
      });
    });
    (graph.edges || []).forEach(function (edge) {
      if (!edge.contract && protocolOf(edge) === "infra") return;
      rows.push({
        service: (nodeById[edge.from] ? nodeById[edge.from].name : edge.from) + " → " + (nodeById[edge.to] ? nodeById[edge.to].name : edge.to),
        direction: edge.kind,
        protocol: protocolOf(edge),
        contract: edge.contract || edgeResourceSummary(edge) || protocolLabel(protocolOf(edge)),
        evidence: edgeEvidenceSummary(edge)
      });
    });
    return rows;
  }

  function renderContracts() {
    var host = document.getElementById("contracts-table");
    var query = (document.getElementById("contract-search") || {}).value || "";
    var protocol = (document.getElementById("contract-protocol") || {}).value || "all";
    if (!host) return;
    clear(host);
    var needle = query.trim().toLowerCase();
    var rows = contractRows().filter(function (row) {
      if (protocol !== "all" && row.protocol !== protocol) return false;
      if (!needle) return true;
      return (row.service + " " + row.contract + " " + row.evidence + " " + row.direction).toLowerCase().indexOf(needle) !== -1;
    });
    if (rows.length === 0) {
      host.appendChild(el("p", { className: "empty", text: "No contracts match the current filter." }));
      return;
    }
    var table = el("table");
    var thead = el("thead");
    var hr = el("tr");
    ["Service / edge", "Direction", "Protocol", "Contract", "Evidence"].forEach(function (label) {
      hr.appendChild(el("th", { text: label }));
    });
    thead.appendChild(hr);
    table.appendChild(thead);
    var tbody = el("tbody");
    rows.forEach(function (row) {
      var tr = el("tr");
      [row.service, row.direction === "exposes" ? "exposes" : protocolLabel(protocolOf({ kind: row.direction })), protocolLabel(row.protocol), row.contract, row.evidence || "—"].forEach(function (value) {
        tr.appendChild(el("td", { text: value }));
      });
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    host.appendChild(table);
  }

  function renderOnboarding() {
    var select = document.getElementById("onboarding-service");
    var target = document.getElementById("onboarding-guide");
    if (!select || !target) return;
    if (select.options.length === 0) {
      (graph.services || []).slice().sort(function (a, b) { return a.name.localeCompare(b.name); }).forEach(function (service) {
        var option = el("option", { value: service.id, text: service.name });
        select.appendChild(option);
      });
    }
    var id = select.value || ((graph.services || [])[0] && graph.services[0].id);
    var docs = (id && serviceDocs[id]) || {};
    renderMarkdown(target, docs.firstWeekGuide || docs.readme || "No first-week guide is available for this service.");
  }

  function renderDrift() {
    var target = document.getElementById("drift-body");
    if (!target) return;
    renderMarkdown(target, driftMarkdown || "No DRIFT.md was present in this vault.");
  }

  function setTab(tab) {
    state.tab = tab;
    document.querySelectorAll(".tab").forEach(function (button) {
      button.setAttribute("aria-selected", button.getAttribute("data-tab") === tab ? "true" : "false");
    });
    document.querySelectorAll(".view").forEach(function (view) {
      view.classList.toggle("active", view.id === "view-" + tab);
    });
    if (tab === "graph") {
      state.needsFit = true;
      renderGraph();
    }
    if (tab === "contracts") renderContracts();
    if (tab === "onboarding") renderOnboarding();
    if (tab === "drift") renderDrift();
  }

  function bindCanvas() {
    var svg = document.getElementById("graph-svg");
    if (!svg) return;
    svg.addEventListener("mousedown", function (event) {
      state.dragging = true;
      state.lastX = event.clientX;
      state.lastY = event.clientY;
    });
    window.addEventListener("mouseup", function () { state.dragging = false; });
    window.addEventListener("mousemove", function (event) {
      if (!state.dragging) return;
      state.panX += event.clientX - state.lastX;
      state.panY += event.clientY - state.lastY;
      state.lastX = event.clientX;
      state.lastY = event.clientY;
      renderGraph();
    });
    svg.addEventListener("wheel", function (event) {
      event.preventDefault();
      var next = state.scale * (event.deltaY < 0 ? 1.08 : 0.92);
      state.scale = Math.max(0.2, Math.min(2.8, next));
      renderGraph();
    }, { passive: false });
    svg.addEventListener("click", function () {
      state.selectedId = null;
      renderGraph();
      renderInspector();
    });
    window.addEventListener("resize", function () {
      state.needsFit = true;
      if (state.tab === "graph") renderGraph();
    });
  }

  function bindUi() {
    document.querySelectorAll(".tab").forEach(function (button) {
      button.addEventListener("click", function () { setTab(button.getAttribute("data-tab")); });
    });
    var themeToggle = document.getElementById("theme-toggle");
    if (themeToggle) {
      themeToggle.addEventListener("click", function () {
        var next = document.documentElement.getAttribute("data-theme") === "light" ? "dark" : "light";
        applyTheme(next);
      });
    }
    var fitButton = document.getElementById("fit-graph");
    if (fitButton) {
      fitButton.addEventListener("click", function () {
        state.needsFit = true;
        renderGraph();
      });
    }
    var search = document.getElementById("graph-search");
    if (search) {
      search.addEventListener("input", function () {
        state.query = search.value;
        state.needsFit = true;
        renderGraph();
      });
    }
    document.querySelectorAll("[data-kind]").forEach(function (chip) {
      chip.addEventListener("click", function () {
        var kind = chip.getAttribute("data-kind");
        state.kinds[kind] = !state.kinds[kind];
        chip.setAttribute("aria-pressed", state.kinds[kind] ? "true" : "false");
        state.needsFit = true;
        renderGraph();
      });
    });
    document.querySelectorAll("[data-protocol]").forEach(function (chip) {
      chip.addEventListener("click", function () {
        var protocol = chip.getAttribute("data-protocol");
        state.protocols[protocol] = !state.protocols[protocol];
        chip.setAttribute("aria-pressed", state.protocols[protocol] ? "true" : "false");
        state.needsFit = true;
        renderGraph();
      });
    });
    var contractSearch = document.getElementById("contract-search");
    var contractProtocol = document.getElementById("contract-protocol");
    if (contractSearch) contractSearch.addEventListener("input", renderContracts);
    if (contractProtocol) contractProtocol.addEventListener("change", renderContracts);
    var onboarding = document.getElementById("onboarding-service");
    if (onboarding) onboarding.addEventListener("change", renderOnboarding);
  }

  function boot() {
    initTheme();
    var firm = document.getElementById("firm-name");
    if (firm) setText(firm, graph.firm || "RepoAtlas");
    var meta = document.getElementById("firm-meta");
    if (meta) {
      setText(meta, (graph.services || []).length + " services · " + (graph.edges || []).length + " edges · generated " + (graph.generatedAt || "unknown"));
    }
    var banner = document.getElementById("size-banner");
    if (banner) {
      var tooLarge = (graph.warnings || []).filter(function (item) { return item.code === "graph-too-large"; })[0];
      if (oversized || tooLarge) {
        banner.hidden = false;
        setText(banner, tooLarge ? tooLarge.message : "Large graph detected (" + nodes.length + " nodes, " + (graph.edges || []).length + " edges). The explorer caps the canvas at " + NODE_CAP + " nodes / " + EDGE_CAP + " edges. Use search and filters to focus.");
      } else {
        banner.hidden = true;
      }
    }
    var driftTab = document.getElementById("tab-drift");
    if (driftTab) driftTab.hidden = !driftMarkdown;
    bindUi();
    bindCanvas();
    renderInspector();
    setTab("graph");
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
`;
