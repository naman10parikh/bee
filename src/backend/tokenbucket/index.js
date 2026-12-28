// `bee token-bucket` — THE frontier primitive (S-16 / O-23 / G-1).
//
// "Never exceed the model provider's TPM/RPM across ALL my workers" is UNSOLVED in
// both Inngest (#3701/#4345) and BullMQ (#3670/#3831) as of mid-2026 — vendor flow
// control is FUNCTION-scoped, but the agent-era constraint is a SHARED resource.
// bee builds the missing piece: an external token-bucket that ALL workers consult
// before a rate-limited call. Equal-Jitter the resulting 429s (O-9).
//
// HONESTY (O-25 / PLAN Risk 2): this is graded as a FRONTIER primitive, demonstrated
// via the $0 in-process sim (aggregate ≤ limit under burst) and advertised as a
// `plannedCapabilities` stub on the A2A card — NEVER as "solved", never "a vendor
// does this". Two backends:
//   - in-process sim (default, $0)  : proves the algorithm under a burst of N workers
//   - Redis shared bucket (--redis) : the real cross-PROCESS primitive (atomic via Lua)

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const MINUTE_MS = 60_000;

/**
 * The token-bucket math (pure): each token comes back one minute after it was taken, so no 60 seconds
 * hold more than `limit` calls. A steady refill would let a full bucket grant almost twice the limit in
 * its first minute. `take(now)` returns true if a token was available (consumed) else false.
 */
export class TokenBucket {
  /**
   * @param {{ limitPerMin: number, capacity?: number }} o
   */
  constructor(o) {
    this.limitPerMin = o.limitPerMin;
    this.capacity = o.capacity ?? o.limitPerMin; // burst capacity = the per-min limit
    /** @type {number[]} */
    this.takenAt = []; // when each token that is still out was taken
  }

  /**
   * Try to consume one token at time `now` (ms).
   * @param {number} [now]
   * @returns {boolean}
   */
  take(now = Date.now()) {
    while (this.takenAt.length > 0 && this.takenAt[0] <= now - MINUTE_MS) this.takenAt.shift();
    if (this.takenAt.length >= this.capacity) return false;
    this.takenAt.push(now);
    return true;
  }
}

/**
 * The $0 demonstration (G-1): simulate N workers hammering a SHARED bucket over a
 * window and prove the aggregate accepted count never exceeds the limit under burst.
 * This is what the RSI loop's frontier-experiment step runs (PLAN §11).
 *
 * @param {{ limitPerMin: number, workers: number, windowSec?: number, attemptsPerWorker?: number }} o
 * @returns {{ limitPerMin: number, workers: number, windowSec: number, accepted: number, rejected: number, withinLimit: boolean, capacity: number }}
 */
export function simulate(o) {
  const windowSec = o.windowSec ?? 1; // a 1s burst window (the worst case)
  const bucket = new TokenBucket({ limitPerMin: o.limitPerMin });
  const attemptsPerWorker = o.attemptsPerWorker ?? Math.ceil(o.limitPerMin); // hammer it
  let accepted = 0;
  let rejected = 0;
  // All workers attempt at t=0 (the synchronized burst — the worst case for a shared
  // limiter). The bucket's burst capacity = the per-minute limit, so at most `limit`
  // succeed in an instantaneous burst; the rest are correctly rejected (→ Equal-Jitter
  // retry).
  const t0 = Date.now();
  for (let attempt = 0; attempt < attemptsPerWorker; attempt += 1) {
    for (let w = 0; w < o.workers; w += 1) {
      if (bucket.take(t0)) accepted += 1;
      else rejected += 1;
    }
  }
  // The aggregate accepted in an instantaneous burst must be ≤ the burst capacity.
  const withinLimit = accepted <= bucket.capacity;
  return {
    limitPerMin: o.limitPerMin,
    workers: o.workers,
    windowSec,
    accepted,
    rejected,
    withinLimit,
    capacity: bucket.capacity,
  };
}

/**
 * The real cross-process primitive: a Redis-backed shared bucket via an atomic Lua
 * script (all workers consult the SAME bucket key). Returns whether a token was
 * granted. Gated behind a live REDIS_URL; the algorithm is identical to TokenBucket.
 *
 * @param {{ key: string, limitPerMin: number, redisUrl?: string }} o
 * @returns {Promise<{ granted: boolean, key: string, backend: "redis" }>}
 */
export async function takeRedis(o) {
  // Lazy-import only when the Redis path is used. Use the named `Redis`
  // export (a class tsc recognizes as constructable; the default export's construct
  // signature isn't visible under NodeNext ESM).
  const { Redis } = await import("ioredis");
  const { connectionOpts } = await import("../queue.js");
  // One-shot, like `bee enqueue`: an unreachable Redis must fail fast, not hang the caller.
  const redis = new Redis(connectionOpts(o.redisUrl, { oneShot: true }).connection);
  redis.on("error", () => {}); // the rejected eval below carries the failure to the caller
  // Atomic token-bucket in Lua: put back the tokens taken a minute ago, then try to take 1. The clock is
  // the one of Redis, because the workers' own clocks may differ.
  const lua = `
    local key = KEYS[1]
    local time = redis.call('TIME')
    local now = time[1] * 1000 + math.floor(time[2] / 1000)
    redis.call('ZREMRANGEBYSCORE', key, '-inf', now - ${MINUTE_MS})
    if redis.call('ZCARD', key) >= tonumber(ARGV[1]) then return 0 end
    redis.call('ZADD', key, now, ARGV[2])
    redis.call('PEXPIRE', key, ${MINUTE_MS})
    return 1
  `;
  try {
    const granted = await redis.eval(lua, 1, `tb:${o.key}:taken`, String(o.limitPerMin), randomUUID());
    return { granted: granted === 1, key: o.key, backend: "redis" };
  } finally {
    redis.disconnect();
  }
}

export { sleep };
