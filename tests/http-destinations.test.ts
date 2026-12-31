import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildGraph } from "../src/graph/build.js";
import { ingestWorkspace } from "../src/ingest/pipeline.js";
import { parseRepoAtlasConfig } from "../src/sync/config.js";

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, contents, "utf8");
  }
}

describe("HTTP destination resolution", () => {
  it("resolves Python getenv defaults to another service", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-http-py-"));
    await writeTree(workspace, {
      "orders/requirements.txt": "fastapi\n",
      "orders/main.py": "app = True\n",
      "gateway/requirements.txt": "httpx\n",
      "gateway/main.py": `import os, httpx
ORDERS_URL = os.getenv("ORDERS_URL", "http://orders:8081")
httpx.get(ORDERS_URL + "/v1/orders")
`,
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(
      graph.edges.some((edge) => edge.from === "service:gateway" && edge.to === "service:orders" && edge.kind === "http"),
    ).toBe(true);
  });

  it("resolves process.env defaults and NEXT_PUBLIC_/EXPO_PUBLIC_ vars", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-http-js-"));
    await writeTree(workspace, {
      "orders/package.json": JSON.stringify({ name: "orders" }),
      "orders/index.js": "export const ok = true;\n",
      "web/package.json": JSON.stringify({ name: "web" }),
      "web/index.js": `const api = process.env.NEXT_PUBLIC_API_URL ?? "http://orders:8081";
fetch(api + "/v1/orders");
`,
      "mobile/package.json": JSON.stringify({ name: "mobile" }),
      "mobile/index.js": `const api = process.env.EXPO_PUBLIC_API_URL ?? "http://orders:8081";
fetch(api);
`,
      "storefront/package.json": JSON.stringify({ name: "storefront" }),
      "storefront/index.js": `const api = import.meta.env.NEXT_PUBLIC_API_URL ?? "http://orders:8081";
fetch(api);
`,
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(graph.edges.some((edge) => edge.from === "service:web" && edge.to === "service:orders" && edge.kind === "http")).toBe(
      true,
    );
    expect(
      graph.edges.some((edge) => edge.from === "service:mobile" && edge.to === "service:orders" && edge.kind === "http"),
    ).toBe(true);
    expect(
      graph.edges.some((edge) => edge.from === "service:storefront" && edge.to === "service:orders" && edge.kind === "http"),
    ).toBe(true);
  });

  it("maps public deployment hostnames through repo-atlas.yaml aliases", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "atlas-http-alias-"));
    await writeTree(workspace, {
      "repo-atlas.yaml": `aliases:
  api.harbor.test: orders
  orders.prod.example: orders
`,
      "orders/package.json": JSON.stringify({ name: "orders" }),
      "orders/index.js": "export const ok = true;\n",
      "web/package.json": JSON.stringify({ name: "web" }),
      "web/index.js": `fetch("https://api.harbor.test/v1/orders");
`,
      "mobile/package.json": JSON.stringify({ name: "mobile" }),
      "mobile/app.js": `const base = process.env.EXPO_PUBLIC_API_URL ?? "https://orders.prod.example";
fetch(base + "/v1/orders");
`,
    });

    const graph = buildGraph(await ingestWorkspace(workspace));
    expect(graph.edges.some((edge) => edge.from === "service:web" && edge.to === "service:orders" && edge.kind === "http")).toBe(
      true,
    );
    expect(
      graph.edges.some((edge) => edge.from === "service:mobile" && edge.to === "service:orders" && edge.kind === "http"),
    ).toBe(true);
    expect(graph.externals.some((node) => node.name === "api.harbor.test")).toBe(false);
  });

  it("allows aliases on a sync manifest without breaking parse", () => {
    const parsed = parseRepoAtlasConfig(
      {
        repos: [{ url: "https://git.example/harbor-market/gateway.git" }],
        aliases: { "api.harbor.test": "orders" },
      },
      "/tmp/demo/repo-atlas.yaml",
    );
    expect(parsed.repos[0]?.name).toBe("gateway");
  });
});
