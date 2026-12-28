// Rules that must hold for any input, each checked on seeded random inputs. G3 and G4 call
// them, so `pnpm test` runs them. A rule returns "" when it held, or the shortest input that broke it.
// HERMETIC: no Redis, no network, and the same inputs on every run.

import { receiveWebhook, signWebhook } from "./_lib.mjs";
import { parseData } from "../src/backend/commands/enqueue.js";
import { connectionOpts, deriveKey } from "../src/backend/queue.js";
import { DETECTORS } from "../src/backend/audit/detectors.js";
import { TokenBucket } from "../src/backend/tokenbucket/index.js";

export const RUNS = 1500; // inputs for each rule
let seed = 0;
/** A random whole number from 0 to n - 1 (mulberry32). @param {number} n */
function int(n) {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) % n;
}
/** @template T @param {T[]} list @returns {T} */
const pick = (list) => list[int(list.length)];
const PIECES = [..."aZ09 -_.:;,=+*!?/\\|&%#@<>[]{}()^~`'\"$éß京अش😀", "%41", "%zz"];
/** Empty, one piece repeated up to 2,000 times, or up to 12 pieces. */
function text() {
  const kind = int(10);
  if (kind < 2) return kind === 0 ? "" : pick(PIECES).repeat(int(2000));
  return Array.from({ length: 1 + int(12) }, () => pick(PIECES)).join("");
}
/** What fn gives, or the fallback when it throws. @param {() => any} fn @param {any} fallback */
function or(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}
/** @param {() => string | Promise<string>} check says what is wrong with one random input, or "" */
async function shortestFault(check) {
  seed = 20261227;
  let fault = "";
  for (let i = 0; i < RUNS; i += 1) {
    const found = await check();
    if (found && (!fault || found.length < fault.length)) fault = found;
  }
  return fault;
}

/** A random value as JSON text. A whole number has 1 to 23 digits. @returns {string} */
const value = () =>
  pick([
    () => pick(["true", "false", "null", "0", "1e400", "NaN"]),
    () => `[${value()},${value()}]`,
    () => `${pick(["", "-"])}${int(1e6)}.${Array.from({ length: 1 + int(20) }, () => int(10)).join("")}${1 + int(9)}`,
    () => JSON.stringify(text()),
    () => pick(["", "-"]) + (1 + int(9)) + Array.from({ length: int(23) }, () => int(10)).join(""),
  ])();
/** A random object as JSON text, with a gap for one value. @param {number} depth @returns {(gap: string) => string} */
function payload(depth) {
  const names = [...new Set([text(), ...Array.from({ length: int(4) }, () => pick(["id", "0", "10", "__proto__", "toJSON"]))])];
  const values = names.map(value);
  const inner = depth > 0 && int(2) ? payload(depth - 1) : (/** @type {string} */ gap) => gap;
  return (gap) => `{${names.map((name, i) => `${JSON.stringify(name)}:${i === 0 ? inner(gap) : values[i]}`).join(",")}}`;
}
/** The same data, with the fields of every object in reverse order. @param {any} v @returns {any} */
function reversed(v) {
  if (Array.isArray(v)) return v.map(reversed);
  return v && typeof v === "object" ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reversed(x)])) : v;
}
/** RULE 1: two jobs share a key exactly when their payloads hold the same data, in any order of the fields. */
export const keyRule = () =>
  shortestFault(() => {
    // No job, so no key, for a payload that is refused.
    const keysOf = (/** @type {string} */ raw) => or(() => [parseData(raw), reversed(parseData(raw))].map((data) => deriveKey(undefined, data)), ["refused", "refused"]);
    const [frame, one] = [payload(3), value()];
    // Another value: a number changes in its last digit, anything else becomes text.
    const [raw, other] = [one, /\d$/.test(one) ? one.slice(0, -1) + ((Number(one.at(-1)) + 1) % 10) : JSON.stringify(one)].map(frame);
    const [key, keyReversed] = keysOf(raw);
    if (key !== keyReversed) return `the order of the fields changed the key of ${raw}`;
    if (key !== "refused" && key === keysOf(other)[0]) return `two different payloads share one key: ${raw} and ${other}`;
    const mayRefuse = /1e400|NaN/.test(raw) || (raw.match(/\d{16,}/g) ?? []).some((digits) => BigInt(digits) >= 2n ** 53n) || (raw.match(/\d+\.\d+/g) ?? []).some((n) => n.length > 16);
    return key === "refused" && !mayRefuse ? `a payload that JSON can keep was refused: ${raw}` : "";
  });

