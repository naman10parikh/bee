// A bee command that exits 1 must be logged as an error in logs/runs.jsonl, never as "ok".

import { test, expect } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

/** Run bee, then return its exit code and the newest run-log row for that command. */
function runAndReadRow(argv) {
  const r = spawnSync(process.execPath, [join(REPO, "bin", "bee.js"), ...argv], { encoding: "utf8", timeout: 30_000 });
  const row = readFileSync(join(REPO, "logs", "runs.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((e) => e.command === argv[0])
    .pop();
  return { status: r.status, outcome: row.outcome };
}

test("the run log records a failed command as an error", () => {
  expect(runAndReadRow(["explain", "P-NOPE"])).toEqual({ status: 1, outcome: "error" });
  expect(runAndReadRow(["explain", "P-X5"])).toEqual({ status: 0, outcome: "ok" });
});
