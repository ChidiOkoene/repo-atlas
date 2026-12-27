import { describe, expect, it } from "vitest";
import { analyzeBlastRadius } from "../src/graph/blast-radius.js";
import { ingestFixture } from "./helpers.js";

describe("blast radius", () => {
  it("reports downstream callers and topic subscribers for orders", async () => {
    const { graph } = await ingestFixture();
    const report = analyzeBlastRadius(graph, "orders");
    expect(report.downstreamServices).toEqual(expect.arrayContaining(["gateway", "notifications"]));
    expect(report.upstreamServices).toContain("payments");
    expect(report.datastores).toContain("postgres");
    expect(report.queues).toEqual(expect.arrayContaining(["order.created"]));
    expect(report.exposedContracts.some((endpoint) => endpoint.operationId === "createOrder")).toBe(true);
    expect(report.impactedFiles.some((file) => file.includes("orders/") || file.includes("gateway/"))).toBe(true);
  });
});
