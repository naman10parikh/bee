// The queue core — `bee enqueue` + `bee worker` — THE acceptance path (PLAN §5).
//
// THE ONE INVARIANT made executable: at-least-once transport (BullMQ on Redis) +
// idempotent consumer (the worker) + dedupe store (the SQLite UNIQUE constraint,
// TTL = retry window). Every side effect carries a deterministic idempotency key
// enforced by a DB unique constraint; on a duplicate, the effect runs ONCE.
//
// Pitfalls honored here:
//  - P-B10: ioredis connection uses `maxRetriesPerRequest: null` (treat connection
//    loss as retryable, not job failure).
//  - O-9 / P-X6: retries use a jittered backoff (see ./backoff.js) — never bare
//    exponential.
//  - O-10 / S-1: a real, redrive-able DLQ (BullMQ only gives you a `failed` set;
//    bee writes the redrive UX on top) + `maxStalledCount` applies to ALL jobs.
//  - O-2: the effect is claimed through the DB unique constraint, so two workers
//    racing the same key produce exactly one effect.

import { Queue, Worker, QueueEvents } from "bullmq";
import { createHash } from "node:crypto";
import { openDedupStore } from "../db/dedup.js";
import { jitteredDelay } from "./backoff.js";

const DEFAULT_ATTEMPTS = 3;
// BullMQ uses ":" as its Redis key delimiter and rejects it in a queue NAME
// (P-B2 — colons in keys are a footgun). Use a "-" suffix for the DLQ queue.
const DLQ_SUFFIX = "-dlq";

/**
 * Build the ioredis connection options for BullMQ. P-B10: `maxRetriesPerRequest:null`
 * so a transient Redis socket drop is retried at the connection layer, not surfaced
 * as a job failure.
 *
 * `oneShot` is for the CLI commands that must terminate (`bee enqueue`): a bounded
 * `retryStrategy` + `connectTimeout` makes an unreachable Redis fail fast with a
 * clear error instead of retrying the initial connection FOREVER (the default
 * ioredis behavior would hang the `enqueue` process indefinitely — caught in
 * T-user QA). This does NOT touch `maxRetriesPerRequest:null`, so the long-running
 * worker keeps its P-B10 resilience (ride out blips, never drop a job).
 *
 * @param {string} [redisUrl]
 * @param {{ oneShot?: boolean }} [opts]
 * @returns {{ connection: object }}
 */
