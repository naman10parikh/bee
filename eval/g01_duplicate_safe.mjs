// G1 — Duplicate-safe worker (S-9 / O-1/O-2). Re-enqueue the SAME idempotency key;
// the effect row count stays 1 (the DB UNIQUE constraint absorbs the duplicate).
//
// L1 structural assertion, CI-blocking (= the acceptance test, E2). HERMETIC here:
// the live-Redis lifecycle proof is eval/acceptance.mjs (E2); this L1 task asserts the
// load-bearing primitive directly — two claims of one key on an in-memory SQLite
// dedup store collapse to exactly one effect. No self-grading: the gate is the
// effect-count assertion.

import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDedupStore } from "../src/db/dedup.js";
import { BEE_CLI } from "./_lib.mjs";

// A second process that holds the write lock on the ledger for 400 ms.
const HOLD_LOCK = `
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.argv[1]);
db.exec("BEGIN IMMEDIATE");
console.log("locked");
setTimeout(() => { db.exec("COMMIT"); db.close(); }, 400);
`;

/** @type {import("./runner.mjs").GoldenTask} */
const task = {
  id: "G1",
  level: 1,
  ciBlocking: true,
  sids: ["S-9"],
  title: "Duplicate-safe — re-claim the same key → effect count stays 1 (DB unique constraint)",
  async run() {
    // A claim must WAIT for another process's write lock, not throw "database is locked".
    const dir = mkdtempSync(join(tmpdir(), "bee-eval-busy-"));
    const file = join(dir, "dedup.sqlite");
    const shared = openDedupStore(file);
    const holder = spawn(process.execPath, ["--input-type=module", "-e", HOLD_LOCK, file], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const locked = await Promise.race([once(holder.stdout, "data").then(() => true), once(holder, "exit").then(() => false)]);
      if (!locked) return { pass: false, detail: "the lock-holding process exited before it took the lock" };
      if (!shared.claim("busy-1", "accept", "h")) return { pass: false, detail: "first claim under a held lock was lost" };
    } finally {
      holder.kill();
      shared.close();
      rmSync(dir, { recursive: true, force: true });
    }

    const db = openDedupStore(":memory:");
    try {
      const key = "order-42";
      const wonFirst = db.claim(key, "accept", "h");
      const wonSecond = db.claim(key, "accept", "h"); // DUPLICATE — must be a no-op effect
      const effects = db.effectCount(key);
      const total = db.totalEffects();
      // A one-shot drain with Redis down must fail soon after its timeout, not hang.
      // No Redis: port 1 refuses.
      const down = spawnSync(
        process.execPath,
        [BEE_CLI, "worker", "--queue", "g1-down", "--drain", "--timeout", "1000", "--redis", "redis://127.0.0.1:1", "--db", ":memory:", "--json"],
        { encoding: "utf8", timeout: 15_000 },
      );
      const drainFailsFast = down.status === 1 && /Redis did not answer/.test(down.stderr);
      const pass = wonFirst === true && wonSecond === false && effects === 1 && total === 1 && drainFailsFast;
      return {
        pass,
        detail: `first claim won=${wonFirst}, duplicate claim won=${wonSecond} (must be false), effect rows for key=${effects} (must be 1), total effects=${total}; drain with Redis down exits 1 in time=${drainFailsFast}`,
      };
    } finally {
      db.close();
    }
  },
};

export default task;
