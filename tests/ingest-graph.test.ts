import { describe, expect, it } from "vitest";
import { ingestFixture } from "./helpers.js";

describe("Harbor Market ingestion and graph", () => {
  it("extracts four services, shared infra, and cross-service edges with file evidence", async () => {
    const { graph } = await ingestFixture();

    expect(graph.firm).toBe("Harbor Market");
    expect(graph.services.map((service) => service.name).sort()).toEqual([
      "gateway",
      "notifications",
      "orders",
      "payments",
    ]);
    expect(graph.datastores.map((node) => node.name).sort()).toEqual(["postgres", "redis"]);
    expect(graph.queues.some((queue) => queue.name === "kafka" || queue.name === "order.created")).toBe(true);
    expect(graph.queues.map((queue) => queue.name)).toEqual(
      expect.arrayContaining(["order.created", "payment.completed"]),
    );
    expect(graph.externals.map((node) => node.name)).toEqual(expect.arrayContaining(["api.stripe.example"]));

    const httpEdge = graph.edges.find(
      (edge) => edge.from === "service:gateway" && edge.to === "service:orders" && edge.kind === "http",
    );
    expect(httpEdge).toBeDefined();
    expect(httpEdge?.evidence.length).toBeGreaterThan(0);
    expect(httpEdge?.evidence.some((item) => item.file.includes("gateway/") && item.line > 0)).toBe(true);

    const ordersToPayments = graph.edges.find(
      (edge) => edge.from === "service:orders" && edge.to === "service:payments" && edge.kind === "http",
    );
    expect(ordersToPayments?.evidence.some((item) => item.file.includes("orders/"))).toBe(true);

    const publish = graph.edges.find(
      (edge) => edge.from === "service:orders" && edge.to === "queue:order-created" && edge.kind === "queue-publish",
    );
    expect(publish?.evidence.some((item) => item.file.includes("orders/app/main.py"))).toBe(true);

    const subscribe = graph.edges.find(
      (edge) =>
        edge.from === "queue:order-created" &&
        edge.to === "service:notifications" &&
        edge.kind === "queue-subscribe",
    );
    expect(subscribe?.evidence.some((item) => item.file.includes("notifications/"))).toBe(true);

    const ordersDb = graph.edges.find(
      (edge) => edge.from === "service:orders" && edge.to === "datastore:postgres" && edge.kind === "db-access",
    );
    expect(ordersDb?.evidence.length).toBeGreaterThan(0);

    const gatewayContracts = graph.services.find((service) => service.name === "gateway")?.endpoints ?? [];
    expect(gatewayContracts.some((endpoint) => endpoint.path === "/v1/checkout")).toBe(true);
  });
});
