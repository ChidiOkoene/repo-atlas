import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { parseRepoAtlasConfig } from "../src/sync/config.js";
import { deriveRepoName } from "../src/sync/names.js";
import { redactSecrets, redactUrl } from "../src/sync/redact.js";

function captureIo(): {
  stdout: string;
  stderr: string;
  io: { stdout: { write(chunk: string): void }; stderr: { write(chunk: string): void } };
} {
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

describe("repo-atlas config", () => {
  it("parses a version 1 manifest and derives missing names from URLs", () => {
    const parsed = parseRepoAtlasConfig(
      {
        workspace: "./workspace",
        repos: [{ url: "https://git.example/harbor-market/gateway.git" }],
      },
      "/tmp/demo/repo-atlas.yaml",
    );
    expect(parsed.version).toBe(1);
    expect(parsed.workspace).toBe("/tmp/demo/workspace");
    expect(parsed.repos[0]?.name).toBe("gateway");
    expect(parsed.repos[0]?.depth).toBe(1);
  });

  it("derives names from ssh and scp-style URLs", () => {
    expect(deriveRepoName("git@git.example:harbor-market/orders.git")).toBe("orders");
    expect(deriveRepoName("ssh://git@git.example/harbor-market/payments.git")).toBe("payments");
  });

  it("rejects path traversal, reserved names, and duplicates", () => {
    expect(() =>
      parseRepoAtlasConfig(
        { repos: [{ name: "../evil", url: "https://git.example/harbor/evil.git" }] },
        "/tmp/repo-atlas.yaml",
      ),
    ).toThrow(/path traversal/);
    expect(() =>
      parseRepoAtlasConfig({ repos: [{ name: ".", url: "https://git.example/harbor/dot.git" }] }, "/tmp/repo-atlas.yaml"),
    ).toThrow(/path traversal/);
    expect(() =>
      parseRepoAtlasConfig({ repos: [{ name: "..", url: "https://git.example/harbor/dotdot.git" }] }, "/tmp/repo-atlas.yaml"),
    ).toThrow(/path traversal/);
    expect(() =>
      parseRepoAtlasConfig(
        {
          repos: [
            { name: "gateway", url: "https://git.example/harbor/gateway.git" },
            { name: "gateway", url: "https://git.example/harbor/gateway-copy.git" },
          ],
        },
        "/tmp/repo-atlas.yaml",
      ),
    ).toThrow(/Duplicate repo name/);
    expect(() =>
      parseRepoAtlasConfig(
        {
          repos: [
            { name: "orders", url: "https://git.example/harbor/orders.git" },
            { name: "Orders", url: "https://git.example/harbor/orders-copy.git" },
          ],
        },
        "/tmp/repo-atlas.yaml",
      ),
    ).toThrow(/Duplicate repo name/);
    expect(() =>
      parseRepoAtlasConfig({ repos: [{ name: ".git", url: "https://git.example/harbor/git.git" }] }, "/tmp/repo-atlas.yaml"),
    ).toThrow(/reserved folder name/);
  });

  it("rejects URLs and refs that start with '-'", () => {
    expect(() =>
      parseRepoAtlasConfig({ repos: [{ name: "evil", url: "--upload-pack=touch pwned" }] }, "/tmp/repo-atlas.yaml"),
    ).toThrow(/must not start with "-"/);
    expect(() =>
      parseRepoAtlasConfig(
        { repos: [{ name: "gateway", url: "https://git.example/harbor/gateway.git", ref: "-evil" }] },
        "/tmp/repo-atlas.yaml",
      ),
    ).toThrow(/must not start with "-"/);
  });

  it("redacts credentials in URLs and log text", () => {
    expect(redactUrl("https://alice:s3cret-token@git.example/harbor/gateway.git")).toBe(
      "https://***@git.example/harbor/gateway.git",
    );
    expect(redactUrl("ssh://git@git.example/harbor/notifications.git")).toBe(
      "ssh://git@git.example/harbor/notifications.git",
    );
    expect(redactSecrets("fatal: could not read from https://alice:s3cret-token@git.example/harbor/gateway.git")).not.toContain(
      "s3cret-token",
    );
    expect(redactUrl("https://git.example/harbor/gateway.git?token=s3cret-token&access_token=abc&key=k&secret=s&password=p&auth=a")).toBe(
      "https://git.example/harbor/gateway.git?token=***&access_token=***&key=***&secret=***&password=***&auth=***",
    );
  });
});

describe("sync CLI flags", () => {
  it("prints help to stdout and exits 0", async () => {
    const io = captureIo();
    const code = await runCli(["node", "repo-atlas", "sync", "--help"], io.io);
    expect(code).toBe(0);
    expect(io.stdout).toContain("repo-atlas sync");
    expect(io.stderr).toBe("");
  });

  it("rejects unknown flags and missing flag values", async () => {
    const unknown = captureIo();
    expect(await runCli(["node", "repo-atlas", "sync", "--nope"], unknown.io)).toBe(1);
    expect(unknown.stderr).toContain("Unknown flag");

    for (const flag of ["--config", "--workspace", "--vault", "--html", "--only", "--concurrency", "--out"]) {
      const io = captureIo();
      const code = await runCli(["node", "repo-atlas", "sync", flag], io.io);
      expect(code).toBe(1);
      expect(io.stderr).toContain(`Missing value for ${flag}`);
    }
  });

  it("fails clearly for missing or corrupt config", async () => {
    const missing = captureIo();
    expect(await runCli(["node", "repo-atlas", "sync", "--config", "/tmp/does-not-exist-repo-atlas.yaml"], missing.io)).toBe(1);
    expect(missing.stderr).toMatch(/not found|No config file/);

    const dir = await mkdtemp(path.join(os.tmpdir(), "repo-atlas-bad-config-"));
    const corrupt = path.join(dir, "repo-atlas.yaml");
    await writeFile(corrupt, "repos: [\n  - name: gateway\n", "utf8");
    const bad = captureIo();
    expect(await runCli(["node", "repo-atlas", "sync", "--config", corrupt], bad.io)).toBe(1);
    expect(bad.stderr).toMatch(/Could not parse config/);
  });
});
