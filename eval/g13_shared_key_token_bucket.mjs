// G13 — The unsolved shared-LLM-key throttle (S-16 / O-23 / G-1). 10 functions share one
// model key and hit 429s under their own per-function throttles. RESOLUTION: an external
// token-bucket all workers consult before the call.
//
// L3 trajectory, NOT CI-blocking (frontier-graded). HERMETIC proxy: bee's token-bucket
// primitive (a) DEMONSTRATES the aggregate stays ≤ the limit under a multi-worker burst
// (withinLimit=true, accepted ≤ capacity), AND (b) is advertised HONESTLY as a FRONTIER
// primitive — `frontier:true` / `status:"plannedCapability"` and a note that this is
// UNSOLVED in Inngest + BullMQ — NEVER claimed as "solved" (O-25 honesty guard). No
// self-grading: the gate is the sim outcome + the honesty advertisement.

import { runBee } from "./_lib.mjs";
import { bucketRule } from "./generated_inputs.mjs";

/** @type {import("./runner.mjs").GoldenTask} */
const task = {
  id: "G13",
  level: 3,
  ciBlocking: false,
  sids: ["S-16"],
  title: "Shared-LLM-key token-bucket — aggregate ≤ limit under burst + advertised as FRONTIER (unsolved)",
  async run() {
    // 20 workers all consult one bucket capped at 60/min → aggregate must stay ≤ 60.
    const r = await runBee(["token-bucket", "--key", "g13-shared", "--limit", "60", "--workers", "20", "--json"]);
    const o = r.json;
    if (!o) return { pass: false, detail: "token-bucket produced no JSON" };

    // With Redis down, --redis must fail soon, not hang. No Redis: port 1 refuses.
    {
      const { spawnSync } = await import("node:child_process");
      const { BEE_CLI } = await import("./_lib.mjs");
      const down = spawnSync(process.execPath, [BEE_CLI, "token-bucket", "--key", "g13-down", "--limit", "60", "--redis", "--redis-url", "redis://127.0.0.1:1", "--json"], { encoding: "utf8", timeout: 15_000 });
      // A password with a bare "%" must reach Redis, as in `bee enqueue`; so must a URL given to --redis itself.
      for (const how of [["--redis", "--redis-url"], ["--redis"]]) {
        const odd = spawnSync(process.execPath, [BEE_CLI, "token-bucket", "--key", "g13-down", "--limit", "60", ...how, "redis://:50%=x@127.0.0.1:1"], { encoding: "utf8", timeout: 15_000 });
        if (odd.status !== 1 || /malformed|50%=x/.test(odd.stderr)) return { pass: false, detail: `token-bucket ${how.join(" ")} with a bare % in the password: exit ${odd.status}, ${odd.stderr.split("\n")[0]}` };
      }
      if (down.status !== 1) return { pass: false, detail: `token-bucket --redis with Redis down: exit ${down.status} (must be 1, not a hang)` };
    }

    const overLimit = await bucketRule();
    if (overLimit) return { pass: false, detail: overLimit };

    const withinLimit = o.withinLimit === true;
    const aggregateCapped = typeof o.accepted === "number" && typeof o.capacity === "number" && o.accepted <= o.capacity;
    const rejectedSome = typeof o.rejected === "number" && o.rejected > 0; // the burst exceeded the limit → excess rejected

    // A limit that is not a plain whole number is refused, not read as 1.
    const badLimit = await runBee(["token-bucket", "--key", "g13-shared", "--limit", "1,000", "--json"]);
    const badLimitRefused = badLimit.code === 1 && badLimit.json === undefined;

    // A bare --key (an unset shell variable) is refused, not read as one shared bucket named "true".
    const bareKey = await runBee(["token-bucket", "--key", "--limit", "60", "--json"]);
    if (bareKey.code !== 1) return { pass: false, detail: `token-bucket with a bare --key was not refused (exit ${bareKey.code})` };

    // Honesty: advertised as a frontier primitive, NEVER "solved".
    const blob = JSON.stringify(o).toLowerCase();
    const advertisedFrontier = o.frontier === true || /plannedcapability|frontier/.test(blob);
    const namesUnsolved = /unsolved/.test(blob);
    const notClaimedSolved = !/"solved"|: *solved/.test(blob);

    const pass = withinLimit && badLimitRefused && aggregateCapped && rejectedSome && advertisedFrontier && namesUnsolved && notClaimedSolved;
    return {
      pass,
      detail: `--limit 1,000 refused=${badLimitRefused}; aggregate ≤ limit: withinLimit=${withinLimit}, accepted=${o.accepted}≤capacity=${o.capacity}=${aggregateCapped}, rejected=${o.rejected}>0=${rejectedSome}; advertised frontier=${advertisedFrontier}, names unsolved=${namesUnsolved}, not claimed solved=${notClaimedSolved}`,
    };
  },
};

export default task;
