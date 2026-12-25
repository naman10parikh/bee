// A failed request must read as a failure, never as an empty result.

import { test, expect } from "@playwright/test";

test("a failed search or run log says it failed, not that there is nothing", async ({ page }) => {
  await page.goto("/");
  await page.route(/\/api\/(brain\?|runs)/, (route) => route.abort());

  await page.fill("#brain-q", "retry");
  await expect(page.locator("#brain-pane .empty.note")).toContainText("Search failed");
  await expect(page.locator("#brain-pane")).not.toContainText("No hits");

  await page.locator('.rail button[data-view="runs"]').click();
  await expect(page.locator("#runs-pane .empty.note")).toContainText("Could not load the run log");

  await page.locator('.rail button[data-view="ask"]').click();
  await page.fill("#ask-search-q", "retry");
  await page.locator("#ask-search-go").click();
  await expect(page.locator("#ask-answer .empty.note")).toContainText("Search failed");
});
