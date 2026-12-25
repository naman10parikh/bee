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
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Queue } from "bullmq";
import { WorkerHandle } from "../src/backend/queue.js";
import { openDedupStore } from "../src/db/dedup.js";
import { DETECTORS } from "../src/backend/audit/detectors.js";
import { BEE_CLI, REPO_ROOT } from "./_lib.mjs";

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

    // bee audit must flag an on("message") consumer that has no idempotency (P-X1), and must
    // not take json("message") for one.
    const consumer = 'channel.on("message", async (m) => {\n  await chargeCard(m);\n});\n';
    const px1 = DETECTORS.find((d) => d.pitfall === "P-X1");
    const consumerHits = px1?.test(consumer, "consumer.js").length;
    const jsonHits = px1?.test('res.json("message");\n', "route.js").length;
    if (consumerHits !== 1 || jsonHits !== 0) return { pass: false, detail: `P-X1 findings: on("message") consumer=${consumerHits} (must be 1), json("message")=${jsonHits} (must be 0)` };

    // A bare --queue or --db (an unset shell variable) must be refused, not read as "true".
    for (const [name, argv] of [
      ["queue", ["--queue", "--db", ":memory:"]],
      ["db", ["--queue", "g1-bare", "--db"]],
    ]) {
      const cwd = mkdtempSync(join(tmpdir(), "bee-eval-bare-"));
      const bare = spawnSync(process.execPath, [BEE_CLI, "worker", ...argv, "--drain", "--timeout", "500", "--redis", "redis://127.0.0.1:1"], { encoding: "utf8", timeout: 15_000, cwd });
      rmSync(cwd, { recursive: true, force: true });
      if (bare.status !== 1 || !bare.stderr.includes(`--${name} needs a value`)) {
        return { pass: false, detail: `bee worker with a bare --${name} was not refused (exit ${bare.status})` };
      }
    }

    // Jobs in a paused queue are still waiting, so a drain must not call the queue drained.
    // No Redis: the counts are faked and port 1 refuses.
    const realCounts = Queue.prototype.getJobCounts;
    Queue.prototype.getJobCounts = async () => ({ waiting: 0, active: 0, delayed: 0, paused: 2 });
    try {
      const conn = { connection: { host: "127.0.0.1", port: 1, maxRetriesPerRequest: null, retryStrategy: () => null } };
      const drained = await WorkerHandle.prototype.drain.call({ queueName: "g1-paused", conn }, { timeoutMs: 400, idleMs: 100 });
      if (drained) return { pass: false, detail: "drain reported a paused queue with 2 jobs as drained" };
    } finally {
      Queue.prototype.getJobCounts = realCounts;
    }

    // The live-boot variant of this gate reads its key from .env: quotes and a comment are not
    // part of the key, and a placeholder means no key (skip, exit 0). No network: a copy of the
    // script runs in a temporary folder with a fake e2b package that reports the key it was given.
    const bootRoot = mkdtempSync(join(tmpdir(), "bee-eval-boot-"));
    try {
      const bootDir = join(bootRoot, "src", "backend", "sandbox");
      const fakeE2b = join(bootRoot, "node_modules", "e2b");
      mkdirSync(bootDir, { recursive: true });
      mkdirSync(fakeE2b, { recursive: true });
      copyFileSync(join(REPO_ROOT, "src", "backend", "sandbox", "boot.mjs"), join(bootDir, "boot.mjs"));
      writeFileSync(join(fakeE2b, "package.json"), '{"name":"e2b","version":"0.0.0","type":"module","main":"index.js"}');
      writeFileSync(join(fakeE2b, "index.js"), 'export const Sandbox = { create: async () => { throw new Error("KEY[" + process.env.E2B_API_KEY + "]"); } };\n');
      const boot = (/** @type {string} */ value) => {
        writeFileSync(join(bootRoot, ".env"), `E2B_API_KEY=${value}\n`);
        return spawnSync(process.execPath, [join(bootDir, "boot.mjs")], { encoding: "utf8", timeout: 15_000, env: { ...process.env, E2B_API_KEY: "" } });
      };
      const fakeKey = "e2b_0123456789abcdef0123456789abcdef";
      for (const value of [fakeKey, `"${fakeKey}"`, `'${fakeKey}'`, `${fakeKey} # my key`]) {
        if (!boot(value).stderr.includes(`KEY[${fakeKey}]`)) return { pass: false, detail: `sandbox boot did not pass the bare key on for E2B_API_KEY=${value}` };
      }
      for (const value of ["e2b_***", "e2b_xxxxxxxxxxxxxxxx", '"your-e2b-api-key"', "# get one from e2b.dev"]) {
        const r = boot(value);
        if (r.status !== 0 || !r.stdout.includes('"skipped":true')) return { pass: false, detail: `sandbox boot took the placeholder ${value} as a key (exit ${r.status})` };
      }
    } finally {
      rmSync(bootRoot, { recursive: true, force: true });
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
      // A flag with no value (an unset shell variable) must be refused before Redis is tried.
      const enqueueError = (/** @type {string[]} */ args) =>
        spawnSync(process.execPath, [BEE_CLI, "enqueue", ...args, "--redis", "redis://127.0.0.1:1"], { encoding: "utf8", timeout: 15_000 }).stderr;
      const missingRefused =
        /requires --queue/.test(enqueueError(["--queue", "--data", "{}"])) &&
        /--data needs a value/.test(enqueueError(["--queue", "g1-missing", "--data", "--id", "order-1"])) &&
        /--id needs a value/.test(enqueueError(["--queue", "g1-missing", "--id", ""]));
      const pass = wonFirst === true && wonSecond === false && effects === 1 && total === 1 && drainFailsFast && missingRefused;
      return {
        pass,
        detail: `first claim won=${wonFirst}, duplicate claim won=${wonSecond} (must be false), effect rows for key=${effects} (must be 1), total effects=${total}; drain with Redis down exits 1 in time=${drainFailsFast}; enqueue refuses a missing queue, data or id value=${missingRefused}`,
      };
    } finally {
      db.close();
    }
  },
};

export default task;
