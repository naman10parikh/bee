// G6 — The infinite stall loop (S-1 / P-B3 / O-10). A BullMQ scheduler job stalls
// forever; `maxStalledCount` has no effect pre-5.78.1, never dead-letters. RESOLUTION:
// upgrade ≥5.78.1 + idempotent handler + lockDuration > job + the cap applies to
// schedulers.
//
// L1 structural assertion, CI-blocking. HERMETIC: `bee check --below-floor 5.76.8`
// reports below the S-1 floor; bee's OWN scaffolded BullMQ layer pins ≥5.78.1; and
// `bee audit` flags the broken fixture's `^5.76.8` as P-B3 (the pre-floor stall bug).
// No self-grading: the gate is the version-floor checks + the audit finding.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnrecoverableError } from "bullmq";
import { startWorker } from "../src/backend/queue.js";
import { pinRule } from "./generated_inputs.mjs";
import { BEE_CLI, REPO_ROOT, runBee, scaffoldAndAudit, auditDir, BROKEN_FIXTURE } from "./_lib.mjs";

const FLOOR = "5.78.1"; // the S-1 stall-loop fix floor

/** @type {import("./runner.mjs").GoldenTask} */
const task = {
  id: "G6",
  level: 1,
  ciBlocking: true,
  sids: ["S-1"],
  title: "BullMQ stall-floor — ≥5.78.1 pinned; <5.78.1 reported below S-1 floor (P-B3)",
  async run() {
    // 1) `bee check --below-floor 5.76.8` flags it below the S-1 floor. `--offline`
    //    keeps the eval hermetic + fast (the floor check is network-free; the online
    //    drift sweep is the RSI loop's job, D2).
    const below = await runBee(["check", "--below-floor", "5.76.8", "--offline", "--json"]);
    const belowData = below.json;
    const flaggedBelow = Boolean(belowData) && Array.isArray(belowData.belowFloor) && belowData.belowFloor.some((/** @type {any} */ b) => /bullmq/i.test(b.pkg ?? "") && (b.floor === FLOOR || /5\.78/.test(JSON.stringify(b))));

    //    An empty version (an unset variable) is an error, never a pass.
    const emptyVersion = await runBee(["check", "--below-floor", "", "--offline", "--json"]);
    const emptyRefused = emptyVersion.code === 1;

    //    The text output must say what to do, with no "undefined" in it.
    const belowText = await runBee(["check", "--below-floor", "5.76.8"]);
    if (belowText.stdout.includes("undefined") || !belowText.stdout.includes(`Upgrade to ≥${FLOOR}`)) {
      return { pass: false, detail: `bee check --below-floor text output is wrong: ${belowText.stdout}` };
    }

    // 2) bee's OWN scaffolded BullMQ layer pins ≥5.78.1 (exact, not floating).
    const { outDir, audit, cleanup } = await scaffoldAndAudit("bullmq");
    const scaffoldDeadLettersStall = /UnrecoverableError/.test(readFileSync(join(outDir, "worker.js"), "utf8"));
    // The scaffolded package.json must NOT trip P-B3 (it pins exactly 5.78.1) or P-B1.
    const genPB3 = (audit?.findings ?? []).filter((/** @type {any} */ f) => f.pitfall === "P-B3").length;
    const genPB1 = (audit?.findings ?? []).filter((/** @type {any} */ f) => f.pitfall === "P-B1").length;
    cleanup();
    const scaffoldAtFloor = genPB3 === 0 && genPB1 === 0;

    // The generators must refuse to replace a file the user already has.
    {
      const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const dir = mkdtempSync(join(tmpdir(), "bee-eval-keep-"));
      try {
        writeFileSync(join(dir, "package.json"), "mine");
        writeFileSync(join(dir, "README.md"), "mine");
        const s = await runBee(["scaffold", "--provider", "bullmq", "--out", dir, "--json"]);
        const w = await runBee(["wire-webhook", "--provider", "stripe", "--out", dir, "--json"]);
        const kept = ["package.json", "README.md"].every((f) => readFileSync(join(dir, f), "utf8") === "mine");
        if (!kept || s.code === 0 || w.code === 0) {
          return { pass: false, detail: `a generator replaced an existing file (kept=${kept}, exit codes ${s.code},${w.code})` };
        }
        // A bare --out (an unset shell variable) must be refused, not read as a folder named "true".
        for (const args of [["scaffold", "--provider", "bullmq", "--out"], ["wire-webhook", "--provider", "stripe", "--out"]]) {
          const bare = spawnSync(process.execPath, [BEE_CLI, ...args], { cwd: dir, encoding: "utf8", timeout: 15_000 });
          if (bare.status !== 1 || existsSync(join(dir, "true"))) return { pass: false, detail: `bee ${args.join(" ")} with no folder was not refused (exit ${bare.status})` };
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 3) the broken fixture's `^5.76.8` IS flagged P-B3 (below the floor).
    const broken = await auditDir(BROKEN_FIXTURE);
    const brokenFlagged = (broken?.findings ?? []).some((/** @type {any} */ f) => f.pitfall === "P-B3");

    //    P-B1 on generated versions: every way to write a version that is not one exact version.
    const unpinned = await pinRule();
    if (unpinned) return { pass: false, detail: unpinned };

    // 4) a job that stalled past the cap fails on attempt 1 of 3, and must still dead-letter.
    //    No Redis: port 1 refuses, and we hand the worker the event BullMQ would emit.
    const handle = startWorker({ queue: "g6-stall", redisUrl: "redis://127.0.0.1:1", dbPath: ":memory:" });
    handle.worker.on("error", () => {});
    handle.dlqQueue.on("error", () => {});
    const stalledJob = /** @type {any} */ ({ id: "stalled-1", attemptsMade: 1, data: {}, opts: { attempts: 3, jobId: "stalled-1" } });
    handle.worker.emit("failed", stalledJob, new UnrecoverableError("job stalled more than allowable limit"), "active");
    const stallDeadLettered = handle.stats.deadLettered === 1;
    await handle.close();

    // 5) the pin gate must block an Edit that floats the pin even when new_string carries
    //    only the version, not the lib name. The npm package ships eval/ without hooks/.
    const pinGate = join(REPO_ROOT, "hooks", "pin-exact-gate.sh");
    if (existsSync(pinGate)) {
      const pinDir = mkdtempSync(join(tmpdir(), "bee-eval-pin-"));
      const pinFile = join(pinDir, "package.json");
      writeFileSync(pinFile, '{\n  "dependencies": {\n    "bullmq": "5.78.1"\n  }\n}\n');
      const gate = spawnSync("bash", [pinGate], {
        input: JSON.stringify({ tool_name: "Edit", tool_input: { file_path: pinFile, old_string: '"5.78.1"', new_string: '"^5.78.1"' } }),
        env: { ...process.env, CLAUDE_PROJECT_DIR: pinDir },
        encoding: "utf8",
      });
      rmSync(pinDir, { recursive: true, force: true });
      if (gate.status !== 2) return { pass: false, detail: `pin gate exited ${gate.status} on a version-only Edit to ^5.78.1 (must be 2)` };
    }

    const pass = flaggedBelow && emptyRefused && scaffoldAtFloor && brokenFlagged && stallDeadLettered && scaffoldDeadLettersStall;
    return {
      pass,
      detail: `bee check 5.76.8 → below S-1 floor=${flaggedBelow}; empty version refused=${emptyRefused}; scaffold pins ≥${FLOOR} (P-B3=${genPB3},P-B1=${genPB1})=${scaffoldAtFloor}; broken ^5.76.8 flagged P-B3=${brokenFlagged}; job stalled past the cap dead-letters: worker=${stallDeadLettered}, scaffold=${scaffoldDeadLettersStall}`,
    };
  },
};

export default task;
