// `bee audit` must read a number with separators (21_600) as the whole number.

import { test, expect } from "@playwright/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { audit } from "../src/backend/audit/index.js";

test("audit reads numeric separators in TTL and lockDuration values", () => {
  const dir = mkdtempSync(join(tmpdir(), "bee-audit-sep-"));
  try {
    writeFileSync(
      join(dir, "config.js"),
      [
        "export const short = { ttlSeconds: 21_600 };",
        "export const long = { ttlSeconds: 604_800 };",
        "export const okLock = { lockDuration: 60_000 };",
        "export const badLock = { lockDuration: 5_000 };",
        "",
      ].join("\n"),
    );
    const { findings } = audit(dir);
    const lines = (id) => findings.filter((f) => f.pitfall === id).map((f) => f.line);
    expect(lines("P-X5")).toEqual([1]);
    expect(lines("P-B4")).toEqual([4]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
