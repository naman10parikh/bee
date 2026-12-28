// eval/_lib.mjs — shared helpers for the golden-task modules (g01..g14). Small,
// dependency-free, hermetic: run the bee CLI as a child, scaffold-then-audit a layer,
// and resolve repo paths. Keeps each task module focused on its single VERIFY gate.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { shopifyFiles } from "../src/backend/webhook/templates/shopify.js";
import { stripeFiles } from "../src/backend/webhook/templates/stripe.js";
import { svixFiles } from "../src/backend/webhook/templates/svix.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(__dirname, "..");
export const BEE_CLI = join(REPO_ROOT, "bin", "bee.js");
export const BROKEN_FIXTURE = join(REPO_ROOT, "eval", "fixtures", "broken-jobs");

/**
 * Run the bee CLI; resolve { code, stdout, json } (json = last parseable stdout line).
 * @param {string[]} argv
 * @returns {Promise<{ code: number, stdout: string, json: any }>}
 */
export function runBee(argv) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BEE_CLI, ...argv], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.on("error", () => resolve({ code: -1, stdout: "", json: undefined }));
    child.on("close", (code) => {
      const last = out.trim().split("\n").filter(Boolean).pop() ?? "";
      let json;
      try {
        json = JSON.parse(last);
      } catch {
        json = undefined;
      }
      resolve({ code: code ?? 0, stdout: out.trim(), json });
    });
  });
}

/**
 * Scaffold a provider layer into a temp dir, run `bee audit --json` over it, return
 * the audit result + a cleanup fn. The caller MUST call cleanup().
 * @param {"bullmq"|"inngest"|"qstash"|"temporal"} provider
 * @returns {Promise<{ outDir: string, audit: any, cleanup: () => void }>}
 */
export async function scaffoldAndAudit(provider) {
  const outDir = mkdtempSync(join(tmpdir(), `bee-eval-${provider}-`));
  const s = await runBee(["scaffold", "--provider", provider, "--out", outDir, "--json"]);
  if (s.code !== 0) {
    rmSync(outDir, { recursive: true, force: true });
    throw new Error(`scaffold --provider ${provider} failed (exit ${s.code})`);
  }
  const a = await runBee(["audit", outDir, "--json"]);
  return {
    outDir,
    audit: a.json,
    cleanup: () => rmSync(outDir, { recursive: true, force: true }),
  };
}

/**
 * Audit a fixed directory (e.g. the committed broken-jobs fixture).
 * @param {string} dir
 * @returns {Promise<any>} the parsed audit result
 */
export async function auditDir(dir) {
  const a = await runBee(["audit", dir, "--json"]);
  return a.json;
}

/**
 * Sign a webhook body the way the provider does. Stripe signs "<time>.<body>", Svix "<event id>.<time>.<body>".
 * @param {"stripe"|"shopify"|"svix"} provider
 * @param {string} secret
 * @param {string|Buffer} body
 * @param {string} [eventId]
 * @returns {string} the value of the signature header
 */
export function signWebhook(provider, secret, body, eventId = "evt_1") {
  const hmac = crypto.createHmac("sha256", secret);
  if (provider === "svix") return `v1,${hmac.update(`${eventId}.1.${body}`).digest("base64")}`;
  return provider === "stripe" ? `t=1,v1=${hmac.update(`1.${body}`).digest("hex")}` : hmac.update(body).digest("base64");
}

/**
 * Give one request to the webhook handler that bee generates, with a stand-in for the queue. The stripe
 * and svix packages are not dependencies here, so stand-ins check the signature the way both document it.
 * @param {"stripe"|"shopify"|"svix"} provider
 * @param {string} secret - the provider's webhook secret, "" when the variable is not set
 * @param {any} body - req.body, as the web server hands it over
 * @param {string} [signature]
 * @param {string} [eventId] - the event id header; Stripe has its id in the body
 * @returns {Promise<{ answer: string, queued: string[] }>} the status it sent, or the crash; and the job ids it queued
 */
export async function receiveWebhook(provider, secret, body, signature, eventId = "evt_1") {
  /** @type {string[]} */
  const queued = [];
  let answer = "nothing";
  const Queue = class {
    /** @param {string} _name @param {unknown} _data @param {{ jobId: string }} opts */
    async add(_name, _data, opts) {
      queued.push(opts.jobId);
    }
  };
  const Stripe = class {
    webhooks = {
      /** @param {any} raw @param {string} header @param {string} key */
      constructEvent(raw, header, key) {
        if (header !== signWebhook("stripe", key, raw)) throw new Error("no matching signature");
        return JSON.parse(String(raw));
      },
    };
  };
  const Webhook = class {
    /** @param {string} key */
    constructor(key) {
      if (!key) throw new Error("no secret");
      this.key = key;
    }
    /** @param {any} raw @param {Record<string, string|undefined>} sent */
    verify(raw, sent) {
      if (!sent["svix-id"] || !sent["svix-timestamp"] || !sent["svix-signature"]) throw new Error("missing headers");
      if (typeof raw !== "string" && !Buffer.isBuffer(raw)) throw new Error("raw body needed");
      if (sent["svix-signature"] !== signWebhook("svix", this.key, raw, sent["svix-id"])) throw new Error("no matching signature");
      return JSON.parse(String(raw));
    }
  };
  const [handlerFile] = { stripe: stripeFiles, shopify: shopifyFiles, svix: svixFiles }[provider]();
  const source = handlerFile.content.replace(/^import .*$/gm, "").replace("export ", "").replace(/process\.env\.\w+_WEBHOOK_SECRET/, "envSecret");
  let handler;
  try {
    handler = new Function("crypto", "Queue", "Stripe", "Webhook", "envSecret", `${source}\nreturn ${provider}Webhook;`)(crypto, Queue, Stripe, Webhook, secret);
  } catch {
    return { answer: "no start", queued }; // the server stops before it takes a request
  }
  const headers = {
    "stripe-signature": signature,
    "x-shopify-hmac-sha256": signature,
    "x-shopify-webhook-id": eventId,
    "svix-signature": signature,
    "svix-timestamp": "1",
    "svix-id": eventId,
  };
  const res = { status: (/** @type {number} */ code) => ({ send: () => (answer = String(code)) }) };
  try {
    await handler({ headers, body }, res);
  } catch (err) {
    answer = `a crash (${err instanceof Error ? err.message : String(err)})`;
  }
  return { answer, queued };
}
