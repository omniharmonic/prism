import { test, expect, type Page } from "@playwright/test";

const writes = (page: Page) => page.evaluate(() => (window as any).prismLabelFixture.calls.filter((c: any) => /\/(decide|undo)$/.test(c.path)).map((c: any) => c.body));
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const item = (page: Page, title: string) => page.getByRole("listitem").filter({ has: page.getByRole("button", { name: title, exact: true }) });

test("phone: one tap changes a note, one tap confirms one, and both can be undone in place", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/e2e-fixtures/label-review.html");
  await expect(page.getByRole("button", { name: "To check 72" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("72 notes, 50 at a time")).toBeVisible();
  expect(await fits(page)).toBe(true);
  await page.screenshot({ path: "test-results/label-review-mobile.png" });
  // Agreeing with a whole page is out of reach until its end.
  await expect(page.getByRole("button", { name: "All 49 are right" })).not.toBeInViewport();

  const one = item(page, "Budget question 1");
  await expect(one.getByText("Personal, to be safe. Model’s own answer: 90% sure")).toBeVisible();
  await one.getByRole("button", { name: "Change to Work: Budget question 1" }).click();
  await expect(one.getByText("Work ✓")).toBeVisible();
  await expect(one.getByText("Work, your decision")).toBeVisible();
  const two = item(page, "Budget question 2");
  await two.getByRole("button", { name: "Personal is right: Budget question 2" }).click();
  await expect(two.getByText("Personal ✓")).toBeVisible();
  await one.getByRole("button", { name: "Undo: Budget question 1" }).click();
  await expect(one.getByRole("button", { name: "Change to Work: Budget question 1" })).toBeVisible();
  expect(await writes(page)).toEqual([
    { items: [{ id: "n10", seen: ["scope-personal"] }], label: "scope-work" },
    { items: [{ id: "n11", seen: ["scope-personal"] }], label: "scope-personal" },
    { ids: ["n10"] },
  ]);
  // A note with both labels has nothing to confirm.
  const both = item(page, "Water board: minutes and a birthday");
  await expect(both.getByText("Has both Work and Personal")).toBeVisible();
  await expect(both.getByRole("button", { name: /is right/ })).toHaveCount(0);
});

test("the beginning of a note is shown as text, in the list", async ({ page }) => {
  await page.goto("/e2e-fixtures/label-review.html");
  const one = item(page, "Budget question 1");
  await one.getByRole("button", { name: "Budget question 1", exact: true }).click();
  await expect(one.getByText("Hello, the budget for n10 is attached.")).toBeVisible();
  expect(await page.evaluate(() => (window as any).pwned)).toBeUndefined();
  await one.getByRole("button", { name: "Budget question 1", exact: true }).click();
  await expect(one.getByText("Hello, the budget")).toHaveCount(0);
});

test("several at once: search, select, set, and undo them together", async ({ page }) => {
  await page.goto("/e2e-fixtures/label-review.html");
  await page.getByRole("searchbox").fill("question 1");
  await expect(page.getByText("11 notes", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Select all 11" }).click();
  await page.getByRole("checkbox", { name: "Select Budget question 10" }).uncheck();
  await page.screenshot({ path: "test-results/label-review-selected.png" });
  await page.getByRole("button", { name: "Set to Work" }).click();
  await expect(page.getByText("10 notes set to Work.")).toBeVisible();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByText("10 notes put back.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Select all 11" })).toBeVisible();
});

test("put right what is wrong, say the rest is right, and go on", async ({ page }) => {
  await page.goto("/e2e-fixtures/label-review.html");
  await page.getByRole("button", { name: "Change to Work: Budget question 1", exact: true }).click();
  // 50 on the page, less the decided one and the one with both labels.
  await page.getByRole("button", { name: "The other 48 are right" }).click();
  await expect(page.getByText("48 notes marked as right.")).toBeVisible();
  await item(page, "Water board: minutes and a birthday").getByRole("button", { name: /Change to Work/ }).click();
  await page.getByRole("button", { name: "Next notes" }).click();
  await expect(page.getByRole("button", { name: "To check 22" })).toBeVisible();
  await expect(page.getByText("22 notes", { exact: true })).toBeVisible();
});

test("what a fixed rule decided is left out of a bulk change, and says so", async ({ page }) => {
  await page.goto("/e2e-fixtures/label-review.html");
  await page.getByRole("button", { name: /^Recent/ }).click();
  await page.getByRole("searchbox").fill("c");
  await page.getByRole("searchbox").fill("clinic");
  await expect(page.getByText("Personal, by a fixed rule")).toBeVisible();
  await page.getByRole("button", { name: "Change to Work: Clinic appointment" }).click();
  await expect(page.getByText("Work ✓")).toBeVisible();
  await page.getByRole("button", { name: "Undo: Clinic appointment" }).click();
  await page.getByRole("searchbox").fill("");
  await page.getByRole("checkbox", { name: "Select Clinic appointment" }).check();
  await page.getByRole("checkbox", { name: "Select Budget question 1", exact: true }).check();
  await page.getByRole("button", { name: "Set to Work" }).click();
  await expect(page.getByText("1 note set to Work. 1 note left as it was: decided by a fixed rule, so change them one at a time.")).toBeVisible();
});

test("a note that changed leaves the list, and a failure keeps the page", async ({ page }) => {
  await page.goto("/e2e-fixtures/label-review.html");
  await page.evaluate(() => { (window as any).prismLabelFixture.skip = { n10: "changed" }; });
  await page.getByRole("button", { name: "Change to Work: Budget question 1", exact: true }).click();
  await expect(page.getByText("1 note left as it was: changed in the meantime.")).toBeVisible();
  await expect(item(page, "Budget question 1")).toHaveCount(0);
  await page.evaluate(() => { (window as any).prismLabelFixture.fail = "The vault did not answer. Try again."; });
  await page.getByRole("button", { name: "Change to Work: Budget question 2", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("The vault did not answer");
  await page.getByRole("button", { name: "Change to Work: Budget question 2", exact: true }).click();
  await expect(item(page, "Budget question 2").getByText("Work ✓")).toBeVisible();
});

test("a found pair is set up in two taps; other tags get names of their own", async ({ page }) => {
  await page.goto("/e2e-fixtures/label-review.html?empty");
  await page.getByRole("button", { name: "Work or personal" }).click();
  await page.getByRole("button", { name: "Start reviewing" }).click();
  await expect(page.getByRole("button", { name: "To check 72" })).toBeVisible();
  await page.getByRole("button", { name: "Add another" }).click();
  await expect(page.getByRole("button", { name: "Start reviewing" })).toBeDisabled();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("Mood");
  await page.getByRole("searchbox").fill("mood");
  await page.getByRole("button", { name: "Add mood/calm, on 12 notes" }).click();
  await page.getByRole("searchbox").fill("mood");
  await page.getByRole("button", { name: "Add mood/loud, on 9 notes" }).click();
  await expect(page.getByRole("textbox", { name: "What to call mood/calm" })).toHaveValue("Calm");
  await expect(page.getByRole("textbox", { name: "Properties start with" })).toHaveValue("mood");
  await page.getByRole("button", { name: "Start reviewing" }).click();
  await expect(page.getByRole("button", { name: /^Mood/ })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Change", exact: true }).click();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await page.getByRole("button", { name: "Yes, stop reviewing these" }).click();
  await expect(page.getByRole("heading", { name: "Work or personal" })).toBeVisible();
});

test("dark and narrow: nothing runs off the side; someone else is told why", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/e2e-fixtures/label-review.html?dark");
  await expect(page.getByRole("button", { name: "To check 72" })).toBeVisible();
  expect(await fits(page)).toBe(true);
  await page.screenshot({ path: "test-results/label-review-dark.png" });
  await page.goto("/e2e-fixtures/label-review.html?deny");
  await expect(page.getByRole("alert")).toHaveText(/Only the owner of this server can review labels/);
  await page.goto("/e2e-fixtures/label-review.html?old");
  await expect(page.getByRole("alert")).toHaveText(/needs a newer Prism Server/);
});
