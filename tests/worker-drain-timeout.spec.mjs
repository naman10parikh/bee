// `bee worker --drain` must not report success when the timeout beats the queue.
// Needs a Redis on REDIS_URL (CI provides redis:7); skips when none answers.

import { test, expect } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";
const bee = (...argv) =>
  spawnSync(process.execPath, [join(REPO, "bin", "bee.js"), ...argv, "--redis", REDIS_URL, "--json"], {
    encoding: "utf8",
    timeout: 30_000,
  });

function redisReachable() {
  const u = new URL(REDIS_URL);
  return new Promise((resolve) => {
    const s = connect({ host: u.hostname, port: Number(u.port || 6379) }, () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(false));
  });
}

test("worker --drain exits non-zero when it times out before the queue is empty", async () => {
  test.skip(!(await redisReachable()), "no Redis reachable");
  const queue = `drain-timeout-${process.pid}-${Date.now()}`;
  const dir = mkdtempSync(join(tmpdir(), "bee-drain-"));
  try {
    // A poison job still has retries left when the 1 ms budget runs out.
    const e = bee("enqueue", "--queue", queue, "--id", "poison-1", "--data", '{"fail":true}');
    expect(e.status).toBe(0);
    const w = bee("worker", "--queue", queue, "--drain", "--timeout", "1", "--db", join(dir, "dedup.sqlite"));
    expect(w.status).toBe(1);
    expect(JSON.parse(w.stdout).drained).toBe(false);
    // An empty queue is drained, even when the timeout is shorter than the 600 ms idle window.
    const empty = bee("worker", "--queue", `${queue}-empty`, "--drain", "--timeout", "500", "--db", join(dir, "dedup.sqlite"));
    expect(empty.status).toBe(0);
    expect(JSON.parse(empty.stdout).drained).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
