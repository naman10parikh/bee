// A failed dispatch run must not be drawn with success rows.

import { test, expect } from "@playwright/test";

test("Queue view claims no applied effect when the last run failed", async ({ page }) => {
  await page.route(/\/api\/queue$/, (route) =>
    route.fulfill({
      json: {
        ok: true,
        asOf: "2026-01-01T00:00:00.000Z",
        result: {
          steps: [
            { name: "enqueue", ok: true, out: { duplicate: { deduped: true } } },
            { name: "process", ok: true, out: { processed: 0, deduped: 0, deadLettered: 0, effects: 0, dlqDepth: 0 } },
          ],
          invariantHeld: false,
          effects: 0,
          dlqDepth: 0,
        },
      },
    }),
  );
  await page.goto("/");
  await page.locator('.rail button[data-view="queue"]').click();
  await expect(page.locator(".invariant-banner.failed")).toBeVisible();
  await expect(page.locator("#queue-pane")).not.toContainText("effect applied");
  await expect(page.locator("#queue-pane .jobrow")).toHaveCount(0);
});
