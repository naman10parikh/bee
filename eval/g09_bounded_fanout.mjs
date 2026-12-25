// G9 — Unbounded fan-out exhausts the pool (S-19 / P-X8). `Promise.all` over thousands
// of children saturates the DB connection pool / sockets. RESOLUTION: bound concurrency
// (p-limit) + an idempotent durable JOIN.
//
// L2 behavioral binary, CI-blocking. HERMETIC: `bee audit` flags the SEEDED-BROKEN
// worker's `Promise.all(job.data.items.map(...))` as P-X8; bee's OWN generated layers
// do NOT ship an unbounded Promise.all fan-out → audit finds ZERO P-X8. No
// self-grading: the gate is broken=flagged, generated=clean.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BEE_CLI, runBee, scaffoldAndAudit, auditDir, BROKEN_FIXTURE } from "./_lib.mjs";

/** @type {import("./runner.mjs").GoldenTask} */
const task = {
  id: "G9",
  level: 2,
  ciBlocking: true,
  sids: ["S-19"],
  title: "Unbounded fan-out → bounded + join — broken Promise.all flagged P-X8; generated clean",
  async run() {
    const broken = await auditDir(BROKEN_FIXTURE);
    const brokenFlagged = (broken?.findings ?? []).some((/** @type {any} */ f) => f.pitfall === "P-X8");

    // bee's OWN bullmq + inngest scaffolds must NOT ship an unbounded Promise.all map.
    const bull = await scaffoldAndAudit("bullmq");
    const bullPX8 = (bull.audit?.findings ?? []).filter((/** @type {any} */ f) => f.pitfall === "P-X8").length;
    bull.cleanup();
    const inn = await scaffoldAndAudit("inngest");
    const innPX8 = (inn.audit?.findings ?? []).filter((/** @type {any} */ f) => f.pitfall === "P-X8").length;
    inn.cleanup();

    // "Clean" must mean "scanned and clean": a directory with nothing to scan is an error.
    const emptyDir = mkdtempSync(join(tmpdir(), "bee-eval-empty-"));
    const empty = await runBee(["audit", emptyDir, "--json"]);
    rmSync(emptyDir, { recursive: true, force: true });
    const emptyRefused = empty.code === 1;

    // A second directory must be refused, not skipped in silence.
    const cleanDir = mkdtempSync(join(tmpdir(), "bee-eval-clean-"));
    writeFileSync(join(cleanDir, "ok.js"), "export {};\n");
    const two = await runBee(["audit", cleanDir, BROKEN_FIXTURE, "--json"]);
    rmSync(cleanDir, { recursive: true, force: true });
    if (two.code !== 1) return { pass: false, detail: `audit of a clean and a broken directory exited ${two.code} (must be 1: only one is scanned)` };

    // `bee audit .` must name a hidden path as it is on disk, with its leading dot.
    const hiddenDir = mkdtempSync(join(tmpdir(), "bee-eval-hidden-"));
    mkdirSync(join(hiddenDir, ".jobs"));
    writeFileSync(join(hiddenDir, ".jobs", "fan.js"), "await Promise.all(items.map(run));\n");
    const hidden = spawnSync(process.execPath, [BEE_CLI, "audit", ".", "--json"], { cwd: hiddenDir, encoding: "utf8", timeout: 15_000 });
    rmSync(hiddenDir, { recursive: true, force: true });
    const hiddenFile = JSON.parse(hidden.stdout).findings[0]?.file;
    if (hiddenFile !== join(".jobs", "fan.js")) return { pass: false, detail: `bee audit . reported ${hiddenFile} (must be .jobs/fan.js)` };

    const pass = brokenFlagged && bullPX8 === 0 && innPX8 === 0 && emptyRefused;
    return {
      pass,
      detail: `broken unbounded Promise.all flagged P-X8=${brokenFlagged}; generated bullmq P-X8=${bullPX8}, inngest P-X8=${innPX8} (both must be 0 — bounded fan-out); audit of an empty directory is an error=${emptyRefused}`,
    };
  },
};

export default task;
