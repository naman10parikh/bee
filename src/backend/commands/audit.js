// `bee audit <dir> [--json]` — audit a jobs layer for the known pitfalls.

import { statSync } from "node:fs";
import { audit } from "../audit/index.js";
import { bool } from "../cli/args.js";
import { emit, fail } from "../cli/output.js";

/**
 * @param {{ positionals: string[], flags: Record<string, string|boolean> }} ctx
 */
export default async function run({ positionals, flags }) {
  const dir = positionals[0];
  if (!dir) fail("`bee audit` requires a <dir> argument");
  // An extra directory that is never scanned must not read as clean.
  if (positionals.length > 1) fail(`\`bee audit\` takes one <dir>, got ${positionals.length}: ${positionals.join(" ")}`);

  // A missing / non-directory path must be a hard error, NOT a silent "0 findings"
  // all-clear — a typo'd path ("./my-jobss") would otherwise read as "your jobs
  // layer is clean" when bee never scanned anything. (Caught in T-user QA.)
  let st;
  try {
    st = statSync(/** @type {string} */ (dir));
  } catch {
    fail(`audit path does not exist: ${dir}`);
  }
  if (!st.isDirectory()) fail(`audit path is not a directory: ${dir}`);

  const json = bool(flags, "json");
  const result = audit(/** @type {string} */ (dir));
  // Same rule as the path checks above: nothing scanned is not an all-clear.
  if (result.scanned === 0) fail(`nothing to audit in ${dir}: no readable JS, TS, JSON, Markdown or YAML files`);

  emit(json, result, (r) => {
    if (r.findings.length === 0) return `audit: ${r.scanned} files scanned — no pitfalls found ✓`;
    const lines = [`audit: ${r.findings.length} finding(s) across ${r.scanned} files:`];
    for (const f of r.findings) {
      lines.push(`  [${f.severity}] ${f.pitfall}  ${f.file}:${f.line}  ${f.message}`);
    }
    return lines.join("\n");
  });

  // Exit non-zero when high-severity findings exist (so `bee audit` is usable as a gate).
  const high = result.findings.filter((f) => f.severity === "high").length;
  if (high > 0) process.exitCode = 2;
}
