(function () {
  "use strict";

  var LAYER_ORDER = ["external", "serving", "processing", "ingestion", "storage"];
  var NODE_SIZE = {
    service: { w: 176, h: 58 },
    datastore: { w: 158, h: 68 },
    queue: { w: 164, h: 56 },
    external: { w: 164, h: 58 }
  };

  var payloadEl = document.getElementById("atlas-payload");
  var payload = JSON.parse(payloadEl ? payloadEl.textContent || "{}" : "{}");
  var graph = payload.graph || { services: [], datastores: [], queues: [], externals: [], edges: [], firm: "RepoAtlas" };
  var serviceDocs = payload.serviceDocs || {};
  var driftMarkdown = payload.driftMarkdown || null;
  var icons = payload.icons || {};

  var state = {
    tab: "graph",
    query: "",
    kinds: { service: true, datastore: true, queue: true, external: true },
    layers: { ingestion: true, processing: true, storage: true, serving: true, external: true },
    protocols: { http: true, grpc: true, graphql: true, queue: true, db: true, infra: true },
    edgeKinds: {
      http: true, grpc: true, "http-call": true, "data-read": true, "data-write": true,
      "db-access": true, "queue-publish": true, "queue-subscribe": true, "depends-on": true,
      "workflow-trigger": true, "manual-override": true
    },
    inferred: "all",
    selectedId: null,
    selectedEdgeId: null,
    panX: 40,
    panY: 40,
    scale: 1,
    dragging: false,
    lastX: 0,
    lastY: 0,
    needsFit: true,
    layout: null,
    layoutKey: "",
    layingOut: false
  };

  var nodes = collectNodes(graph);
  var nodeById = {};
  nodes.forEach(function (node) { nodeById[node.id] = node; });

  function collectNodes(g) {
    var list = [];
    (g.services || []).forEach(function (item) {
      list.push({
        id: item.id, kind: "service", name: item.name,
        layer: item.layer || "processing",
        repo: item.repoPath || item.folderName || item.name,
        raw: item
      });
    });
    (g.datastores || []).forEach(function (item) {
      list.push({
        id: item.id, kind: "datastore", name: item.name,
        layer: item.layer || "storage", repo: null, raw: item
      });
    });
    (g.queues || []).forEach(function (item) {
      list.push({
        id: item.id, kind: "queue", name: item.name,
        layer: item.layer || "storage", repo: null, raw: item
      });
    });
    (g.externals || []).forEach(function (item) {
      list.push({
        id: item.id, kind: "external", name: item.name,
        layer: "external", repo: null, raw: item
      });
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

  function layerOrder(layer) {
    var index = LAYER_ORDER.indexOf(layer);
    return index >= 0 ? index : 1;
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
    if (/^(query|mutation|subscription)\b/.test(contract)) return true;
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

  function resourceNoun(edge) {
    if (edge.kind === "data-write" || edge.kind === "data-read") return "tables";
    return "resources";
  }

  function edgeResourceSummary(edge) {
    var count = edge.resourceCount || (edge.resources && edge.resources.length) || (edge.resource ? 1 : 0);
    if (!count) return "";
    var shown = (edge.resources && edge.resources.length) || edge.resourcesShown || (edge.resource ? 1 : 0);
    var verb = edge.kind === "data-write" ? "writes" : edge.kind === "data-read" ? "reads" : "uses";
    var noun = resourceNoun(edge);
    if (count === 1) noun = noun.replace(/s$/, "");
    if (count > shown && shown > 0) return verb + " " + formatCount(count) + " " + noun + ", showing " + shown;
    return verb + " " + formatCount(count) + " " + noun;
  }

  function edgeEvidenceSummary(edge) {
    var shown = (edge.evidence || []).map(function (item) { return item.file + ":" + item.line; }).join(", ");
    var count = edge.evidenceCount || (edge.evidence || []).length;
    if (count > (edge.evidence || []).length) {
      return (shown || "—") + " (" + formatCount(count) + " evidence items, showing " + (edge.evidence || []).length + ")";
    }
    return shown;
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
    if (state.layout) paintGraph();
  }

  function initTheme() {
    var params = new URLSearchParams(window.location.search);
    var forced = params.get("theme");
    var stored = null;
    try { stored = localStorage.getItem("repo-atlas-theme"); } catch (err) {}
    var theme = forced === "light" || forced === "dark"
      ? forced
      : stored || (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
    applyTheme(theme);
  }

  function visibleNodes() {
    var query = state.query.trim().toLowerCase();
    return nodes.filter(function (node) {
      if (!state.kinds[node.kind]) return false;
      if (!state.layers[node.layer]) return false;
      if (!query) return true;
      return node.name.toLowerCase().indexOf(query) !== -1 || node.id.toLowerCase().indexOf(query) !== -1;
    });
  }

  function edgeKindEnabled(edge) {
    if (state.edgeKinds[edge.kind] === false) return false;
    if (state.inferred === "hide" && edge.inferred) return false;
    if (state.inferred === "only" && !edge.inferred) return false;
    return state.protocols[protocolOf(edge)] !== false;
  }

  function visibleEdges(visible) {
    var ids = {};
    visible.forEach(function (node) { ids[node.id] = true; });
    return (graph.edges || []).filter(function (edge) {
      return ids[edge.from] && ids[edge.to] && edgeKindEnabled(edge);
    });
  }

  function layoutCacheKey(visible, edges) {
    return visible.map(function (n) { return n.id; }).join(",") + "|" + edges.map(function (e) { return e.id; }).join(",");
  }

  function mergeBundledEdges(edges) {
    var groups = {};
    var order = [];
    edges.forEach(function (edge) {
      var key = edge.from + "\0" + edge.to + "\0" + (edge.kind || "");
      if (!groups[key]) {
        groups[key] = {
          id: "bundle:" + edge.from + ">" + edge.to + ":" + (edge.kind || "edge"),
          from: edge.from,
          to: edge.to,
          kind: edge.kind,
          direction: edge.direction,
          inferred: !!edge.inferred,
          confidence: edge.confidence,
          members: []
        };
        order.push(key);
      }
      var group = groups[key];
      group.members.push(edge);
      if (edge.direction === "unknown") group.direction = "unknown";
      if (edge.inferred) group.inferred = true;
      if (typeof edge.confidence === "number") {
        group.confidence = group.confidence == null ? edge.confidence : Math.min(group.confidence, edge.confidence);
      }
    });
    return order.map(function (key) {
      var group = groups[key];
      group.count = group.members.length;
      group.resourceCount = group.members.reduce(function (sum, edge) {
        return sum + (edge.resourceCount || (edge.resources && edge.resources.length) || (edge.resource ? 1 : 0));
      }, 0);
      group.evidence = [];
      group.members.forEach(function (edge) {
        (edge.evidence || []).forEach(function (item) { group.evidence.push(item); });
      });
      group.evidenceCount = group.members.reduce(function (sum, edge) {
        return sum + (edge.evidenceCount || (edge.evidence || []).length);
      }, 0);
      return group;
    });
  }

  function compoundDomain(node) {
    if (!node || node.kind !== "service" || !node.repo) return null;
    var repo = String(node.repo).replace(/\\/g, "/");
    var slash = repo.indexOf("/");
    return slash > 0 ? repo.slice(0, slash) : repo;
  }

  function elkNodeFor(node) {
    var size = NODE_SIZE[node.kind] || NODE_SIZE.service;
    return {
      id: node.id,
      width: size.w,
      height: size.h,
      layoutOptions: {
        "org.eclipse.elk.partitioning.partition": String(layerOrder(node.layer) + 1)
      }
    };
  }

  function buildElkGraph(visible, edges) {
    var domainCounts = {};
    visible.forEach(function (node) {
      var domain = compoundDomain(node);
      if (domain) domainCounts[domain] = (domainCounts[domain] || 0) + 1;
    });
    var grouped = {};
    var children = [];
    visible.forEach(function (node) {
      var domain = compoundDomain(node);
      if (domain && domainCounts[domain] > 1) {
        var groupId = domain + "::" + (node.layer || "processing");
        if (!grouped[groupId]) {
          grouped[groupId] = {
            id: "repo:" + groupId,
            labels: [{ text: domain }],
            layoutOptions: {
              "elk.padding": "[top=28,left=14,bottom=14,right=14]",
              "org.eclipse.elk.partitioning.partition": String(layerOrder(node.layer) + 1)
            },
            children: []
          };
          children.push(grouped[groupId]);
        }
        grouped[groupId].children.push(elkNodeFor(node));
      } else {
        children.push(elkNodeFor(node));
      }
    });
    var large = visible.length > 180 || edges.length > 400;
    return {
      id: "root",
      layoutOptions: {
        "elk.algorithm": "layered",
        "elk.direction": "DOWN",
        "elk.edgeRouting": "ORTHOGONAL",
        "elk.hierarchyHandling": "INCLUDE_CHILDREN",
        "org.eclipse.elk.partitioning.activate": "true",
        "elk.layered.spacing.nodeNodeBetweenLayers": large ? "22" : "28",
        "elk.spacing.nodeNode": large ? "16" : "24",
        "elk.layered.mergeEdges": "true",
        "elk.layered.thoroughness": large ? "3" : "7",
        "elk.padding": "[top=36,left=78,bottom=28,right=28]",
        "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX"
      },
      children: children,
      edges: edges.map(function (edge) {
        return { id: edge.id, sources: [edge.from], targets: [edge.to] };
      })
    };
  }

  function fallbackLayout(visible) {
    var positions = {};
    var rows = {};
    visible.forEach(function (node) {
      var rank = layerOrder(node.layer);
      if (!rows[rank]) rows[rank] = [];
      rows[rank].push(node);
    });
    var width = 0;
    var height = 0;
    var visualRank = 0;
    LAYER_ORDER.forEach(function (layer, rank) {
      var group = rows[rank] || [];
      if (!group.length) return;
      group.forEach(function (node, index) {
        var size = NODE_SIZE[node.kind] || NODE_SIZE.service;
        var col = index % 8;
        var row = Math.floor(index / 8);
        var x = 36 + col * (size.w + 36);
        var y = 48 + visualRank * 168 + row * (size.h + 24);
        positions[node.id] = { x: x, y: y, w: size.w, h: size.h };
        width = Math.max(width, x + size.w + 36);
        height = Math.max(height, y + size.h + 36);
      });
      visualRank += 1;
    });
    return {
      positions: positions,
      compounds: [],
      edges: {},
      width: Math.max(width, 320),
      height: Math.max(height, 240),
      lanes: laneBoxes(positions, visible)
    };
  }

  function indexLayout(laid, visible) {
    var positions = {};
    var compounds = [];
    function walk(node, ox, oy) {
      var x = (node.x || 0) + ox;
      var y = (node.y || 0) + oy;
      if (node.id && node.id !== "root") {
        if (String(node.id).indexOf("repo:") === 0) {
          compounds.push({
            id: node.id,
            name: (node.labels && node.labels[0] && node.labels[0].text) || String(node.id).slice(5).split("::")[0],
            x: x, y: y, w: node.width || 0, h: node.height || 0
          });
        } else if (nodeById[node.id]) {
          positions[node.id] = { x: x, y: y, w: node.width || NODE_SIZE.service.w, h: node.height || NODE_SIZE.service.h };
        }
      }
      (node.children || []).forEach(function (child) { walk(child, x, y); });
    }
    walk(laid, 0, 0);
    var edgeMap = {};
    function shiftPoint(point, ox, oy) {
      return point ? { x: (point.x || 0) + ox, y: (point.y || 0) + oy } : point;
    }
    function collect(node, ox, oy) {
      (node.edges || []).forEach(function (edge) {
        edgeMap[edge.id] = {
          id: edge.id,
          sections: (edge.sections || []).map(function (section) {
            return {
              startPoint: shiftPoint(section.startPoint, ox, oy),
              endPoint: shiftPoint(section.endPoint, ox, oy),
              bendPoints: (section.bendPoints || []).map(function (point) { return shiftPoint(point, ox, oy); })
            };
          })
        };
      });
      (node.children || []).forEach(function (child) {
        collect(child, ox + (child.x || 0), oy + (child.y || 0));
      });
    }
    collect(laid, 0, 0);
    return {
      positions: positions,
      compounds: compounds,
      edges: edgeMap,
      width: laid.width || 320,
      height: laid.height || 240,
      lanes: laneBoxes(positions, visible)
    };
  }

  function laneBoxes(positions, visible) {
    var lanes = [];
    LAYER_ORDER.forEach(function (layer) {
      var members = visible.filter(function (node) { return node.layer === layer && positions[node.id]; });
      if (!members.length) return;
      var minY = Infinity;
      var maxY = -Infinity;
      members.forEach(function (node) {
        var pos = positions[node.id];
        minY = Math.min(minY, pos.y);
        maxY = Math.max(maxY, pos.y + pos.h);
      });
      lanes.push({ layer: layer, y: minY - 22, h: maxY - minY + 40 });
    });
    return lanes;
  }

  function requestLayout() {
    var visible = visibleNodes();
    var edges = mergeBundledEdges(visibleEdges(visible));
    var key = layoutCacheKey(visible, edges);
    if (state.layout && state.layoutKey === key) {
      paintGraph();
      return;
    }
    if (visible.length === 0) {
      state.layout = { positions: {}, compounds: [], edges: {}, width: 320, height: 240, lanes: [] };
      state.layoutKey = key;
      paintGraph();
      return;
    }
    setLayoutStatus("Laying out " + visible.length + " nodes…");
    state.layingOut = true;
    var elkGraph = buildElkGraph(visible, edges);
    var finish = function (laid) {
      state.layout = bandsFollowLayerOrder(laid, visible) ? laid : fallbackLayout(visible);
      state.layoutKey = key;
      state.layingOut = false;
      setLayoutStatus("");
      if (state.needsFit) fitView();
      paintGraph();
    };
    if (!window.ELK) {
      finish(fallbackLayout(visible));
      return;
    }
    try {
      var elk = new window.ELK();
      elk.layout(elkGraph).then(function (laid) {
        finish(indexLayout(laid, visible));
      }).catch(function () {
        finish(fallbackLayout(visible));
      });
    } catch (err) {
      finish(fallbackLayout(visible));
    }
  }

  function bandsFollowLayerOrder(layout, visible) {
    var centers = {};
    var counts = {};
    visible.forEach(function (node) {
      var pos = layout.positions[node.id];
      if (!pos) return;
      var layer = node.layer || "processing";
      centers[layer] = (centers[layer] || 0) + pos.y + pos.h / 2;
      counts[layer] = (counts[layer] || 0) + 1;
    });
    var previous = -Infinity;
    for (var i = 0; i < LAYER_ORDER.length; i++) {
      var layer = LAYER_ORDER[i];
      if (!counts[layer]) continue;
      var center = centers[layer] / counts[layer];
      if (center + 8 < previous) return false;
      previous = center;
    }
    return true;
  }

  function setLayoutStatus(text) {
    var elStatus = document.getElementById("layout-status");
    if (!elStatus) return;
    if (!text) {
      elStatus.hidden = true;
      return;
    }
    elStatus.hidden = false;
    setText(elStatus, text);
  }

  function contentBounds(layout) {
    var minX = Infinity;
    var minY = Infinity;
    var maxX = -Infinity;
    var maxY = -Infinity;
    function include(x, y, w, h) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + w);
      maxY = Math.max(maxY, y + h);
    }
    Object.keys(layout.positions || {}).forEach(function (id) {
      var pos = layout.positions[id];
      include(pos.x, pos.y, pos.w, pos.h);
    });
    (layout.compounds || []).forEach(function (compound) {
      include(compound.x, compound.y, compound.w, compound.h);
    });
    (layout.lanes || []).forEach(function (lane) {
      include(0, lane.y, 72, lane.h);
    });
    if (!isFinite(minX)) return { x: 0, y: 0, w: layout.width || 320, h: layout.height || 240 };
    return { x: minX - 8, y: minY - 8, w: Math.max(1, maxX - minX + 16), h: Math.max(1, maxY - minY + 16) };
  }

  function fitView() {
    var svg = document.getElementById("graph-svg");
    var layout = state.layout;
    if (!svg || !layout) return;
    var rect = svg.getBoundingClientRect();
    var width = Math.max(rect.width, 320);
    var height = Math.max(rect.height, 240);
    var bounds = contentBounds(layout);
    var padX = 20;
    var padRight = 200;
    var padTop = 12;
    var padBottom = 52;
    var scaleX = (width - padX - padRight) / Math.max(bounds.w, 1);
    var scaleY = (height - padTop - padBottom) / Math.max(bounds.h, 1);
    var fit = Math.min(scaleX, scaleY);
    var readable = 12 / 14;
    state.scale = fit >= readable ? Math.min(1.7, fit) : Math.max(0.28, fit);
    state.panX = padX + (width - padX - padRight - bounds.w * state.scale) / 2 - bounds.x * state.scale;
    state.panY = padTop + (height - padTop - padBottom - bounds.h * state.scale) / 2 - bounds.y * state.scale;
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
      service: service, upstream: upstream, downstream: downstream, transitive: Object.keys(visited),
      datastores: datastores, queues: queues, externals: externals, consumed: consumed, evidence: evidence, names: names
    };
  }

  function focusSets() {
    var selected = state.selectedId;
    var neighbors = {};
    var up = {};
    var down = {};
    if (!selected) return { selected: null, neighbors: neighbors, up: up, down: down };
    (graph.edges || []).forEach(function (edge) {
      if (edge.from === selected) {
        neighbors[edge.to] = true;
        down[edge.to] = true;
      }
      if (edge.to === selected) {
        neighbors[edge.from] = true;
        up[edge.from] = true;
      }
    });
    var walk = function (start, dir, bag) {
      var q = [start];
      var seen = {};
      seen[start] = true;
      while (q.length) {
        var current = q.shift();
        (graph.edges || []).forEach(function (edge) {
          var next = dir === "down" ? (edge.from === current ? edge.to : null) : (edge.to === current ? edge.from : null);
          if (next && !seen[next]) {
            seen[next] = true;
            bag[next] = true;
            q.push(next);
          }
        });
      }
    };
    walk(selected, "up", up);
    walk(selected, "down", down);
    return { selected: selected, neighbors: neighbors, up: up, down: down };
  }

  function iconKeyFor(node) {
    if (node.kind === "service") {
      var lang = String(node.raw.language || "").toLowerCase();
      if (icons[lang]) return lang;
      if (lang === "typescript") return "typescript";
      if (lang === "javascript") return "javascript";
      var hay = (node.name + " " + (node.raw.folderName || "") + " " + (node.raw.description || "")).toLowerCase();
      if (hay.indexOf("dbt") !== -1) return "dbt";
      if (hay.indexOf("airflow") !== -1) return "apacheairflow";
      if (hay.indexOf("docker") !== -1) return "docker";
      return lang || "service";
    }
    if (node.kind === "datastore") {
      var kind = String(node.raw.datastoreKind || node.name || "").toLowerCase();
      if (icons[kind]) return kind;
      if (kind.indexOf("postgres") !== -1) return "postgres";
      if (kind.indexOf("mysql") !== -1) return "mysql";
      if (kind.indexOf("bigquery") !== -1) return "bigquery";
      if (kind.indexOf("qdrant") !== -1) return "qdrant";
      if (kind.indexOf("redis") !== -1) return "redis";
      if (kind.indexOf("gcs") !== -1 || kind.indexOf("google") !== -1) return "gcs";
      if (kind.indexOf("s3") !== -1) return "s3";
      if (kind.indexOf("mongo") !== -1) return "mongodb";
      return "datastore";
    }
    if (node.kind === "queue") {
      var qk = String(node.raw.queueKind || "").toLowerCase();
      if (qk === "kafka") return "kafka";
      if (qk === "pubsub") return "pubsub";
      if (qk === "rabbitmq") return "rabbitmq";
      if (qk === "redis") return "redis";
      return "queue";
    }
    return "external";
  }

  function appendIcon(group, node, opacity) {
    var key = iconKeyFor(node);
    var path = icons[key];
    if (!path) return;
    var wrap = svgEl("g", {
      transform: "translate(12 18) scale(0.72)",
      opacity: opacity,
      "aria-hidden": "true"
    });
    wrap.appendChild(svgEl("path", { d: path, fill: "var(--" + node.kind + ")" }));
    group.appendChild(wrap);
  }

  function nodeShape(node, opacity, stroke, strokeWidth) {
    var size = NODE_SIZE[node.kind] || NODE_SIZE.service;
    var fill = "var(--bg-elev)";
    if (node.kind === "datastore") {
      var g = svgEl("g", { opacity: opacity });
      g.appendChild(svgEl("path", {
        class: "shape",
        d: "M 10 16 C 10 8, " + (size.w - 10) + " 8, " + (size.w - 10) + " 16 L " + (size.w - 10) + " " + (size.h - 16) +
          " C " + (size.w - 10) + " " + (size.h - 8) + ", 10 " + (size.h - 8) + ", 10 " + (size.h - 16) + " Z",
        fill: fill, stroke: stroke, "stroke-width": strokeWidth
      }));
      g.appendChild(svgEl("ellipse", {
        cx: String(size.w / 2), cy: "16", rx: String(size.w / 2 - 10), ry: "8",
        fill: "color-mix(in srgb, var(--datastore) 16%, var(--bg-elev))", stroke: stroke, "stroke-width": strokeWidth
      }));
      return g;
    }
    if (node.kind === "queue") {
      var q = svgEl("g", { opacity: opacity });
      q.appendChild(svgEl("rect", {
        class: "shape", x: "8", y: "10", width: String(size.w - 16), height: String(size.h - 20), rx: "8",
        fill: fill, stroke: stroke, "stroke-width": strokeWidth
      }));
      q.appendChild(svgEl("rect", {
        x: "2", y: "16", width: "10", height: String(size.h - 32), rx: "3",
        fill: "var(--queue)", opacity: "0.85"
      }));
      q.appendChild(svgEl("rect", {
        x: String(size.w - 12), y: "16", width: "10", height: String(size.h - 32), rx: "3",
        fill: "var(--queue)", opacity: "0.85"
      }));
      return q;
    }
    if (node.kind === "external") {
      return svgEl("rect", {
        class: "shape", width: String(size.w), height: String(size.h), rx: "22",
        fill: fill, stroke: stroke, "stroke-width": strokeWidth, "stroke-dasharray": "5 4", opacity: opacity
      });
    }
    return svgEl("rect", {
      class: "shape", width: String(size.w), height: String(size.h), rx: "12",
      fill: fill, stroke: stroke, "stroke-width": strokeWidth, opacity: opacity
    });
  }

  function edgePoints(laidEdge, from, to) {
    var points = [];
    if (laidEdge && laidEdge.sections && laidEdge.sections.length) {
      laidEdge.sections.forEach(function (section) {
        points.push(section.startPoint);
        (section.bendPoints || []).forEach(function (point) { points.push(point); });
        points.push(section.endPoint);
      });
    }
    if (points.length && from && to && edgeTouchesNode(points[0], from) && edgeTouchesNode(points[points.length - 1], to)) {
      return points;
    }
    if (!from || !to) return points;
    var down = from.y + from.h <= to.y + 4;
    var x1 = from.x + from.w / 2;
    var y1 = down ? from.y + from.h : from.y;
    var x2 = to.x + to.w / 2;
    var y2 = down ? to.y : to.y + to.h;
    var mid = (y1 + y2) / 2;
    return [{ x: x1, y: y1 }, { x: x1, y: mid }, { x: x2, y: mid }, { x: x2, y: y2 }];
  }

  function edgeTouchesNode(point, node) {
    if (!point || !node) return false;
    return point.x >= node.x - 18 && point.x <= node.x + node.w + 18 && point.y >= node.y - 18 && point.y <= node.y + node.h + 18;
  }

  function edgePath(laidEdge, from, to) {
    var points = edgePoints(laidEdge, from, to);
    if (!points.length) return "";
    return points.map(function (point, index) {
      return (index === 0 ? "M " : "L ") + point.x + " " + point.y;
    }).join(" ");
  }

  function edgeMidpoint(laidEdge, from, to) {
    var points = edgePoints(laidEdge, from, to);
    if (!points.length) return null;
    return points[Math.floor(points.length / 2)];
  }

  function edgeStyle(edge) {
    var unknown = edge.direction === "unknown";
    var inferred = !!edge.inferred;
    var kind = edge.kind || "";
    var stroke = "var(--accent-2)";
    var width = "1.6";
    var dash = null;
    if (kind === "data-read") stroke = "var(--read)";
    else if (kind === "data-write") stroke = "var(--write)";
    else if (kind === "db-access") { stroke = "var(--datastore)"; width = "1.15"; }
    else if (kind === "queue-publish" || kind === "queue-subscribe") { stroke = "var(--queue)"; dash = "6 4"; }
    else if (kind === "depends-on" || kind === "workflow-trigger" || kind === "manual-override") stroke = "var(--muted)";
    if (inferred) dash = "2 4";
    if (unknown) dash = dash || "5 4";
    var opacity = inferred && typeof edge.confidence === "number" ? String(Math.max(0.28, Math.min(1, edge.confidence))) : "0.92";
    return { stroke: stroke, width: width, dash: dash, opacity: opacity, arrow: !unknown };
  }

  function paintGraph() {
    var svg = document.getElementById("graph-svg");
    if (!svg || !state.layout) return;
    clear(svg);
    var visible = visibleNodes();
    var edges = mergeBundledEdges(visibleEdges(visible));
    var layout = state.layout;
    var marks = focusSets();
    var empty = document.getElementById("empty-canvas");
    if (empty) empty.hidden = visible.length > 0;

    var defs = svgEl("defs");
    [["arrow", "var(--accent-2)"], ["arrow-read", "var(--read)"], ["arrow-write", "var(--write)"], ["arrow-queue", "var(--queue)"], ["arrow-db", "var(--datastore)"]].forEach(function (pair) {
      var marker = svgEl("marker", {
        id: pair[0], viewBox: "0 0 10 10", refX: "9", refY: "5", markerWidth: "7", markerHeight: "7", orient: "auto-start-reverse"
      });
      marker.appendChild(svgEl("path", { d: "M 0 0 L 10 5 L 0 10 z", fill: pair[1] }));
      defs.appendChild(marker);
    });
    svg.appendChild(defs);

    var root = svgEl("g", {
      id: "viewport",
      transform: "translate(" + state.panX + " " + state.panY + ") scale(" + state.scale + ")"
    });

    layout.lanes.forEach(function (lane) {
      root.appendChild(svgEl("rect", {
        x: "0", y: String(lane.y), width: String(Math.max(layout.width, 320)), height: String(lane.h),
        fill: "var(--band)", rx: "10"
      }));
      var label = svgEl("text", { class: "lane-label", x: "10", y: String(lane.y + 16) });
      label.textContent = lane.layer;
      root.appendChild(label);
    });

    layout.compounds.forEach(function (compound) {
      root.appendChild(svgEl("rect", {
        x: String(compound.x), y: String(compound.y), width: String(compound.w), height: String(compound.h),
        rx: "14", fill: "color-mix(in srgb, var(--bg-elev) 70%, transparent)",
        stroke: "var(--line-strong)", "stroke-dasharray": "4 3"
      }));
      var label = svgEl("text", { class: "repo-label", x: String(compound.x + 12), y: String(compound.y + 18) });
      label.textContent = compound.name;
      root.appendChild(label);
    });

    edges.forEach(function (edge) {
      var style = edgeStyle(edge);
      var active = !marks.selected || edge.from === marks.selected || edge.to === marks.selected ||
        marks.up[edge.from] || marks.up[edge.to] || marks.down[edge.from] || marks.down[edge.to];
      var marker = "arrow";
      if (edge.kind === "data-read") marker = "arrow-read";
      else if (edge.kind === "data-write") marker = "arrow-write";
      else if (edge.kind === "queue-publish" || edge.kind === "queue-subscribe") marker = "arrow-queue";
      else if (edge.kind === "db-access") marker = "arrow-db";
      var path = svgEl("path", {
        class: "edge",
        d: edgePath(layout.edges[edge.id], layout.positions[edge.from], layout.positions[edge.to]),
        stroke: active ? style.stroke : "var(--line)",
        "stroke-width": marks.selected && active ? "2.2" : style.width,
        "stroke-dasharray": style.dash,
        "marker-end": style.arrow ? "url(#" + marker + ")" : null,
        opacity: marks.selected && !active ? "0.16" : style.opacity,
        "data-edge-id": edge.id
      });
      var title = svgEl("title");
      title.textContent = [edge.kind, edgeResourceSummary(edge), edge.confidence != null ? "confidence " + edge.confidence : ""]
        .filter(Boolean).join(" · ");
      path.appendChild(title);
      path.addEventListener("mouseenter", function () { path.classList.add("flow"); });
      path.addEventListener("mouseleave", function () { path.classList.remove("flow"); });
      path.addEventListener("click", function (event) {
        event.stopPropagation();
        state.selectedEdgeId = edge.id;
        state.selectedId = null;
        paintGraph();
        renderInspector();
      });
      root.appendChild(path);
      if (edge.count > 1) {
        var mid = edgeMidpoint(layout.edges[edge.id], layout.positions[edge.from], layout.positions[edge.to]);
        if (mid) {
          var badge = svgEl("g", { class: "edge-badge", transform: "translate(" + (mid.x + 16) + " " + mid.y + ")" });
          badge.appendChild(svgEl("rect", {
            x: "-11", y: "-8", width: "22", height: "16", rx: "8",
            fill: "var(--bg-elev)", stroke: style.stroke, "stroke-width": "1"
          }));
          var countLabel = svgEl("text", {
            class: "edge-label", x: "0", y: "4", "text-anchor": "middle", fill: "var(--text)"
          });
          countLabel.textContent = String(edge.count);
          badge.appendChild(countLabel);
          root.appendChild(badge);
        }
      }
    });

    visible.forEach(function (node) {
      var pos = layout.positions[node.id];
      if (!pos) return;
      var group = svgEl("g", {
        class: "node",
        transform: "translate(" + pos.x + " " + pos.y + ")",
        "data-id": node.id,
        tabindex: "0",
        role: "button",
        "aria-label": node.kind + " " + node.name
      });
      var stroke = "var(--line)";
      var opacity = "1";
      var strokeWidth = "1.4";
      if (marks.selected) {
        if (node.id === marks.selected) { stroke = "var(--selected)"; strokeWidth = "2.4"; }
        else if (marks.down[node.id]) stroke = "var(--downstream)";
        else if (marks.up[node.id]) stroke = "var(--upstream)";
        else opacity = "0.28";
      }
      group.appendChild(nodeShape(node, opacity, stroke, strokeWidth));
      appendIcon(group, node, opacity);
      var kind = svgEl("text", { class: "node-kind", x: "36", y: node.kind === "datastore" ? "34" : "20", opacity: opacity });
      kind.textContent = node.kind === "service" ? (node.raw.language || "service") : (node.raw.datastoreKind || node.raw.queueKind || node.kind);
      var label = svgEl("text", { class: "node-label", x: "36", y: node.kind === "datastore" ? "50" : "38", opacity: opacity });
      label.textContent = node.name.length > 18 ? node.name.slice(0, 17) + "…" : node.name;
      group.appendChild(kind);
      group.appendChild(label);
      var activate = function (event) {
        event.stopPropagation();
        state.selectedId = node.id;
        state.selectedEdgeId = null;
        paintGraph();
        renderInspector();
      };
      group.addEventListener("click", activate);
      group.addEventListener("keydown", function (event) {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          activate(event);
        }
      });
      root.appendChild(group);
    });
    svg.appendChild(root);
    paintMinimap();
  }

  function applyTransform() {
    var viewport = document.getElementById("viewport");
    if (viewport) viewport.setAttribute("transform", "translate(" + state.panX + " " + state.panY + ") scale(" + state.scale + ")");
    paintMinimap();
  }

  function paintMinimap() {
    var host = document.getElementById("minimap-svg");
    var svg = document.getElementById("graph-svg");
    var layout = state.layout;
    if (!host || !svg || !layout) return;
    clear(host);
    var w = layout.width || 1;
    var h = layout.height || 1;
    host.setAttribute("viewBox", "0 0 " + w + " " + h);
    visibleNodes().forEach(function (node) {
      var pos = layout.positions[node.id];
      if (!pos) return;
      host.appendChild(svgEl("rect", {
        x: String(pos.x), y: String(pos.y), width: String(pos.w), height: String(pos.h),
        rx: "3", fill: "var(--" + node.kind + ")", opacity: "0.8"
      }));
    });
    var rect = svg.getBoundingClientRect();
    var vx = (-state.panX) / state.scale;
    var vy = (-state.panY) / state.scale;
    var vw = rect.width / state.scale;
    var vh = rect.height / state.scale;
    host.appendChild(svgEl("rect", {
      x: String(vx), y: String(vy), width: String(vw), height: String(vh),
      fill: "none", stroke: "var(--accent)", "stroke-width": String(Math.max(w, h) / 80)
    }));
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

  function addKv(dl, label, value) {
    dl.appendChild(el("dt", { text: label }));
    dl.appendChild(el("dd", { text: value }));
  }

  function renderInspector() {
    var pane = document.getElementById("inspector");
    if (!pane) return;
    clear(pane);
    if (state.selectedEdgeId) {
      var edge = (graph.edges || []).filter(function (item) { return item.id === state.selectedEdgeId; })[0];
      if (!edge) {
        edge = mergeBundledEdges(graph.edges || []).filter(function (item) { return item.id === state.selectedEdgeId; })[0];
      }
      if (edge) {
        renderEdgeInspector(pane, edge);
        return;
      }
    }
    var selected = state.selectedId ? nodeById[state.selectedId] : null;
    if (!selected) {
      pane.appendChild(el("section", null, [
        el("h2", { text: "Details" }),
        el("p", { className: "muted", text: "Select a node to inspect neighbors, evidence, contracts, and blast radius. Click an edge to see resources, confidence, and file:line evidence." })
      ]));
      pane.appendChild(creditsBlock());
      return;
    }

    var meta = el("section");
    meta.appendChild(el("h2", { text: selected.name }));
    var dl = el("dl", { className: "kv" });
    addKv(dl, "Kind", selected.kind);
    addKv(dl, "Layer", selected.layer);
    addKv(dl, "Id", selected.id);
    if (selected.kind === "service") {
      addKv(dl, "Repo path", selected.raw.repoPath || "—");
      addKv(dl, "Language", selected.raw.language || "unknown");
      addKv(dl, "Ports", (selected.raw.ports || []).join(", ") || "—");
    }
    if (selected.kind === "datastore") addKv(dl, "Store", selected.raw.datastoreKind || "—");
    if (selected.kind === "queue") addKv(dl, "Broker", selected.raw.queueKind || "—");
    var related = (graph.edges || []).filter(function (edge) { return edge.from === selected.id || edge.to === selected.id; });
    var bundled = mergeBundledEdges(related);
    addKv(dl, "Edges", String(related.length) + (bundled.length !== related.length ? " (" + bundled.length + " shown)" : ""));
    meta.appendChild(dl);
    pane.appendChild(meta);

    var edgeSection = el("section");
    edgeSection.appendChild(el("h2", { text: "Connected edges" }));
    appendList(edgeSection, bundled.map(function (edge) {
      var summary = edge.resourceCount ? edgeResourceSummary(edge) : "";
      var conf = edge.confidence != null ? ", confidence " + edge.confidence : "";
      var inferred = edge.inferred ? ", inferred" : "";
      var count = edge.count > 1 ? " ×" + edge.count : "";
      return (nodeById[edge.from] ? nodeById[edge.from].name : edge.from) + " → " +
        (nodeById[edge.to] ? nodeById[edge.to].name : edge.to) + " (" + edge.kind + count +
        (summary ? ", " + summary : "") + conf + inferred + ")";
    }), "None extracted");
    pane.appendChild(edgeSection);

    if (selected.kind === "service") {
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
    }

    var ev = el("section");
    ev.appendChild(el("h2", { text: "Evidence" }));
    var evidenceItems = (selected.raw.evidence || []).map(function (item) { return item.file + ":" + item.line; });
    related.forEach(function (edge) {
      (edge.evidence || []).forEach(function (item) { evidenceItems.push(item.file + ":" + item.line); });
    });
    appendList(ev, uniqueStrings(evidenceItems), "No evidence extracted");
    pane.appendChild(ev);

    if (selected.kind === "service") {
      var docs = serviceDocs[selected.id] || {};
      var guide = el("section");
      guide.appendChild(el("h2", { text: "First-week guide" }));
      var md = el("div", { className: "markdown" });
      renderMarkdown(md, docs.firstWeekGuide || docs.readme || "No onboarding guide was found in this vault.");
      guide.appendChild(md);
      pane.appendChild(guide);
    }
    pane.appendChild(creditsBlock());
  }

  function renderEdgeInspector(pane, edge) {
    var section = el("section");
    section.appendChild(el("h2", { text: "Edge details" }));
    var dl = el("dl", { className: "kv" });
    addKv(dl, "Kind", edge.kind || "—");
    addKv(dl, "From", nodeById[edge.from] ? nodeById[edge.from].name : edge.from);
    addKv(dl, "To", nodeById[edge.to] ? nodeById[edge.to].name : edge.to);
    addKv(dl, "Count", String(edge.count || 1));
    addKv(dl, "Direction", edge.direction || "forward");
    addKv(dl, "Inferred", edge.inferred ? "yes" : "no");
    addKv(dl, "Confidence", edge.confidence != null ? String(edge.confidence) : "—");
    addKv(dl, "Resources", edgeResourceSummary(edge) || "—");
    addKv(dl, "Evidence", String(edge.evidenceCount || (edge.evidence || []).length));
    if (edge.contract) addKv(dl, "Contract", edge.contract);
    if (edge.reason) addKv(dl, "Reason", edge.reason);
    if (edge.members && edge.members.length > 1) {
      section.appendChild(dl);
      pane.appendChild(section);
      var members = el("section");
      members.appendChild(el("h2", { text: "Merged edges" }));
      appendList(members, edge.members.map(function (member) {
        return (member.contract || member.kind || member.id) + (member.evidence && member.evidence[0] ? " · " + member.evidence[0].file + ":" + member.evidence[0].line : "");
      }), "None");
      pane.appendChild(members);
      var evMerged = el("section");
      evMerged.appendChild(el("h2", { text: "Evidence" }));
      appendList(evMerged, uniqueStrings((edge.evidence || []).map(function (item) { return item.file + ":" + item.line; })), "No evidence extracted");
      pane.appendChild(evMerged);
      pane.appendChild(creditsBlock());
      return;
    }
    section.appendChild(dl);
    pane.appendChild(section);
    var resources = el("section");
    resources.appendChild(el("h2", { text: "Resources" }));
    appendList(resources, edge.resources || (edge.resource ? [edge.resource] : []), "No named resources");
    pane.appendChild(resources);
    var ev = el("section");
    ev.appendChild(el("h2", { text: "Evidence" }));
    appendList(ev, (edge.evidence || []).map(function (item) {
      return item.file + ":" + item.line + (item.snippet ? " · " + item.snippet : "");
    }), edgeEvidenceSummary(edge) || "No evidence extracted");
    if (edge.evidenceCount && edge.evidenceCount > (edge.evidence || []).length) {
      ev.appendChild(el("p", { className: "muted", text: formatCount(edge.evidenceCount) + " evidence items, showing " + (edge.evidence || []).length }));
    }
    pane.appendChild(ev);
    pane.appendChild(creditsBlock());
  }

  function creditsBlock() {
    return el("p", {
      className: "credits",
      text: "Layout by elkjs 0.12.2 (EPL-2.0). Corresponding source: https://github.com/kieler/elkjs/releases/tag/0.12.2. Type by Inter and JetBrains Mono (OFL). Tech marks from Simple Icons (CC0)."
    });
  }

  function uniqueStrings(values) {
    var seen = {};
    var out = [];
    values.forEach(function (value) {
      if (!seen[value]) { seen[value] = true; out.push(value); }
    });
    return out;
  }

  function renderMarkdown(target, source) {
    clear(target);
    var lines = String(source || "").replace(/\r\n/g, "\n").split("\n");
    var i = 0;
    while (i < lines.length) {
      var line = lines[i];
      if (line.indexOf("```") === 0) {
        var fence = [];
        i += 1;
        while (i < lines.length && lines[i].indexOf("```") !== 0) {
          fence.push(lines[i]);
          i += 1;
        }
        var pre = el("pre");
        pre.appendChild(el("code", { text: fence.join("\n") }));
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
      if (/^\d+\. /.test(line)) {
        var ol = el("ol");
        while (i < lines.length && /^\d+\. /.test(lines[i])) {
          ol.appendChild(inlineMarkdown(el("li"), lines[i].replace(/^\d+\. /, "")));
          i += 1;
        }
        target.appendChild(ol);
        continue;
      }
      if (line.trim() === "") { i += 1; continue; }
      var para = [];
      while (i < lines.length && lines[i].trim() !== "" && lines[i].indexOf("```") !== 0 && !/^#{1,3} /.test(lines[i]) && !/^[-*] /.test(lines[i]) && !/^\d+\. /.test(lines[i])) {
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
    var pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/;
    while (remaining.length) {
      var match = remaining.match(pattern);
      if (!match || match.index == null) {
        node.appendChild(document.createTextNode(remaining));
        break;
      }
      if (match.index > 0) node.appendChild(document.createTextNode(remaining.slice(0, match.index)));
      var token = match[0];
      if (token.indexOf("**") === 0) node.appendChild(el("strong", { text: token.slice(2, -2) }));
      else if (token.charAt(0) === "`") node.appendChild(el("code", { text: token.slice(1, -1) }));
      else {
        var link = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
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
        select.appendChild(el("option", { value: service.id, text: service.name }));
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
      requestLayout();
    }
    if (tab === "contracts") renderContracts();
    if (tab === "onboarding") renderOnboarding();
    if (tab === "drift") renderDrift();
  }

  function downloadBlob(filename, blob) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function serializedSvg() {
    var svg = document.getElementById("graph-svg");
    var layout = state.layout;
    if (!svg || !layout) return null;
    var clone = svg.cloneNode(true);
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    clone.setAttribute("width", String(Math.ceil(layout.width)));
    clone.setAttribute("height", String(Math.ceil(layout.height)));
    var viewport = clone.querySelector("#viewport");
    if (viewport) viewport.setAttribute("transform", "translate(0 0) scale(1)");
    var style = document.createElementNS("http://www.w3.org/2000/svg", "style");
    style.textContent = Array.prototype.map.call(document.styleSheets, function () { return ""; }).join("") +
      "text{font-family:Inter,sans-serif;fill:" + getComputedStyle(document.body).color + "}";
    clone.insertBefore(style, clone.firstChild);
    inlineComputed(svg, clone);
    return clone;
  }

  function inlineComputed(source, target) {
    var srcNodes = source.querySelectorAll("*");
    var dstNodes = target.querySelectorAll("*");
    for (var i = 0; i < srcNodes.length; i += 1) {
      var cs = window.getComputedStyle(srcNodes[i]);
      var dst = dstNodes[i];
      if (!dst) continue;
      ["fill", "stroke", "stroke-width", "opacity", "font-size", "font-family", "font-weight"].forEach(function (prop) {
        var value = cs.getPropertyValue(prop);
        if (value) dst.style.setProperty(prop, value);
      });
    }
  }

  function exportSvg() {
    var clone = serializedSvg();
    if (!clone) return;
    var xml = new XMLSerializer().serializeToString(clone);
    downloadBlob((graph.firm || "atlas") + "-explorer.svg", new Blob([xml], { type: "image/svg+xml" }));
  }

  function exportPng() {
    var clone = serializedSvg();
    var layout = state.layout;
    if (!clone || !layout) return;
    var xml = new XMLSerializer().serializeToString(clone);
    var img = new Image();
    var url = URL.createObjectURL(new Blob([xml], { type: "image/svg+xml" }));
    img.onload = function () {
      var canvas = document.createElement("canvas");
      var scale = 2;
      canvas.width = Math.ceil(layout.width * scale);
      canvas.height = Math.ceil(layout.height * scale);
      var ctx = canvas.getContext("2d");
      ctx.fillStyle = getComputedStyle(document.body).backgroundColor;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(function (blob) {
        if (blob) downloadBlob((graph.firm || "atlas") + "-explorer.png", blob);
        URL.revokeObjectURL(url);
      });
    };
    img.src = url;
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
      applyTransform();
    });
    svg.addEventListener("wheel", function (event) {
      event.preventDefault();
      var next = state.scale * (event.deltaY < 0 ? 1.08 : 0.92);
      state.scale = Math.max(0.2, Math.min(2.8, next));
      applyTransform();
    }, { passive: false });
    svg.addEventListener("click", function () {
      state.selectedId = null;
      state.selectedEdgeId = null;
      paintGraph();
      renderInspector();
    });
    window.addEventListener("resize", function () {
      state.needsFit = true;
      if (state.tab === "graph") {
        fitView();
        applyTransform();
      }
    });
    window.addEventListener("keydown", function (event) {
      if (event.key === "Escape") {
        state.selectedId = null;
        state.selectedEdgeId = null;
        paintGraph();
        renderInspector();
      }
      if ((event.key === "f" || event.key === "F") && event.target === document.body) {
        state.needsFit = true;
        fitView();
        applyTransform();
      }
    });
  }

  function bindToggle(selector, attr, bag, relayout) {
    document.querySelectorAll(selector).forEach(function (chip) {
      chip.addEventListener("click", function () {
        var key = chip.getAttribute(attr);
        bag[key] = !bag[key];
        chip.setAttribute("aria-pressed", bag[key] ? "true" : "false");
        if (relayout) {
          state.needsFit = true;
          requestLayout();
        }
      });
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
        fitView();
        applyTransform();
      });
    }
    var search = document.getElementById("graph-search");
    if (search) {
      search.addEventListener("input", function () {
        state.query = search.value;
        state.needsFit = true;
        requestLayout();
      });
    }
    bindToggle("[data-kind]", "data-kind", state.kinds, true);
    bindToggle("[data-layer]", "data-layer", state.layers, true);
    bindToggle("[data-protocol]", "data-protocol", state.protocols, true);
    bindToggle("[data-edge-kind]", "data-edge-kind", state.edgeKinds, true);
    var inferred = document.getElementById("inferred-filter");
    if (inferred) {
      inferred.addEventListener("change", function () {
        state.inferred = inferred.value;
        state.needsFit = true;
        requestLayout();
      });
    }
    var svgBtn = document.getElementById("export-svg");
    var pngBtn = document.getElementById("export-png");
    if (svgBtn) svgBtn.addEventListener("click", exportSvg);
    if (pngBtn) pngBtn.addEventListener("click", exportPng);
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
      if (tooLarge) {
        banner.hidden = false;
        setText(banner, tooLarge.message);
      } else {
        banner.hidden = true;
      }
    }
    var driftTab = document.getElementById("tab-drift");
    if (driftTab) driftTab.hidden = !driftMarkdown;
    bindUi();
    bindCanvas();
    renderInspector();
    var start = function () { setTab("graph"); };
    if (window.ELK) start();
    else window.addEventListener("elk-ready", start, { once: true });
    setTimeout(function () { if (!state.layout) start(); }, 4000);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
