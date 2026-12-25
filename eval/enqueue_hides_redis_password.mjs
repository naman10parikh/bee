// `bee enqueue` names the Redis it could not reach, never the password in REDIS_URL:
// that stderr ends up in CI logs and in the MCP tool reply an agent reads.
//
// HERMETIC: no live Redis. Port 1 on this machine refuses the connection.
// Run: node eval/enqueue_hides_redis_password.mjs

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { BEE_CLI } from "./_lib.mjs";

const down = spawnSync(process.execPath, [BEE_CLI, "enqueue", "--queue", "down", "--data", "{}"], {
  env: { ...process.env, REDIS_URL: "redis://:dummy-pass@127.0.0.1:1" },
  encoding: "utf8",
  timeout: 60_000,
});

assert.equal(down.status, 1, `enqueue must exit 1 when Redis is down (stderr: ${down.stderr})`);
assert.match(down.stderr, /cannot reach Redis at redis:\/\/.*127\.0\.0\.1:1 /);
assert.ok(!down.stderr.includes("dummy-pass"), "the REDIS_URL password was printed to stderr");

process.stdout.write("PASS  bee enqueue hides the REDIS_URL password when Redis is down\n");
