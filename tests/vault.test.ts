import { describe, expect, it } from "vitest";
import { ingestFixture, readVaultFile } from "./helpers.js";

describe("vault generation", () => {
  it("writes a firm ARD with Mermaid diagrams, contract matrix, and per-service onboarding guides", async () => {
    const { vaultDir } = await ingestFixture();

    const index = await readVaultFile(vaultDir, "README.md");
    expect(index).toContain("Harbor Market architecture vault");
    expect(index).toContain("services/orders/FIRST-WEEK-GUIDE.md");

    const ard = await readVaultFile(vaultDir, "ARD.md");
    expect(ard).toContain("# Architecture Reference Document — Harbor Market");
    expect(ard).toContain("```mermaid");
    expect(ard).toContain("flowchart TB");
    expect(ard).toContain("Ingestion");
    expect(ard).toContain("Processing");
    expect(ard).toContain("Serving");
    expect(ard).toContain("## Service boundaries");
    expect(ard).toContain("| gateway |");
    expect(ard).toContain("## Shared contract matrix");

    const contracts = await readVaultFile(vaultDir, "CONTRACTS.md");
    expect(contracts).toContain("gateway");
    expect(contracts).toContain("orders");

    for (const service of ["gateway", "orders", "payments", "notifications"]) {
      const overview = await readVaultFile(vaultDir, `services/${service}/README.md`);
      const deps = await readVaultFile(vaultDir, `services/${service}/DEPENDENCIES.md`);
      const guide = await readVaultFile(vaultDir, `services/${service}/FIRST-WEEK-GUIDE.md`);
      expect(overview).toContain(`# ${service}`);
      expect(overview).toContain("```mermaid");
      expect(deps).toContain("blast radius");
      expect(guide).toContain(`First-week guide — ${service}`);
      expect(guide).toContain("Safe starter areas");
      expect(guide).toContain("Local setup");
    }

    const graphJson = await readVaultFile(vaultDir, "atlas-graph.json");
    const parsed = JSON.parse(graphJson) as { services: unknown[]; edges: unknown[] };
    expect(parsed.services).toHaveLength(4);
    expect(parsed.edges.length).toBeGreaterThan(4);
  });
});