/** RULE 2: the connection uses the host, port, login, database and TLS that the Redis URL names. */
export const redisUrlRule = () =>
  shortestFault(() => {
    // A login is percent-encoded, or written as it is. With a bare "%" it is not valid encoding, so it means what it says.
    const meant = (/** @type {string} */ s) => or(() => decodeURIComponent(s), s);
    const login = () => pick([encodeURIComponent, (/** @type {string} */ s) => s.replace(/[/?#]/g, "")])(text());
    const [user, password, db, tls] = [login().replaceAll(":", ""), login(), int(16), int(2) === 1];
    const [host, port] = [pick(["localhost", "127.0.0.1", "my_host.internal", "::1", "2001:db8::7"]), pick([0, 1 + int(65535)])];
    const path = db ? `/${db}${pick(["", "/", "?x=1"])}` : pick(["", "/", "/0"]);
    const url = `redis${tls ? "s" : ""}://${user}:${password}@${host.includes(":") ? `[${host}]` : host}${port ? `:${port}` : ""}${path}`;
    const c = /** @type {any} */ (connectionOpts(url).connection);
    const got = JSON.stringify([c.host, c.port, c.username ?? "", c.password ?? "", c.db ?? 0, Boolean(c.tls)]);
    const want = JSON.stringify([host, port || 6379, password ? meant(user) : "", meant(password), db, tls]);
    return got === want ? "" : `${url} was read as ${got}, not ${want}`;
  });

/** RULE 3: a webhook is queued only when it is signed with the secret over the exact bytes; any other request is refused, without a crash. */
export const webhookRule = () =>
  shortestFault(async () => {
    const [provider, secret] = [pick(/** @type {("stripe" | "shopify" | "svix")[]} */ (["stripe", "shopify", "svix"])), pick(["", "whsec_1", "whsec_1"])];
    const bytes = Buffer.from(JSON.stringify({ id: "evt_1", note: text() }));
    // What a web server can hand over: the bytes, or something else when no raw body parser ran.
    const body = pick(/** @type {any[]} */ ([bytes, bytes, bytes, String(bytes), Buffer.concat([bytes, bytes]), undefined, null, {}, [], 7, JSON.parse(String(bytes))]));
    const right = signWebhook(provider, secret, bytes);
    const signature = pick([right, right, right, signWebhook(provider, "", bytes), signWebhook(provider, "other", bytes), right.slice(0, int(right.length)), text(), undefined]);
    const genuine = secret !== "" && signature === right && String(body) === String(bytes);
    const { answer, queued } = await receiveWebhook(provider, secret, body, signature);
    const fine = genuine ? answer === "202" && queued.join() === "evt_1" : /^([45]\d\d|no start)$/.test(answer) && queued.length === 0;
    return fine ? "" : `${provider} handler, secret ${secret ? "set" : "not set"}, signature ${signature}, body ${Buffer.isBuffer(body) ? body : JSON.stringify(body)}: answered ${answer}, queued ${queued.length}`;
  });

/** RULE 4: a genuine webhook event gets a job of its own. One with no usable id is refused, so the provider sends it again. */
export const ownJobRule = () =>
  shortestFault(async () => {
    const provider = pick(/** @type {("stripe" | "shopify" | "svix")[]} */ (["stripe", "shopify", "svix"]));
    const id = pick([undefined, "", `evt_${int(1e6)}`, `${int(1e6)}-${int(1e6)}`]);
    const bytes = Buffer.from(JSON.stringify({ id, note: text() }));
    const { answer, queued } = await receiveWebhook(provider, "whsec_1", bytes, signWebhook(provider, "whsec_1", bytes, id), id ?? "");
    const fine = id ? answer === "202" && queued.join() === id : /^4\d\d$/.test(answer) && queued.length === 0;
    return fine ? "" : `${provider} event with the id ${JSON.stringify(id)}: answered ${answer}, queued as ${JSON.stringify(queued)}`;
  });

/** RULE 5: `bee audit` reports a queue library (P-B1) exactly when its version is not one exact version. */
export const pinRule = () =>
  shortestFault(() => {
    const lib = pick(["bullmq", "inngest", "svix", "@upstash/qstash", "@temporalio/worker"]);
    const [major, exact] = [String(1 + int(9)), `${1 + int(9)}.${int(90)}.${int(20)}${pick(["", "", "-beta.1"])}`];
    const floating = pick([`^${exact}`, `~${exact}`, `>=${exact}`, `>${exact} <99`, major, `${major}.x`, `${major}.2`, "*", "", "latest", "next", `${exact} || ^${major}`, `${exact} - 99`, `npm:${lib}@^${exact}`]);
    const fixed = pick([exact, `=${exact}`, `v${exact}`, `npm:${lib}@${exact}`, "workspace:*", "file:../queue", "github:me/queue#v1", `npx ${lib}-cli dev`]); // the last is a script with that name
    const isFixed = int(2) === 1;
    const line = `    ${JSON.stringify(lib)}: ${JSON.stringify(isFixed ? fixed : floating)}`;
    const hits = DETECTORS.find((d) => d.pitfall === "P-B1")?.test(`{\n  "dependencies": {\n${line}\n  }\n}`, "package.json") ?? [];
    return hits.length === (isFixed ? 0 : 1) ? "" : `${line.trim()} was ${hits.length ? "reported" : "passed"}`;
  });

/** RULE 6: whatever the calls look like, the shared bucket never grants more than the limit in any 60 seconds. */
export const bucketRule = () =>
  shortestFault(() => {
    const limit = 1 + int(20);
    const bucket = new TokenBucket({ limitPerMin: limit });
    /** @type {number[]} */
    const granted = [];
    let now = 0;
    for (let i = 0; i < 100; i += 1) {
      now += pick([0, 0, int(500), int(5_000), int(70_000)]);
      const open = granted.filter((t) => t > now - 60_000).length < limit;
      if (bucket.take(now) !== open) return `limit ${limit}: a call at ${now} ms was ${open ? "denied with room left" : "granted past the limit"}, after ${granted.slice(-limit).join()}`;
      if (open) granted.push(now);
    }
    return "";
  });
