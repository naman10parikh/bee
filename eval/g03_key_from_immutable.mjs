// G3 — Idempotency key derived from IMMUTABLE data (S-2 / P-X4). The classic bug: a
// key computed from a refactor-fragile field double-fires in prod (passed in dev,
// Inngest #2307). RESOLUTION: derive from immutable identity + TEST that two identical
// events collapse to exactly one effect.
//
// L2 behavioral binary, CI-blocking. HERMETIC: two identical event payloads run
// through bee's deriveKey → the SAME key → claimed on an in-memory dedup store →
// exactly one effect (2 events → 1 effect). A DIFFERENT event → a different key → its
// own effect. No self-grading: the gate is the effect-count over two identical events.

import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BEE_CLI, REPO_ROOT } from "./_lib.mjs";
import { RUNS, keyRule, redisUrlRule } from "./generated_inputs.mjs";
import { parseData } from "../src/backend/commands/enqueue.js";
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
      const serve = (/** @type {string} */ url) => spawnSync("bash", [join(root, "scripts", "serve.sh")], { env: { ...process.env, REDIS_URL: url }, encoding: "utf8", timeout: 15_000 });
      const served = serve("redis://:dummy-pass@127.0.0.1:1");
      const [ipv6, ipv6Port] = [serve("redis://[2001:db8::7]").stderr, serve("redis://:dummy-pass@[::1]:1/2").stderr];
      rmSync(root, { recursive: true, force: true });
      if (!ipv6.includes("at 2001:db8::7:6379 ") || !ipv6Port.includes("at ::1:1 ")) return { pass: false, detail: `serve.sh must read an IPv6 Redis address whole, and it printed: ${ipv6}${ipv6Port}` };
      if (served.stderr.includes("dummy-pass") || !served.stderr.includes("127.0.0.1:1")) return { pass: false, detail: "serve.sh must print the Redis host and never the REDIS_URL password" };
    }

    // Nor may `bee worker` print it when Redis refuses the login, because the raw error holds it. And a
    // drain with no timeout left must still end. A stand-in for Redis refuses every command.
    {
      const refusing = createServer((socket) => socket.on("error", () => {}).on("data", () => socket.write("-WRONGPASS invalid username-password pair\r\n"))).listen(0, "127.0.0.1");
      await once(refusing, "listening");
      const { port } = /** @type {import("node:net").AddressInfo} */ (refusing.address());
      const worker = spawn(process.execPath, [BEE_CLI, "worker", "--queue", "g3-login", "--db", ":memory:", "--drain", "--timeout", "0", "--redis", `redis://:dummy-pass@127.0.0.1:${port}`], { timeout: 15_000 });
      let printed = "";
      for (const stream of [worker.stdout, worker.stderr]) stream.on("data", (d) => (printed += d));
      const [code] = await once(worker, "close");
      refusing.close();
      const [leaked, explained] = ["dummy-pass", "WRONGPASS"].map((s) => printed.includes(s));
      if (code !== 1 || leaked || !explained) return { pass: false, detail: `bee worker --drain with a refused login: exit ${code} (must be 1, not a hang), password printed=${leaked}, reason printed=${explained}` };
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

    // The MCP server splits its input at the newline only: JSON allows U+2028 and U+2029 inside a text, and such
    // a request must get its answer. A name that every object has is no tool, no method and no profile.
    {
      const odd = `${"京".repeat(50_000)}\u2028\u2029`; // also longer than one chunk
      const call = (/** @type {string} */ name, /** @type {object} */ args) => ({ method: "tools/call", params: { name, arguments: args } });
      const requests = [{ id: odd, method: "ping" }, { id: "tool", ...call("toString", {}) }, { id: "method", method: "toString" }, { id: "profile", ...call("pick_tool", { profile: "constructor" }) }, { id: "digits", ...call("enqueue", { queue: "q", data: { n: "LONG" }, redis: "redis://127.0.0.1:1" }) }];
      const input = requests.map((r) => JSON.stringify({ jsonrpc: "2.0", ...r })).join("\n").replace('"LONG"', "0.12345678901234567"); // the last one has no newline
      const mcp = spawnSync(process.execPath, [join(REPO_ROOT, "src", "backend", "mcp", "server.js")], { input, encoding: "utf8", timeout: 15_000 });
      const replies = new Map(mcp.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l)).map((r) => [r.id, r]));
      const [ping, tool, method, profile, long] = requests.map((r) => replies.get(r.id));
      if (!/too many digits/.test(long?.error?.message ?? "")) return { pass: false, detail: `MCP enqueue took a number that JSON rounds: ${JSON.stringify(long)}` };
      if (!ping?.result || !tool?.error || !method?.error || !profile?.result?.isError) {
        return { pass: false, detail: `MCP server: a request with U+2028 in it was answered=${Boolean(ping?.result)}; an error for the tool toString=${Boolean(tool?.error)}, for the method toString=${Boolean(method?.error)}, for the profile constructor=${Boolean(profile?.result?.isError)} (all must be true)` };
      }
    }

    // Nor is it a command: exit 127, like any other unknown one.
    const noCommand = spawnSync(process.execPath, [BEE_CLI, "toString"], { encoding: "utf8", timeout: 15_000 });
    if (noCommand.status !== 127) return { pass: false, detail: `bee toString: exit ${noCommand.status} (must be 127)` };

    // JSON rounds a 19-digit id, so two posts would share one key: refuse it.
    let longIdRefused = false;
    try {
      parseData('{"post":1234567890123456789}');
    } catch {
      longIdRefused = true;
    }
    if (!longIdRefused) return { pass: false, detail: "--data with the number 1234567890123456789 was accepted, and it is read as 1234567890123456800" };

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
      // bare `%` is kept as written, with the characters after it.
      const password = (/** @type {string} */ url) => /** @type {any} */ (connectionOpts(url).connection).password;
      const passwordDecoded = password("redis://:p%40ss%2F1@localhost:6379") === "p@ss/1" && password("redis://:100%@localhost:6379") === "100%" && password("redis://:50%=x@localhost:6379") === "50%=x";

      // The rest of the URL counts too: TLS, the username and the database number.
      const full = /** @type {any} */ (connectionOpts("rediss://work%40er:pw@localhost:6380/2").connection);
      const plain = /** @type {any} */ (connectionOpts("redis://localhost:6379").connection);
      if (!full.tls || full.username !== "work@er" || full.db !== 2 || plain.tls || plain.username || plain.db) {
        return { pass: false, detail: `rediss:// URL gave tls=${Boolean(full.tls)}, username=${full.username}, db=${full.db} (must be true, work@er, 2), or a plain URL gained one of them` };
      }

      // An IPv6 host is used without its brackets, and a slash after the database number changes nothing.
      const ipv6 = /** @type {any} */ (connectionOpts("redis://[::1]:6379/2/").connection);
      if (ipv6.host !== "::1" || ipv6.db !== 2) return { pass: false, detail: `redis://[::1]:6379/2/ gave host=${ipv6.host}, db=${ipv6.db} (must be ::1 and 2)` };

      // The same rules on generated payloads and Redis URLs.
      const broken = (await keyRule()) || (await redisUrlRule());
      if (broken) return { pass: false, detail: broken };

      const pass = sameKey && differentKey && twoToOne && distinctEffect && total === 2 && passwordDecoded;
      return {
        pass,
        detail: `identical events → same key=${sameKey}; different event → different key=${differentKey}; 2 identical → 1 effect=${twoToOne}; distinct event → its own effect=${distinctEffect}; total effects=${total} (must be 2); encoded REDIS_URL password decoded=${passwordDecoded}; the key rule and the Redis URL rule held on ${RUNS} generated inputs each`,
      };
    } finally {
      db.close();
    }
  },
};

export default task;
