import { test, expect, type Page } from "@playwright/test";

const calls = (page: Page) => page.evaluate(() => (window as any).prismCleanupFixture.calls.filter((c: any) => c.method !== "GET" && !c.path.endsWith("/preview")));
const card = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

test("phone: make a rule for any tags and age, look, turn on, clean up, put back", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/e2e-fixtures/cleanup-settings.html");
  await page.getByRole("button", { name: "New rule" }).click();
  const draft = card(page, "New rule");
  await expect(draft.getByRole("button", { name: "Turn on" })).toBeDisabled();
  await expect(draft.getByRole("button", { name: "Show what it would remove" })).toBeDisabled();
  expect(await fits(page)).toBe(true); // the longest tag is on screen
  await draft.getByRole("searchbox").fill("al");
  await draft.getByRole("button", { name: "Add alert, on 640 notes" }).click();
  await draft.getByRole("searchbox").fill("tweet");
  await draft.getByRole("searchbox").press("Enter");
  await expect(draft.getByRole("button", { name: "Take out: tweet-draft" })).toBeVisible();
  await draft.getByRole("combobox").selectOption("any");
  await expect(draft.getByText("usually worth keeping")).toHaveCount(0);
  await draft.getByRole("searchbox").fill("meet");
  await draft.getByRole("searchbox").press("Enter");
  await expect(draft.getByText("Notes tagged meeting are usually worth keeping", { exact: false })).toBeVisible();
  await draft.getByRole("button", { name: "Take out: meeting" }).click();
  await draft.getByRole("spinbutton").fill("12");
  await draft.getByRole("button", { name: "Show what it would remove" }).click();
  await expect(draft.getByText("240 notes would move to the Trash", { exact: false })).toBeVisible();
  await draft.getByText("57 notes this old would be kept").click();
  await expect(draft.getByText("54 linked from another note")).toBeVisible();
  await expect(draft.getByRole("listitem").filter({ hasText: "Old note" })).toHaveCount(99);
  await draft.getByRole("button", { name: "Show more (140 left)" }).click();
  await expect(draft.getByRole("button", { name: "Show more (40 left)" })).toBeVisible();
  expect(await fits(page)).toBe(true);
  await page.screenshot({ path: "test-results/cleanup-settings-mobile.png", fullPage: true });
  // A tag that does not matter: say so, and look again before turning on.
  await draft.getByRole("button", { name: "Ignore the tag social, on 3 notes" }).click();
  await expect(draft.getByRole("button", { name: "Turn on" })).toBeDisabled();
  await draft.getByRole("button", { name: "Show what it would remove" }).click();
  expect(await calls(page)).toEqual([]);
  await draft.getByRole("button", { name: "Turn on" }).click();

  const made = card(page, "alert, tweet-draft");
  await expect(made.getByText("Tagged alert or tweet-draft, older than 12 days")).toBeVisible();
  await expect(made.getByText("On, waiting for the first clean-up")).toBeVisible();
  expect((await calls(page))[0].body).toMatchObject({ tags: ["alert", "tweet-draft"], days: 12, okTags: ["social"], folder: null, enabled: true });
  await made.getByRole("button", { name: "Clean up now" }).click();
  expect(await calls(page)).toHaveLength(1); // the run asks once more
  await made.getByRole("button", { name: "Yes, move 240 notes to the Trash" }).click();
  await expect(made.getByRole("progressbar")).toHaveAttribute("value", "60");
  await page.evaluate(() => (window as any).prismCleanupFixture.finish());
  await expect(made.getByText("moved 240 notes", { exact: false })).toBeVisible();
  await expect(made.getByText("On, every night")).toBeVisible();
  await expect(made.getByRole("button", { name: "Remove rule" })).toBeDisabled();
  await made.getByRole("button", { name: "Show", exact: true }).click();
  await made.getByRole("button", { name: "Put back: Old note 1", exact: true }).click();
  await expect(made.getByText("239 notes in this Trash")).toBeVisible();
  await made.getByRole("button", { name: "Put all back" }).click();
  await made.getByRole("button", { name: "Remove rule" }).click();
  await made.getByRole("button", { name: "Yes, remove this rule" }).click();
  await expect(made).toHaveCount(0);
});

test("changing a rule: another name saves at once, anything else must be looked at", async ({ page }) => {
  await page.goto("/e2e-fixtures/cleanup-settings.html");
  const low = card(page, "Low-importance email");
  await low.getByRole("button", { name: "Look or change" }).click();
  const save = low.getByRole("button", { name: "Save", exact: true });
  await expect(save).toBeEnabled();
  await low.getByRole("spinbutton").fill("20");
  await expect(save).toBeDisabled();
  await low.getByRole("spinbutton").fill("0");
  await expect(low.getByRole("alert")).toContainText("from 1 to 3,650");
  await expect(low.getByRole("button", { name: "Show what it would remove" })).toBeDisabled();
  await low.getByRole("spinbutton").fill("30");
  await low.getByRole("checkbox", { name: "Keep notes that other notes link to" }).uncheck();
  await expect(save).toBeDisabled();
  await low.getByRole("button", { name: "Show what it would remove" }).click();
  await low.getByRole("textbox", { name: "Name (optional)" }).fill("Newsletters");
  await save.click();
  await expect(card(page, "Newsletters")).toBeVisible();
  expect((await calls(page)).map((c: any) => [c.method, c.body.name, c.body.keepLinked])).toEqual([["PUT", "Newsletters", false]]);
});

test("a suggestion fills in a new rule that can be saved without turning it on", async ({ page }) => {
  await page.goto("/e2e-fixtures/cleanup-settings.html");
  await page.getByRole("button", { name: "Informational email" }).click();
  const draft = card(page, "New rule");
  await expect(draft.getByRole("spinbutton")).toHaveValue("90");
  await draft.getByRole("button", { name: "Save without turning on" }).click();
  await expect(card(page, "Informational email").getByText("Off", { exact: true })).toBeVisible();
  await expect(page.getByText("Start from")).toHaveCount(0);
});

test("errors are shown where they happen; someone who is not the owner sees no rules", async ({ page }) => {
  await page.goto("/e2e-fixtures/cleanup-settings.html?no-tags");
  await page.getByRole("button", { name: "New rule" }).click();
  await expect(page.getByRole("alert")).toContainText("Couldn’t load your tags");
  const low = card(page, "Low-importance email");
  await page.evaluate(() => { (window as any).prismCleanupFixture.busy = true; });
  await low.getByRole("button", { name: "Clean up now" }).click();
  await low.getByRole("button", { name: "Yes, move 240 notes to the Trash" }).click();
  await expect(low.getByRole("alert")).toContainText("Another clean-up is running");
  await page.goto("/e2e-fixtures/cleanup-settings.html?deny");
  await expect(page.getByRole("alert")).toContainText("Only the owner of this server");
  await expect(page.getByRole("region")).toHaveCount(0);
});
