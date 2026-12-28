// The cockpit answers its own page and the tools on this computer, never a website. No browser: raw requests.

import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const port = 46000 + Math.floor(Math.random() * 1000);
let child;

// The status of one raw request: fetch would not send another Host. Unless a test says so, Host is the server's own.
function status(path, headers = {}, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { host: `localhost:${port}`, ...headers }, agent: false }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.once("error", reject);
    req.end();
  });
}

test.beforeAll(async () => {
  child = spawn(process.execPath, [join(REPO, "web", "server.mjs")], { env: { ...process.env, BEE_WEB_PORT: String(port) } });
  await new Promise((resolve, reject) => {
    child.stdout.once("data", resolve);
    child.once("exit", (c) => reject(new Error(`cockpit exited early (${c})`)));
  });
});
test.afterAll(() => {
  child.kill();
});

test("cockpit refuses every path when Host is not a name of this computer", async () => {
  for (const host of ["evil.example", `evil.example:${port}`, `localhost.evil.example:${port}`, "127.0.0.1.evil.example", "localhost@evil.example", "192.168.1.7"]) {
    for (const path of ["/", "/app.js", "/api/health", "/api/runs"]) expect(await status(path, { host }), `${host} ${path}`).toBe(403);
  }
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, "localhost"]) expect(await status("/api/runs", { host }), host).toBe(200);
});

test("cockpit refuses /api and every write that a browser sends for another page", async () => {
  const foreign = [{ origin: "https://evil.example" }, { origin: "null" }, { origin: `http://localhost:${port + 1}` }, { origin: `https://localhost:${port}` },
    { origin: `http://127.0.0.1:${port}` }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }];
  for (const headers of foreign) {
    const from = JSON.stringify(headers);
    expect(await status("/api/runs", headers), from).toBe(403);
    expect(await status("//x/api/runs", headers), `${from} by an odd path`).toBe(403);
    expect(await status("/api/runs", headers, "POST"), from).toBe(403);
    expect(await status("/", headers, "DELETE"), from).toBe(403);
  }
});

test("cockpit still answers its own page, tools without these headers, and a link to the page from elsewhere", async () => {
  for (const headers of [{}, { origin: `http://localhost:${port}`, "sec-fetch-site": "same-origin" }, { "sec-fetch-site": "none" }]) {
    expect(await status("/api/runs", headers)).toBe(200);
    expect(await status("/api/runs", headers, "POST")).toBe(405);
  }
  for (const path of ["/", "/app.js"]) expect(await status(path, { "sec-fetch-site": "cross-site" })).toBe(200);
});
