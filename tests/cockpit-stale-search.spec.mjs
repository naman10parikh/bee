// A slow reply to an older search must not draw over the newer one.

import { test, expect } from "@playwright/test";

test("the newest brain search keeps the pane when an older reply arrives late", async ({ page }) => {
  await page.route(/\/api\/brain\?/, async (route) => {
    const q = new URL(route.request().url()).searchParams.get("q");
    if (q === "older") await new Promise((r) => setTimeout(r, 1500));
    await route.fulfill({
      json: { ok: true, query: q, hits: [{ id: `HIT-${q}`, file: "OPINIONS.md", heading: q, score: 1, excerpt: q }] },
    });
  });
  await page.goto("/");

  const olderSent = page.waitForRequest(/\/api\/brain\?q=older/);
  const olderDone = page.waitForResponse(/\/api\/brain\?q=older/);
  await page.fill("#brain-q", "older");
  await olderSent;
  await page.fill("#brain-q", "newer");
  await expect(page.locator("#brain-pane .card .id")).toHaveText("HIT-newer");

  await olderDone;
  await page.waitForTimeout(300); // give the late reply time to draw, if it still can
  await expect(page.locator("#brain-pane .card .id")).toHaveText("HIT-newer");
});
