// The RSI loop must exit 1 when a step fails and 0 when none does, because the scheduled
// job reads only the exit code. HERMETIC: a copy of the loop runs in a temp dir against a
// stand-in bee CLI, so there is no network, no Redis and no write to this repo's logs/.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "./_lib.mjs";

// Every command is healthy, except that `eval` exits with STUB_EVAL_EXIT.
const STUB_BEE = `
console.log(JSON.stringify({ checked: 0, online: true, stale: [], belowFloor: [], withinLimit: true }));
if (process.argv[2] === "eval") process.exitCode = Number(process.env.STUB_EVAL_EXIT);
`;

/**
 * Run a copy of the loop against the stand-in CLI.
 * @param {number} evalExit - the exit code of the stand-in `bee eval`
 * @returns {{ status: number|null, report: any }}
 */
function runLoop(evalExit) {
  const dir = mkdtempSync(join(tmpdir(), "bee-eval-rsi-"));
  try {
    for (const d of ["bin", "brain", "workflows"]) mkdirSync(join(dir, d));
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    writeFileSync(join(dir, "bin", "bee.js"), STUB_BEE);
    writeFileSync(join(dir, "brain", "TOOL-MATRIX.md"), "bullmq 5.78.1\n");
    const loop = join(dir, "workflows", "rsi.workflow.js");
    copyFileSync(join(REPO_ROOT, "workflows", "rsi.workflow.js"), loop);
    const r = spawnSync(process.execPath, [loop, "--deterministic", "--json"], {
      encoding: "utf8",
      env: { ...process.env, STUB_EVAL_EXIT: String(evalExit) },
    });
    return { status: r.status, report: JSON.parse(r.stdout) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** @param {any} report @returns {string[]} the names of the failed steps */
const failedSteps = (report) => report.steps.filter((/** @type {any} */ s) => !s.ok).map((/** @type {any} */ s) => s.name);

test("a red eval fails the RSI loop, and the report is still printed", () => {
  const { status, report } = runLoop(1);
  assert.deepEqual(failedSteps(report), ["run-eval-pyramid"]);
  assert.equal(status, 1);
});

test("a green run of the RSI loop exits 0", () => {
  const { status, report } = runLoop(0);
  assert.deepEqual(failedSteps(report), []);
  assert.equal(status, 0);
});
