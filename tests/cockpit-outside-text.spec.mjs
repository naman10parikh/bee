// Text from the brain, a run or an eval is shown in the cockpit, never run. No browser: the real web/app.js in a
// vm, with a tiny stand-in DOM, on 1500 texts from a fixed seed.

import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const APP = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");

const PIECES = ["<", ">", '"', "'", "&", "\\", "/", " ", "=", ";", "x", "é", "表", "🦔", "run()", "');run();//", " onclick=run() ", "&lt;", "&#58;", "<img src=x onerror=", "<svg onload=",
  "<script>", "</script>", '<a href="', "javascript:", "[a](javascript:run())", "</td>", "<!--", "<style>"];
const MARKDOWN = ["\n", "\n# ", "\n- ", "\n```\n", "`", "**", "*", "\n---\n"];
let seed = 20261228; // mulberry32
function int(n) {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) % n;
}
const texts = (pieces) => Array.from({ length: 1500 }, () => Array.from({ length: 1 + int(9) }, () => pieces[int(pieces.length)]).join(""));
const TEXTS = texts(PIECES);

// The page, with these API answers and this text in its boxes. `written` gets every HTML string it writes.
function open(answers, typed = "", written = []) {
  const node = () => ({ classList: { add() {}, remove() {}, toggle() {} }, dataset: {}, style: {}, value: typed, addEventListener() {}, set innerHTML(html) { written.push(html); } });
  const context = createContext({
    document: { querySelector: node, querySelectorAll: () => [] },
    setTimeout: () => 0,
    clearTimeout() {},
    fetch: async (url) => ({ json: async () => answers[url.split("?")[0]] ?? { ok: false } }),
  });
  runInContext(APP, context);
  return context;
}

test("esc leaves nothing that HTML reads as markup, and the text still reads the same", () => {
  const { esc } = open({});
  const read = (html) => html.replace(/&(amp|lt|gt|quot|#39);/g, (e) => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" })[e]);
  expect(TEXTS.filter((t) => /[<>"']|&(?!(amp|lt|gt|quot|#39);)/.test(esc(t)) || read(esc(t)) !== t).slice(0, 5)).toEqual([]);
});

test("a rendered brain file holds only the tags that the renderer writes", () => {
  const { renderMarkdown } = open({});
  const foreign = (html) => (html.match(/<[^<>]*>?/g) ?? []).filter((tag) => !/^(<\/?(p|h[1-3]|ul|li|pre|code|strong|em)>|<hr\/>)$/.test(tag));
  expect(texts([...PIECES, ...MARKDOWN, ...MARKDOWN]).filter((t) => foreign(renderMarkdown(t)).length > 0).slice(0, 5)).toEqual([]);
});

test("no view turns a value into markup", async () => {
  // The markup characters in all that the five views write, when every value comes from next().
  const marks = async (next, state) => {
    const hit = () => ({ id: next(), file: next(), heading: next(), excerpt: next(), score: next() });
    const run = () => ({ startedAt: next(), command: next(), model: next(), duration: next(), cost: next(), outcome: next() });
    const task = () => ({ id: next(), level: next(), title: next(), sids: [next(), next()], ciBlocking: true, pass: false });
    const answers = {
      "/api/brain": { ok: true, hits: [hit(), hit()] },
      "/api/explain": { ok: true, body: next() },
      "/api/brain-doc": { ok: false, error: next() }, // the test above reads files
      "/api/runs": { ok: true, total: next(), runs: [run(), run()] },
      "/api/queue": { ok: true, asOf: next(), result: { invariantHeld: true, effects: next(), dlqDepth: next(), steps: [{ name: "process", out: { processed: next(), deadLettered: next() } }] } },
      "/api/eval": { ok: true, asOf: next(), result: { passed: next(), total: next(), results: [task(), task()] } },
      "/api/pick-tool": { ok: true, recommendation: next(), rationale: next(), fallsShort: next(), reversibility: next(), alternatives: [next(), { name: next(), when: next() }], source: next() },
    };
    if (state === "nothing found") answers["/api/brain"] = { ok: true, hits: [] };
    if (state === "it fails") for (const path in answers) answers[path] = { ok: false, error: next(), note: next() };
    const written = [];
    const page = open(answers, "x" + next(), written);
    for (const step of ["loadRuns", "loadQueue", "loadEvals", "askSearch", "askExplain", "askPick"]) await page[step]();
    await page.runBrainSearch("x" + next());
    await page.openExplainInline(next());
    await page.renderBrainDoc(next());
    return written.join("").replace(/[^<>"']/g, "");
  };
  for (const state of ["all found", "nothing found", "it fails"]) {
    const plain = await marks(() => "x", state);
    expect(plain.length).toBeGreaterThan(50);
    for (let used = 0; used < TEXTS.length; ) expect(await marks(() => TEXTS[used++ % TEXTS.length], state), `${state}, a value before ${used}`).toBe(plain);
  }
});
