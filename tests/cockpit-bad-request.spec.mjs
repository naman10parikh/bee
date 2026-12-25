// One request the cockpit cannot handle must fail alone. It must not end the server.

import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

for (const path of ["//", "/api/brain?q=%00"]) {
  test(`cockpit survives GET ${path}`, async () => {
    const port = 48000 + Math.floor(Math.random() * 1000);
    const child = spawn(process.execPath, [join(REPO, "web", "server.mjs")], {
      env: { ...process.env, BEE_WEB_PORT: String(port) },
    });
    try {
      await new Promise((resolve, reject) => {
        child.stdout.once("data", resolve);
        child.once("exit", (c) => reject(new Error(`cockpit exited early (${c})`)));
      });
      const bad = await fetch(`http://127.0.0.1:${port}${path}`);
      expect(bad.status).toBe(500);
      const health = await fetch(`http://127.0.0.1:${port}/api/health`);
      expect((await health.json()).ok).toBe(true);
    } finally {
      child.kill();
    }
  });
}
