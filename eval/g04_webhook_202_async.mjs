// G4 — Inline webhook work → timeout-induced duplicate (S-4 / P-X7 / O-5). A 9s inline
// call gets retried by the provider before the handler returns. RESOLUTION: restructure
// to verify → dedup → 202 → async worker.
//
// L2 behavioral binary, CI-blocking. HERMETIC: scaffold bee's stripe webhook → audit
// finds ZERO P-X7 (the generated handler returns 202 BEFORE the work) AND verifies on
// raw bytes (constructEvent on the raw Buffer, not parsed JSON); the SEEDED-BROKEN
// fixture (inline work, no 202) IS flagged P-X7. No self-grading: the gate is the two
// audit results (good=clean, broken=flagged).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, scaffoldAndAudit, auditDir, receiveWebhook, signWebhook, BROKEN_FIXTURE } from "./_lib.mjs";
import { RUNS, ownJobRule, webhookRule } from "./generated_inputs.mjs";

/** @type {import("./runner.mjs").GoldenTask} */
const task = {
  id: "G4",
  level: 2,
  ciBlocking: true,
  sids: ["S-4"],
  title: "Webhook → verify → dedup → 202 → async (no inline work) — broken inline flagged P-X7",
  async run() {
    // The generated stripe worker must define the custom backoff its jobs ask for.
    {
      const { stripeFiles } = await import("../src/backend/webhook/templates/stripe.js");
      const worker = stripeFiles().find((f) => f.path === "stripe-worker.js")?.content ?? "";
      const src = worker
        .replace('import { Worker } from "bullmq";', "class Worker { constructor(name, fn, opts) { this.opts = opts; } }")
        .replace("new Worker(", "export default new Worker(");
      const { default: w } = await import(`data:text/javascript,${encodeURIComponent(src)}`);
      const delay = w.opts.settings?.backoffStrategy?.(3);
      if (!(delay >= 0 && delay <= 4000)) return { pass: false, detail: "generated stripe worker does not define the bee-jitter backoff its jobs ask for" };
    }

    // 1) bee's OWN generated stripe webhook: 202 before work, verify on raw bytes,
    //    and `bee audit` finds no P-X7 on it.
    const tmpl = readFileSync(join(REPO_ROOT, "src", "backend", "webhook", "templates", "stripe.js"), "utf8");
    const returns202 = /status\(\s*202\s*\)/.test(tmpl);
    const verifiesRawBytes = /constructEvent\(\s*rawBody/.test(tmpl) && !/JSON\.parse\([^)]*\)\s*[\s\S]{0,40}constructEvent/.test(tmpl);

    // Audit the GENERATED stripe layer (scaffold-style: write to a temp dir + audit).
    const gen = await scaffoldWebhookAndAudit("stripe");
    const genPx7 = (gen.findings ?? []).filter((/** @type {any} */ f) => f.pitfall === "P-X7").length;

    // The generated shopify handler with NO secret set must refuse an HMAC made with an empty key.
    {
      const { createHmac } = await import("node:crypto");
      const { shopifyFiles } = await import("../src/backend/webhook/templates/shopify.js");
      const src = shopifyFiles()[0].content.replace('import { Queue } from "bullmq";', "class Queue { async add() {} }");
      const saved = process.env.SHOPIFY_WEBHOOK_SECRET;
      delete process.env.SHOPIFY_WEBHOOK_SECRET;
      try {
        const { shopifyWebhook } = await import(`data:text/javascript,${encodeURIComponent(src + "\n// no secret")}`);
        let status = 0;
        const res = { status: (/** @type {number} */ code) => { status = code; return { send() {} }; } };
        const body = Buffer.from("{}");
        const forged = createHmac("sha256", "").update(body).digest("base64");
        await shopifyWebhook({ headers: { "x-shopify-hmac-sha256": forged, "x-shopify-webhook-id": "w1" }, body }, res);
        if (status !== 500) return { pass: false, detail: `shopify handler with no secret answered ${status} to a forged HMAC (must be 500)` };
      } finally {
        if (saved !== undefined) process.env.SHOPIFY_WEBHOOK_SECRET = saved;
      }
    }

    // 2) The SEEDED-BROKEN fixture (inline work, 200 after work, no 202) IS flagged P-X7.
    const broken = await auditDir(BROKEN_FIXTURE);
    const brokenPx7 = (broken?.findings ?? []).some((/** @type {any} */ f) => f.pitfall === "P-X7");

    // The generated shopify handler must answer 401 to an HMAC of the wrong length, not throw.
    {
      const { shopifyFiles } = await import("../src/backend/webhook/templates/shopify.js");
      const src = shopifyFiles()[0].content.replace('import { Queue } from "bullmq";', "class Queue { async add() {} }");
      const saved = process.env.SHOPIFY_WEBHOOK_SECRET;
      process.env.SHOPIFY_WEBHOOK_SECRET = "eval-only";
      try {
        const { shopifyWebhook } = await import(`data:text/javascript,${encodeURIComponent(src + "\n// short hmac")}`);
        let status = 0;
        const res = { status: (/** @type {number} */ code) => { status = code; return { send() {} }; } };
        await shopifyWebhook({ headers: { "x-shopify-hmac-sha256": "short", "x-shopify-webhook-id": "w2" }, body: Buffer.from("{}") }, res);
        if (status !== 401) return { pass: false, detail: `shopify handler answered ${status} to a short HMAC (must be 401)` };
      } finally {
        if (saved === undefined) delete process.env.SHOPIFY_WEBHOOK_SECRET;
        else process.env.SHOPIFY_WEBHOOK_SECRET = saved;
      }
    }

    // The generated stripe handler with NO secret set must refuse a signature made with an empty key,
    // and the shopify handler must refuse a body that is not raw bytes, not throw.
    const forged = await receiveWebhook("stripe", "", "{}", signWebhook("stripe", "", "{}"));
    const notRaw = await receiveWebhook("shopify", "eval-only", {}, "any");
    if (forged.answer !== "500" || notRaw.answer !== "400") {
      return { pass: false, detail: `stripe handler with no secret answered ${forged.answer} to a forged signature (must be 500); shopify handler answered ${notRaw.answer} to a body that is not raw bytes (must be 400)` };
    }

    // The same rule on generated requests.
    const fault = (await webhookRule()) || (await ownJobRule());
    if (fault) return { pass: false, detail: fault };

    const pass = returns202 && verifiesRawBytes && genPx7 === 0 && brokenPx7;
    return {
      pass,
      detail: `generated handler returns 202=${returns202}, verifies on raw bytes=${verifiesRawBytes}, P-X7 on generated=${genPx7} (must be 0); broken inline handler flagged P-X7=${brokenPx7}; the two webhook rules held on ${RUNS} generated requests each`,
    };
  },
};

/**
 * Scaffold the webhook (via `bee wire-webhook`) into a temp dir + audit it. Reuses the
 * shared scaffoldAndAudit shape but for the webhook command.
 * @param {"stripe"|"shopify"|"svix"} provider
 * @returns {Promise<any>} the audit result for the generated webhook layer
 */
async function scaffoldWebhookAndAudit(provider) {
  const { runBee } = await import("./_lib.mjs");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const outDir = mkdtempSync(join(tmpdir(), `bee-eval-wh-${provider}-`));
  try {
    const s = await runBee(["wire-webhook", "--provider", provider, "--out", outDir, "--json"]);
    if (s.code !== 0) throw new Error(`wire-webhook ${provider} failed (exit ${s.code})`);
    const a = await runBee(["audit", outDir, "--json"]);
    return a.json;
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

// keep the scaffoldAndAudit import meaningful for the typechecker
void scaffoldAndAudit;

export default task;
