// `bee enqueue --id` with no value must be refused, never turned into the shared key "true".
// Needs no Redis: the check runs before any connection (the port below is closed on purpose).

import { test, expect } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

test("enqueue refuses --id with no value", () => {
  const r = spawnSync(
    process.execPath,
    [join(REPO, "bin", "bee.js"), "enqueue", "--queue", "q", "--redis", "redis://127.0.0.1:1", "--data", "{}", "--id", "--json"],
    { encoding: "utf8", timeout: 30_000 },
  );
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("--id needs a value");
  expect(r.stdout).toBe("");
});
