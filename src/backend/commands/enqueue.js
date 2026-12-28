// `bee enqueue` — THE acceptance path (half 1). Add a job with an idempotency key;
// re-enqueuing the SAME key is duplicate-safe (returns deduped:true).

import { enqueue } from "../queue.js";
import { str, bool } from "../cli/args.js";
import { emit, fail } from "../cli/output.js";

/**
 * Read the `--data` JSON. A JSON number keeps whole numbers only up to 2^53: a 19-digit post id comes
 * out rounded, so the job would carry another id and two ids would share one key. Refuse such a number.
 * @param {string} raw
 * @returns {unknown}
 */
export function parseData(raw) {
  return JSON.parse(raw, (_, v) => {
    if (typeof v === "number" && !Number.isSafeInteger(Math.trunc(v))) {
      throw new RangeError(`--data holds a number too large to keep exactly (read as ${v}); send it as a string`);
    }
    return v;
  });
}

/**
 * @param {{ positionals: string[], flags: Record<string, string|boolean> }} ctx
 */
export default async function run({ flags }) {
  const queue = str(flags, "queue");
  if (!queue || flags.queue === true) fail("`bee enqueue` requires --queue <name>");

  // A bare `--data` parses as `true`, which is valid JSON: refuse it, never enqueue it.
  if (flags.data === true) fail("--data needs a value (the JSON payload)");
  const rawData = str(flags, "data", "{}") ?? "{}";
  /** @type {unknown} */
  let data;
  try {
    data = parseData(rawData);
  } catch (err) {
    return fail(err instanceof RangeError ? err.message : `--data must be valid JSON (got: ${rawData})`);
  }

  // A bare `--id` (e.g. an unset shell variable) parses as `true`. Used as a key it
  // would collapse unrelated jobs into one, so refuse it.
  // An empty `--id ""` would fall back to the payload hash and do the same.
  if (flags.id === true || flags.id === "") fail("--id needs a value (the idempotency key)");
  const id = str(flags, "id");
  const json = bool(flags, "json");

  /** @type {{ jobId: string, deduped: boolean, queue: string }} */
  let result;
  try {
    result = await enqueue({ queue, data, id, redisUrl: str(flags, "redis") });
  } catch (err) {
    // Most common: Redis unreachable. Surface a clear, actionable error + non-zero
    // exit instead of a raw stack trace or an indefinite hang (T-user QA). Note: a
    // connection AggregateError has an EMPTY .message but a .code (ECONNREFUSED) —
    // match on the code too, not just the message.
    const code = /** @type {{ code?: string }} */ (err)?.code ?? "";
    const msg = (err instanceof Error ? err.message : String(err)) || code || "connection error";
    // The URL can hold a password, and stderr ends up in CI logs and MCP replies: hide it.
    const redis = (str(flags, "redis") || process.env.REDIS_URL || "redis://localhost:6379").replace(/\/\/.*@/, "//***@");
    return fail(
      /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|getaddrinfo|connect/i.test(`${code} ${msg}`)
        ? `cannot reach Redis at ${redis} — is it running? (set REDIS_URL or --redis) [${code || msg}]`
        : `enqueue failed: ${msg}`,
    );
  }

  emit(json, result, (r) =>
    r.deduped
      ? `deduped: job ${r.jobId} on queue "${r.queue}" already enqueued (no-op)`
      : `enqueued: job ${r.jobId} on queue "${r.queue}"`,
  );
}
