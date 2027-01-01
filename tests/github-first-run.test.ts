import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listGithubRepos } from "../src/firstrun/github.js";
import { runInit } from "../src/firstrun/init.js";

describe("GitHub org listing", () => {
  it("lists organization repositories and writes them during init", async () => {
    const server = createServer((req, res) => {
      if (req.url?.startsWith("/orgs/acme/repos")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            { name: "orders", clone_url: "https://github.com/acme/orders.git", private: false, archived: false },
            { name: "legacy", clone_url: "https://github.com/acme/legacy.git", private: false, archived: true },
          ]),
        );
        return;
      }
      res.writeHead(404);
      res.end("missing");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected TCP address");
    }
    const apiBaseUrl = `http://127.0.0.1:${address.port}`;
    try {
      const repos = await listGithubRepos({
        owner: "acme",
        token: "test-token",
        apiBaseUrl,
      });
      expect(repos.map((repo) => repo.name)).toEqual(["orders"]);

      const cwd = await mkdtemp(path.join(os.tmpdir(), "atlas-init-gh-"));
      const io = {
        stdout: { write() {} },
        stderr: { write() {} },
      };
      const previous = process.cwd();
      process.chdir(cwd);
      try {
        const code = await runInit(
          {
            cwd,
            github: "acme",
            token: "test-token",
            force: false,
            fetchImpl: (input, init) => fetch(String(input).replace("https://api.github.com", apiBaseUrl), init),
          },
          io,
        );
        expect(code).toBe(0);
      } finally {
        process.chdir(previous);
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });

  it("maps rate-limit responses to an actionable error", async () => {
    await expect(
      listGithubRepos({
        owner: "acme",
        token: "test-token",
        fetchImpl: async () =>
          new Response("slow down", {
            status: 403,
            headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893456000" },
          }),
      }),
    ).rejects.toThrow(/rate limit/i);
  });
});
