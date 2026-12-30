// `bee enqueue` must refuse an option it does not have. Dropping it would enqueue an empty job (`--payload`), or one
// that takes the key of its payload (`--job-id`), so an unrelated job counts as its duplicate and is lost.
// Needs no Redis: the check runs before any connection (the port below is closed on purpose).

import { test, expect } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const DOWN = "redis://127.0.0.1:1";

for (const extra of [["--payload", '{"to":"a"}'], ["--job-id", "order-7"], ["-id", "order-7"], ["--id", "order", "7"]]) {
  test(`enqueue refuses ${extra.join(" ")}`, () => {
    const args = ["enqueue", "--queue", "q", "--data", '{"amount":100}', "--redis", DOWN, ...extra];
    const r = spawnSync(process.execPath, [join(REPO, "bin", "bee.js"), ...args], { encoding: "utf8", timeout: 30_000 });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("not an option of bee enqueue");
    expect(r.stdout).toBe("");
  });
}

test("the MCP enqueue tool refuses an argument it does not have", () => {
  const params = { name: "enqueue", arguments: { queue: "q", payload: { to: "a" }, redis: DOWN } };
  const r = spawnSync(process.execPath, [join(REPO, "src", "backend", "mcp", "server.js")], {
    encoding: "utf8",
    timeout: 30_000,
    input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params })}\n`,
  });
  expect(JSON.parse(r.stdout).error?.message).toContain("enqueue has no argument payload");
});
