// G3 — Idempotency key derived from IMMUTABLE data (S-2 / P-X4). The classic bug: a
// key computed from a refactor-fragile field double-fires in prod (passed in dev,
// Inngest #2307). RESOLUTION: derive from immutable identity + TEST that two identical
// events collapse to exactly one effect.
//
// L2 behavioral binary, CI-blocking. HERMETIC: two identical event payloads run
// through bee's deriveKey → the SAME key → claimed on an in-memory dedup store →
// exactly one effect (2 events → 1 effect). A DIFFERENT event → a different key → its
// own effect. No self-grading: the gate is the effect-count over two identical events.

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "./_lib.mjs";
import { connectionOpts, deriveKey } from "../src/backend/queue.js";
import { openDedupStore } from "../src/db/dedup.js";
import { findTool } from "../src/backend/mcp/tools.js";

/** @type {import("./runner.mjs").GoldenTask} */
const task = {
  id: "G3",
  level: 2,
  ciBlocking: true,
  sids: ["S-2"],
  title: "Key from immutable data — two identical events → exactly one effect (2→1)",
  async run() {
    // serve.sh must name the Redis host it tried, never the password in REDIS_URL.
    // A copy of the script with a stub server; port 1 refuses. The npm package ships
    // eval/ without scripts/.
    const serveScript = join(REPO_ROOT, "scripts", "serve.sh");
    if (existsSync(serveScript)) {
      const root = mkdtempSync(join(tmpdir(), "bee-eval-serve-url-"));
      for (const d of ["scripts", "eval", "web"]) mkdirSync(join(root, d));
      copyFileSync(serveScript, join(root, "scripts", "serve.sh"));
      writeFileSync(join(root, "eval", "eval-result.json"), "{}");
      writeFileSync(join(root, "web", "server.mjs"), "");
      const served = spawnSync("bash", [join(root, "scripts", "serve.sh")], {
        env: { ...process.env, REDIS_URL: "redis://:dummy-pass@127.0.0.1:1" },
        encoding: "utf8",
        timeout: 15_000,
      });
      rmSync(root, { recursive: true, force: true });
      if (served.stderr.includes("dummy-pass") || !served.stderr.includes("127.0.0.1:1")) return { pass: false, detail: "serve.sh must print the Redis host and never the REDIS_URL password" };
    }

    // The immutable domain identity of the event (NOT a refactor-fragile derived field).
    const eventA = { orderId: "ord_1001", customer: "cus_77", amount: 4200, ship: { city: "Pune", zip: "411001" } };
    const eventAClone = { customer: "cus_77", ship: { zip: "411001", city: "Pune" }, orderId: "ord_1001", amount: 4200 }; // same data, reordered keys
    const eventB = { orderId: "ord_1002", customer: "cus_88", amount: 999 };

    // deriveKey must produce the SAME key for identical data regardless of insertion
    // order (it hashes a canonicalized payload), so a benign refactor that reorders
    // fields does not break dedup.
    const kA = deriveKey(undefined, eventA);
    const kAClone = deriveKey(undefined, eventAClone);
    const kB = deriveKey(undefined, eventB);

    // An empty id must be refused, not swapped for a payload key, and the MCP tool must pass it on.
    let emptyIdRefused = false;
    try {
      deriveKey("", eventA);
    } catch {
      emptyIdRefused = true;
    }
    const mcpArgv = findTool("enqueue")?.argv({ queue: "q", id: "" }) ?? [];
    if (!emptyIdRefused || !mcpArgv.includes("--id")) {
      return { pass: false, detail: `empty id refused=${emptyIdRefused}; MCP enqueue passes it on=${mcpArgv.includes("--id")}` };
    }

    const db = openDedupStore(":memory:");
    try {
      const w1 = db.claim(kA, "orders", "p");
      const w2 = db.claim(kAClone, "orders", "p"); // identical event → must be a no-op
      const w3 = db.claim(kB, "orders", "p"); // a genuinely different event → its own effect

      const sameKey = kA === kAClone;
      const differentKey = kA !== kB;
      const twoToOne = w1 === true && w2 === false; // two identical events → one effect
      const distinctEffect = w3 === true; // a different event gets its own effect
      const total = db.totalEffects(); // exactly 2 (event A once, event B once)

      // A URL without redis:// must be refused, not read as localhost, even for a host named "redis".
      const bareHostRefused = ["redis.internal:6379", "redis:6379"].every((url) => {
        try {
          connectionOpts(url);
          return false;
        } catch {
          return true;
        }
      });
      if (!bareHostRefused) return { pass: false, detail: "a REDIS_URL without redis:// was read as localhost" };

      // The queue these keys go to must be reachable: an encoded password is decoded, and a
      // bare `%` is kept as written.
      const password = (/** @type {string} */ url) => /** @type {any} */ (connectionOpts(url).connection).password;
      const passwordDecoded = password("redis://:p%40ss%2F1@localhost:6379") === "p@ss/1" && password("redis://:100%@localhost:6379") === "100%";

      // The rest of the URL counts too: TLS, the username and the database number.
      const full = /** @type {any} */ (connectionOpts("rediss://work%40er:pw@localhost:6380/2").connection);
      const plain = /** @type {any} */ (connectionOpts("redis://localhost:6379").connection);
      if (!full.tls || full.username !== "work@er" || full.db !== 2 || plain.tls || plain.username || plain.db) {
        return { pass: false, detail: `rediss:// URL gave tls=${Boolean(full.tls)}, username=${full.username}, db=${full.db} (must be true, work@er, 2), or a plain URL gained one of them` };
      }

      const pass = sameKey && differentKey && twoToOne && distinctEffect && total === 2 && passwordDecoded;
      return {
        pass,
        detail: `identical events → same key=${sameKey}; different event → different key=${differentKey}; 2 identical → 1 effect=${twoToOne}; distinct event → its own effect=${distinctEffect}; total effects=${total} (must be 2); encoded REDIS_URL password decoded=${passwordDecoded}`,
      };
    } finally {
      db.close();
    }
  },
};

export default task;