export function connectionOpts(redisUrl, opts = {}) {
  const url = redisUrl || process.env.REDIS_URL || "redis://localhost:6379";
  const u = new URL(url);
  // "host:6379" parses as a scheme with an empty host, which would mean localhost. A host
  // named "redis" even gives the right scheme, so look for the "//" too.
  if (!u.hostname && !/^rediss?:\/\//.test(u.href)) {
    throw new Error("the Redis URL must start with redis:// (for example redis://host:6379)");
  }
  // The login as written: in its own copy `URL` escapes characters such as "=".
  const login = /\/\/([^/?#]*)@/.exec(url)?.[1] ?? "";
  const colon = login.indexOf(":");
  /** @type {Record<string, unknown>} */
  const connection = {
    // A URL puts an IPv6 host in brackets; a socket needs it without them.
    host: u.hostname.replace(/^\[|\]$/g, ""),
    port: Number(u.port || 6379),
    // P-B10 — connection loss is retryable, not a job failure.
    maxRetriesPerRequest: null,
    ...(u.password ? { password: decodePassword(u.password, login.slice(colon + 1)) } : {}),
    // A username only counts with a password: Redis has no login by name alone.
    ...(u.username && u.password ? { username: decodePassword(u.username, login.slice(0, colon)) } : {}),
    ...(/^\/\d+\/?$/.test(u.pathname) ? { db: Number.parseInt(u.pathname.slice(1), 10) } : {}),
    ...(u.protocol === "rediss:" ? { tls: {} } : {}),
  };
  if (opts.oneShot) {
    // Give up after ~5 connection attempts (~1.5s total) so a one-shot CLI command
    // surfaces ECONNREFUSED instead of hanging. Worker path never sets this.
    connection.connectTimeout = 3000;
    connection.maxRetriesPerRequest = 3;
    connection.retryStrategy = (/** @type {number} */ times) =>
      times > 5 ? null : Math.min(times * 100, 500);
  }
  return { connection };
}

/**
 * `URL` keeps a password percent-encoded; Redis needs the real one. A password with a
 * bare `%` is not valid encoding, so it is used as written.
 * @param {string} encoded - the copy in `URL`
 * @param {string} written - the same text as it stands in the URL
 * @returns {string}
 */
function decodePassword(encoded, written) {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return written;
  }
}

/**
 * Print a queue error as one line. With no listener BullMQ prints the whole error object, and the one
 * for a refused login holds the password.
 * @param {Error & { code?: string }} err
 */
function logQueueError(err) {
  process.stderr.write(`[bee] queue error: ${err.message || err.code}\n`);
}

/**
 * Derive a deterministic idempotency key. Prefer the caller's `--id` (immutable,
 * O-7); else hash the immutable payload. NEVER a random per-attempt value (P-TE5).
 * @param {string|undefined} id
 * @param {unknown} data
 * @returns {string}
 */
export function deriveKey(id, data) {
  // An empty id is an unset variable, not "no id": a payload key would collapse unrelated jobs.
  if (id === "") throw new Error("the idempotency key (id) is empty; give it a value or leave it out");
  if (id) return id;
  // Sort the fields, so the same payload with its fields in another order keeps its key.
  const json = JSON.stringify(data ?? {}, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );
  return "auto-" + createHash("sha256").update(json).digest("hex").slice(0, 24);
}

/**
 * `bee enqueue` — add a job with an idempotency key. Re-enqueuing the SAME key is
 * duplicate-safe at the queue layer (BullMQ `jobId` collision is a no-op) AND the
 * worker enforces exactly-one-effect via the DB constraint.
 *
 * @param {{ queue: string, data: unknown, id?: string, redisUrl?: string }} opts
 * @returns {Promise<{ jobId: string, deduped: boolean, queue: string }>}
 */
export async function enqueue(opts) {
  const key = deriveKey(opts.id, opts.data);
  // oneShot: fail fast on an unreachable Redis (don't hang the CLI forever).
  const q = new Queue(opts.queue, connectionOpts(opts.redisUrl, { oneShot: true }));
  // Swallow the ioredis connection 'error' event so a dead Redis doesn't dump a raw
  // AggregateError stack to stderr — the rejected getJob/add promise below carries
  // the same error to the command's catch, which prints one clean line (T-user QA).
  q.on("error", () => {});
  try {
    // Detect a duplicate at enqueue time: if a job with this jobId already exists
    // (waiting/active/delayed/completed/failed), the second enqueue is a no-op.
    const existing = await q.getJob(key);
    const job = await q.add(opts.queue, opts.data, {
      jobId: key,
      attempts: DEFAULT_ATTEMPTS,
      // O-9: a jittered backoff (BullMQ "custom" strategy is wired in the worker;
      // here we set the type so the worker's strategy applies).
      backoff: { type: "bee-jitter", delay: 1000 },
      removeOnComplete: false,
      removeOnFail: false,
    });
    return { jobId: String(job.id ?? key), deduped: Boolean(existing), queue: opts.queue };
  } finally {
    await q.close();
  }
}

/**
 * `bee worker` — run an idempotent worker with retry + jittered backoff + a
 * redrive-able DLQ. Returns a handle the caller can `drain()` (process until the
 * queue is empty) and `close()`.
 *
 * @param {{ queue: string, concurrency?: number, redisUrl?: string, dbPath?: string }} opts
 * @returns {WorkerHandle}
 */
export function startWorker(opts) {
  const conn = connectionOpts(opts.redisUrl);
  const dedup = openDedupStore(opts.dbPath);
  const dlqQueue = new Queue(opts.queue + DLQ_SUFFIX, conn);
  dlqQueue.on("error", logQueueError);

  const stats = { processed: 0, deduped: 0, failed: 0, deadLettered: 0 };

  const worker = new Worker(
    opts.queue,
    async (job) => {
      const key = String(job.opts.jobId ?? deriveKey(undefined, job.data));
      // Poison-job affordance for the acceptance test: data.fail === true throws,
      // exercising the retry→backoff→DLQ path.
      if (job.data && job.data.fail === true) {
        throw new Error(`poison job ${key} (intentional failure)`);
      }
      // O-2: claim the effect through the DB unique constraint. First writer wins
      // (runs the effect); a duplicate/concurrent retry is a no-op effect.
      const won = dedup.claim(key, opts.queue, hashPayload(job.data));
      if (won) {
        stats.processed += 1;
        dedup.audit({ key, queue: opts.queue, jobId: String(job.id), attempt: job.attemptsMade + 1, outcome: "applied" });
      } else {
        stats.deduped += 1;
        dedup.audit({ key, queue: opts.queue, jobId: String(job.id), attempt: job.attemptsMade + 1, outcome: "deduped" });
      }
      // Structured per-job log line (O-25 / checklist §10): id + attempt + key + outcome.
      logJob({ queue: opts.queue, jobId: String(job.id), key, attempt: job.attemptsMade + 1, outcome: won ? "applied" : "deduped" });
      return { key, effectApplied: won };
    },
    {
      ...conn,
      concurrency: opts.concurrency ?? 1,
      // O-10 / S-1: the stall cap applies to every job type (the 5.78.1 floor fix);
      // a low maxStalledCount + the DLQ below means a poison job CAN die.
      maxStalledCount: 1,
      // O-9 / P-X6: a jittered custom backoff strategy — never bare exponential.
      settings: {
        backoffStrategy: (attemptsMade /* , type, err, job */) =>
          jitteredDelay(attemptsMade),
      },
    },
  );

  worker.on("error", logQueueError);

  // O-10 / S-1: when a job exhausts its attempts, move it to the redrive-able DLQ
  // (BullMQ leaves it in `failed`; bee adds the explicit DLQ record + redrive UX).
  worker.on("failed", (job, err) => {
    if (!job) return;
    // An UnrecoverableError is final on any attempt: BullMQ raises it for a job that stalled
    // past maxStalledCount, and never retries it.
    if (err?.name === "UnrecoverableError" || job.attemptsMade >= (job.opts.attempts ?? DEFAULT_ATTEMPTS)) {
      stats.deadLettered += 1;
      const key = String(job.opts.jobId ?? "");
      dlqQueue
        .add("dead", { originalQueue: opts.queue, originalJobId: job.id, key, data: job.data, reason: err?.message }, { jobId: `dlq-${job.id}` })
        .catch(() => {});
      dedup.audit({ key, queue: opts.queue, jobId: String(job.id), attempt: job.attemptsMade, outcome: "dead-lettered" });
      logJob({ queue: opts.queue, jobId: String(job.id), key, attempt: job.attemptsMade, outcome: "dead-lettered" });
    } else {
      stats.failed += 1;
    }
  });

  return new WorkerHandle(worker, dlqQueue, dedup, conn, opts.queue, stats);
}

/**
 * Hash a payload for the effect ledger (so the audit row can prove WHAT ran).
 * @param {unknown} data
 * @returns {string}
 */
function hashPayload(data) {
  return createHash("sha256").update(JSON.stringify(data ?? {})).digest("hex").slice(0, 16);
}

/**
 * Structured per-job log to stderr (stdout stays clean for --json).
 * @param {{ queue: string, jobId: string, key: string, attempt: number, outcome: string }} entry
 */
function logJob(entry) {
  process.stderr.write(JSON.stringify({ kind: "job", ts: Date.now(), ...entry }) + "\n");
}

export class WorkerHandle {
  /**
   * @param {Worker} worker
   * @param {Queue} dlqQueue
   * @param {import("../db/dedup.js").DedupStore} dedup
   * @param {{ connection: object }} conn
   * @param {string} queueName
   * @param {{ processed: number, deduped: number, failed: number, deadLettered: number }} stats
   */
  constructor(worker, dlqQueue, dedup, conn, queueName, stats) {
    this.worker = worker;
    this.dlqQueue = dlqQueue;
    this.dedup = dedup;
    this.conn = conn;
    this.queueName = queueName;
    this.stats = stats;
  }

  /** Total effects applied (proves duplicate-safety: effect=1 for two enqueues). */
  totalEffects() {
    return this.dedup.totalEffects();
  }

  /** Count of jobs currently in the redrive-able DLQ. @returns {Promise<number>} */
  async dlqCount() {
    return this.dlqQueue.getJobCountByTypes("waiting", "delayed", "active", "completed");
  }

  /**
   * Wait until the source queue has drained (no waiting/active/delayed jobs) OR a
   * timeout elapses. Used by the acceptance test + CLI one-shot runs.
   * @param {{ timeoutMs?: number, idleMs?: number }} [o]
   * @returns {Promise<boolean>} true = drained; false = timed out with jobs left
   */
  async drain(o = {}) {
    const timeoutMs = o.timeoutMs ?? 15_000;
    const idleMs = o.idleMs ?? 600;
    const q = new Queue(this.queueName, this.conn);
    q.on("error", logQueueError);
    const start = Date.now();
    /** @type {NodeJS.Timeout|undefined} */
    let timer;
    // With Redis down the awaits below never settle, so each one races this deadline.
    /** @type {Promise<never>} */
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Redis did not answer before the drain timeout (is it running?)")), Math.min(timeoutMs + 1000, 2 ** 31 - 1)); // setTimeout fires at once above 2^31-1
    });
    try {
      let idleSince = 0;
      // Poll the queue counts (the only state that matters for "drained"), at least once: only a look
      // can hit the deadline above, so with a timeout of 0 and Redis down the caller would wait forever.
      do {
        // A paused queue keeps its waiting jobs under "paused"; jobs with a priority sit in "prioritized".
        const counts = await Promise.race([q.getJobCounts("waiting", "paused", "prioritized", "active", "delayed"), deadline]);
        const pending = Object.values(counts).reduce((sum, n) => sum + n, 0);
        if (pending === 0) {
          if (idleSince === 0) idleSince = Date.now();
          if (Date.now() - idleSince >= idleMs) return true; // stably empty
        } else {
          idleSince = 0;
        }
        await sleep(120);
      } while (Date.now() - start < timeoutMs);
      return idleSince !== 0; // timed out: drained only if the last look found it empty
    } finally {
      await Promise.race([q.close(), deadline]);
      clearTimeout(timer);
    }
  }

  async close() {
    await this.worker.close();
    await this.dlqQueue.close();
    this.dedup.close();
  }
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export { QueueEvents };
