// G11 — Polling burned tokens (S-17 / O-21). A `/loop 5m` polling deploy status wastes
// API calls. RESOLUTION: the Monitor tool (wake-on-signal) + `grep --line-buffered`;
// cron only for genuinely time-based work.
//
// L1 structural assertion. HERMETIC: bee's OWN dispatch (route.js) must encode the
// Monitor-over-polling discipline (names Monitor + line-buffered) and contain NO bare
// `tmux select-pane` (the banned focus-stealing call); its dry-run `discipline` field
// must state the same. No self-grading: the gate is the presence of the discipline +
// the absence of the banned call.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, runBee } from "./_lib.mjs";
import { plan } from "../src/backend/dispatch/route.js";

/** @type {import("./runner.mjs").GoldenTask} */
const task = {
  id: "G11",
  level: 1,
  ciBlocking: false,
  sids: ["S-17"],
  title: "Polling → Monitor + line-buffered; no bare `tmux select-pane` in dispatch",
  async run() {
    const route = readFileSync(join(REPO_ROOT, "src", "backend", "dispatch", "route.js"), "utf8");
    const namesMonitor = /\bMonitor\b/.test(route);
    const namesLineBuffered = /line-buffered/.test(route);
    const noBannedSelectPane = !/tmux select-pane/.test(route);

    // A second dispatch run on the same Redis must hold the invariant too. No Redis: a preload
    // answers for each `bee` child and, like BullMQ, remembers the queues already drained.
    {
      const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { pathToFileURL } = await import("node:url");
      const { execute } = await import("../src/backend/dispatch/route.js");
      const dir = mkdtempSync(join(tmpdir(), "bee-eval-route-"));
      const shim = join(dir, "shim.mjs");
      writeFileSync(
        shim,
        `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const state = ${JSON.stringify(join(dir, "drained.json"))};
const [, , command, , queue] = process.argv;
const seen = existsSync(state) ? JSON.parse(readFileSync(state, "utf8")) : [];
const effects = command === "worker" && !seen.includes(queue) ? 1 : 0;
if (effects) writeFileSync(state, JSON.stringify([...seen, queue]));
process.stdout.write(JSON.stringify({ effects, dlqDepth: 1 }));
process.exit(0);
`,
      );
      const saved = process.env.NODE_OPTIONS;
      process.env.NODE_OPTIONS = `--import=${pathToFileURL(shim).href}`;
      try {
        const first = await execute({ redisUrl: "redis://127.0.0.1:1" });
        const second = await execute({ redisUrl: "redis://127.0.0.1:1" });
        if (!first.invariantHeld || !second.invariantHeld) {
          return { pass: false, detail: `dispatch run twice on one Redis: invariantHeld=${first.invariantHeld}, then ${second.invariantHeld} (both must be true)` };
        }
      } finally {
        if (saved === undefined) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = saved;
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // The dry-run plan exposes the discipline field — assert it states the same stance.
    const p = plan();
    const disciplineStated = /Monitor/.test(p.discipline) && /line-buffered/.test(p.discipline);

    // `-h` and `-v` are global options, so they must work after a command too.
    const help = await runBee(["audit", "-h"]);
    const version = await runBee(["audit", "-v"]);
    if (help.code !== 0 || !help.stdout.includes("USAGE") || version.code !== 0 || !/^\d+\.\d+\.\d+/.test(version.stdout)) {
      return { pass: false, detail: `bee audit -h exited ${help.code}, bee audit -v exited ${version.code} (both must be 0 and print the help and the version)` };
    }

    // The polling pitfall is found with `--json` first too: the flag must not eat the ID.
    const polling = await runBee(["explain", "--json", "P-X9"]);
    const explained = polling.code === 0 && polling.json?.id === "P-X9";

    const pass = namesMonitor && namesLineBuffered && noBannedSelectPane && disciplineStated && explained;
    return {
      pass,
      detail: `dispatch names Monitor=${namesMonitor}, names line-buffered=${namesLineBuffered}, no bare tmux select-pane=${noBannedSelectPane}; dry-run discipline states Monitor+line-buffered=${disciplineStated}; explain --json P-X9 finds the polling pitfall=${explained}`,
    };
  },
};

export default task;
