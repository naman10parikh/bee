// `bee enqueue` with Redis down names the server and never the password: this text goes to CI logs, and the MCP
// server hands it to the calling agent. A line break inside a password (a wrapped paste) is dropped by the URL
// parser, so such a URL works, and it must be hidden too. Needs no Redis: port 1 refuses.

import { test, expect } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

for (const [name, url] of [["plain", "redis://:dummy-pass@127.0.0.1:1"], ["with a line break", "redis://:dummy\n-pass@127.0.0.1:1"]]) {
  test(`enqueue hides a password: ${name}`, () => {
    const r = spawnSync(process.execPath, [join(REPO, "bin", "bee.js"), "enqueue", "--queue", "q", "--data", "{}"], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, REDIS_URL: url },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("cannot reach Redis at redis://***@127.0.0.1:1");
    expect(r.stderr).not.toContain("-pass");
  });

  test(`the MCP enqueue tool hides a password: ${name}`, () => {
    const params = { name: "enqueue", arguments: { queue: "q", redis: url } };
    const r = spawnSync(process.execPath, [join(REPO, "src", "backend", "mcp", "server.js")], {
      encoding: "utf8",
      timeout: 60_000,
      input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params })}\n`,
    });
    expect(JSON.parse(r.stdout).result.isError).toBe(true);
    expect(r.stdout).not.toContain("-pass");
  });
}
