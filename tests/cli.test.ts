import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { fixtureWorkspace } from "./helpers.js";

function captureIo(): { stdout: string; stderr: string; io: { stdout: { write(chunk: string): void }; stderr: { write(chunk: string): void } } } {
  const state = { stdout: "", stderr: "" };
  return {
    get stdout() {
      return state.stdout;
    },
    get stderr() {
      return state.stderr;
    },
    io: {
      stdout: {
        write(chunk: string) {
          state.stdout += chunk;
        },
      },
      stderr: {
        write(chunk: string) {
          state.stderr += chunk;
        },
      },
    },
  };
}

describe("CLI", () => {
  it("ingests the fixture and reports blast radius for orders", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-cli-"));
    const ingestIo = captureIo();
    const ingestCode = await runCli(
      ["node", "repo-atlas", "ingest", fixtureWorkspace, "--out", vaultDir],
      ingestIo.io,
    );
    expect(ingestCode).toBe(0);
    expect(ingestIo.stdout).toContain("Harbor Market");

    const graphPath = path.join(vaultDir, "atlas-graph.json");
    const graphText = await readFile(graphPath, "utf8");
    expect(graphText).toContain("service:orders");

    const blastIo = captureIo();
    const blastCode = await runCli(
      ["node", "repo-atlas", "blast-radius", graphPath, "orders"],
      blastIo.io,
    );
    expect(blastCode).toBe(0);
    expect(blastIo.stdout).toContain("Blast radius for orders");
    expect(blastIo.stdout).toContain("gateway");
    expect(blastIo.stdout).toContain("notifications");
    expect(blastIo.stdout).toContain("payments");
    expect(blastIo.stdout).toContain("postgres");
    expect(blastIo.stdout).toContain("/v1/orders");
  });
});
