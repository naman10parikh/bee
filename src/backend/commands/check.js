// `bee check [--below-floor <v>] [--offline] [--json]` — version-drift + stall-floor.

import { check } from "../check/index.js";
import { str, bool } from "../cli/args.js";
import { emit, fail } from "../cli/output.js";

/**
 * @param {{ positionals: string[], flags: Record<string, string|boolean> }} ctx
 */
export default async function run({ flags }) {
  const belowFloor = str(flags, "below-floor");
  const offline = bool(flags, "offline");
  const json = bool(flags, "json");

  // An empty or non-version value (an unset variable) must not pass as "checked".
  if (belowFloor !== undefined && !/^[\^~v]?\d/.test(belowFloor)) {
    fail(`--below-floor needs a version such as 5.78.1 (got: "${belowFloor}")`);
  }

  const result = await check({ belowFloor, offline });

  emit(json, result, (r) => {
    const lines = [`checked ${r.checked} package(s) (online: ${r.online})`];
    for (const res of r.results) {
      // A --below-floor result has no registry version or note; it carries its own message.
      if (res.message) {
        lines.push(`  ${res.message}`);
        continue;
      }
      const flag = res.belowFloor ? " ⚠ BELOW-FLOOR" : res.drift === true ? " ↑ stale" : "";
      lines.push(`  ${res.pkg}@${res.pinned}  latest=${res.latest}${flag}  — ${res.note}`);
    }
    if (r.belowFloor.length) lines.push(`\n${r.belowFloor.length} package(s) BELOW a safety floor — fix before shipping.`);
    return lines.join("\n");
  });

  // Exit non-zero if anything is below a known safety floor (usable as an RSI gate).
  if (result.belowFloor.length > 0) process.exitCode = 2;
}
