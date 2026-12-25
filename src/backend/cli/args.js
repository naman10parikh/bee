// Minimal zero-dep argv parser for the `bee` CLI.
// Surgical by design (Karpathy Simplicity-First): bee's commands take a small,
// fixed set of `--flag value` / `--bool` options + a leading positional. A full
// arg-parsing dependency (commander/yargs) is more surface than the problem needs,
// and the verify lines invoke `node bin/bee.js ...` directly — keeping this
// dependency-free keeps the binary fast and the install footprint to bullmq alone.

import { fail } from "./output.js";

/**
 * Parse `argv` (already sliced past `node bin/bee.js`) into a command + flags.
 * Supports: `--key value`, `--key=value`, `--bool` (no value → true),
 * and leading positionals (everything before the first `--flag`).
 *
 * @param {string[]} argv
 * @returns {{ command: string|undefined, positionals: string[], flags: Record<string, string|boolean> }}
 */
export function parseArgs(argv) {
  const positionals = [];
  /** @type {Record<string, string|boolean>} */
  const flags = {};
  let i = 0;
  // leading positionals (command + any bare args) until the first `--`
  while (i < argv.length && !argv[i].startsWith("--")) {
    positionals.push(argv[i]);
    i += 1;
  }
  for (; i < argv.length; i += 1) {
    const tok = argv[i];
    if (!tok.startsWith("--")) {
      // a bare token after flags begin is treated as a positional too
      positionals.push(tok);
      continue;
    }
    const body = tok.slice(2);
    const eq = body.indexOf("=");
    if (eq !== -1) {
      flags[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    const takesNoValue = BOOLEAN_FLAGS.has(body) && next !== "true" && next !== "false";
    if (next === undefined || next.startsWith("--") || takesNoValue) {
      flags[body] = true; // boolean flag
    } else {
      flags[body] = next;
      i += 1; // consume the value
    }
  }
  // `-h` and `-v` are global, so they count after a command too.
  if (positionals.includes("-h")) flags.help = true;
  if (positionals.includes("-v")) flags.version = true;
  return { command: positionals[0], positionals: positionals.slice(1), flags };
}

// Flags that are yes/no in every command, so the next word is never their value.
// (`--redis` is not here: it is yes/no in token-bucket but a URL in enqueue and worker.)
const BOOLEAN_FLAGS = new Set(["json", "offline", "drain", "help", "version"]);

/**
 * Read a flag as a string, falling back to a default.
 * @param {Record<string, string|boolean>} flags
 * @param {string} name
 * @param {string|undefined} [fallback]
 * @returns {string|undefined}
 */
export function str(flags, name, fallback) {
  const v = flags[name];
  if (v === undefined) return fallback;
  return String(v);
}

/**
 * Read a flag as an integer, falling back to a default when it is absent. A value
 * that is not a whole number is an error: parseInt would read "1,000" or "1e5" as 1.
 * @param {Record<string, string|boolean>} flags
 * @param {string} name
 * @param {number} fallback
 * @returns {number}
 */
export function int(flags, name, fallback) {
  const v = flags[name];
  if (v === undefined) return fallback;
  if (!/^-?\d+$/.test(String(v))) return fail(`--${name} needs a whole number (got: ${v})`);
  return Number.parseInt(String(v), 10);
}

/**
 * Read a flag as a boolean (presence = true).
 * @param {Record<string, string|boolean>} flags
 * @param {string} name
 * @returns {boolean}
 */
export function bool(flags, name) {
  return flags[name] === true || flags[name] === "true";
}
