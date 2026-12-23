import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { forbidBrowserDialogs } from "./in-app-dialog-helpers";

/**
 * People review: the server owner's screen for merges, "not the same person" and the
 * identity review queue. Routes are faked in the page (people-review.tsx); the server
 * side is covered by apps/server/test/people-not-duplicates.test.ts, mcp-people.test.ts
 * and people-merge.test.ts. Fictional people only.
 */
const fixture = "/e2e-fixtures/people-review.html";
type Call = { method: string; path: string; body: Record<string, unknown> | null };
const calls = (page: Page) => page.evaluate(() => (window as unknown as { prismPeopleReview: { calls: Call[] } }).prismPeopleReview.calls);
const writes = async (page: Page) => (await calls(page)).filter((c) => c.method !== "GET");

test.beforeEach(async ({ page }) => {
  await forbidBrowserDialogs(page);
});

test("an agent's recommendation shows its reasoning; a merge is compared, previewed, then confirmed", async ({ page }) => {
  await page.goto(fixture);
  const items = page.getByTestId("merge-item");
  await expect(items).toHaveCount(2); // the recommendation (joined with its pair) + the other pair
  const rec = items.nth(0);
  await expect(rec).toContainText("Quinn Placeholder");
  await expect(rec).toContainText("Deleted account 4400001");
  await expect(rec.getByLabel("Agent's reasoning")).toContainText("Same Telegram id");
  await expect(rec).toContainText("confidence 82%");
  await expect(rec).toContainText("same Telegram id");

  await rec.getByRole("button", { name: "Compare and merge…" }).click();
  const columns = rec.getByTestId("merge-column");
  await expect(columns).toHaveCount(2);
  await expect(columns.nth(0)).toContainText("telegram");
  await expect(columns.nth(0).getByRole("radio")).toBeChecked(); // the suggested survivor
  expect(await writes(page)).toEqual([]);

  // Choosing the other note as survivor, then previewing, writes nothing.
  await columns.nth(1).getByRole("radio").check();
  await rec.getByRole("button", { name: "Preview merge" }).click();
  await expect(rec.getByTestId("merge-preview")).toContainText("Deleted account 4400001 stays");
  let merges = (await calls(page)).filter((c) => c.path.endsWith("/merge"));
  expect(merges.map((c) => [c.body!.dryRun, c.body!.canonicalId])).toEqual([[true, "p4"]]);

  // Changing the survivor discards the preview; preview again for the suggested one.
  await columns.nth(0).getByRole("radio").check();
  await expect(rec.getByTestId("merge-preview")).toHaveCount(0);
  await rec.getByRole("button", { name: "Preview merge" }).click();
  await expect(rec.getByTestId("merge-preview")).toContainText("Quinn Placeholder stays");
  await expect(rec.getByTestId("merge-preview")).toContainText("3 links move");

  // The write needs the in-app confirmation; Cancel there sends nothing.
  await rec.getByRole("button", { name: "Merge", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("Quinn Placeholder stays");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect((await calls(page)).filter((c) => c.path.endsWith("/merge") && c.body!.dryRun === false)).toEqual([]);

  await rec.getByRole("button", { name: "Merge", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Merge" }).click();
  await expect(items).toHaveCount(1); // the merged pair is gone; the other pair stays
  merges = (await calls(page)).filter((c) => c.path.endsWith("/merge") && c.body!.dryRun === false);
  expect(merges).toHaveLength(1);
  expect(merges[0]!.body).toMatchObject({ personIds: ["p3", "p4"], canonicalId: "p3", expect: { canonicalUpdatedAt: expect.any(String), secondaryUpdatedAt: expect.any(String) } });
  expect(merges[0]!.body!.confirmUnrelated).toBeUndefined();
});

test("not the same person is one click, leaves the merge list, and can be undone", async ({ page }) => {
  await page.goto(fixture);
  const items = page.getByTestId("merge-item");
  await expect(items).toHaveCount(2);
  await items.nth(1).getByRole("button", { name: "Not the same person" }).click();
  await expect(items).toHaveCount(1);
  expect((await writes(page)).map((c) => [c.method, c.path, c.body])).toEqual([["POST", "/api/admin/people/not-duplicates", { personIds: ["p1", "p2"] }]]);

  await page.getByRole("tab", { name: /Not the same person \(1\)/ }).click();
  const row = page.getByRole("list", { name: "Pairs marked not the same person" }).getByRole("listitem");
  await expect(row).toContainText("Robin Sample");
  await row.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByText("You have not ruled out any pair yet.")).toBeVisible();
  await page.getByRole("tab", { name: /Merges/ }).click();
  await expect(items).toHaveCount(2);
});

test("the review queue links a key to a person (optionally for every row with it) or dismisses it", async ({ page }) => {
  await page.goto(fixture);
  await page.getByRole("tab", { name: /Review queue \(2\)/ }).click();
  const rows = page.getByTestId("queue-item");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("+15550100");
  await expect(rows.nth(0)).toContainText("Avery Fictional");

  // One candidate is preselected; save the key and apply to all rows with it.
  await rows.nth(0).getByLabel("Also save this phone on the person").check();
  await rows.nth(0).getByLabel("Apply to all rows with this phone").check();
  await rows.nth(0).getByRole("button", { name: "Link" }).click();
  await expect(rows).toHaveCount(1);

  // Two candidates: Link stays disabled until one is chosen; Dismiss needs no choice.
  await expect(rows.nth(0).getByRole("button", { name: "Link" })).toBeDisabled();
  await rows.nth(0).getByRole("button", { name: "Dismiss" }).click();
  await expect(page.getByText("The review queue is empty.")).toBeVisible();

  expect((await writes(page)).map((c) => [c.path, c.body])).toEqual([
    ["/api/admin/people/candidates/c-a/resolve", { personId: "p5", addIdentity: true, applyToKey: true }],
    ["/api/admin/people/candidates/c-b/dismiss", { applyToKey: false }],
  ]);
});

test("anyone but the server owner is told so, and nothing is shown", async ({ page }) => {
  await page.goto(`${fixture}?forbidden`);
  await expect(page.getByRole("alert")).toHaveText("Only the server owner can review people.");
  await expect(page.getByTestId("merge-item")).toHaveCount(0);
});

for (const theme of ["light", "dark"] as const)
  test(`no axe violations (${theme})`, async ({ page }) => {
    await page.goto(theme === "dark" ? `${fixture}?dark` : fixture);
    await expect(page.getByTestId("merge-item")).toHaveCount(2);
    await page.getByTestId("merge-item").nth(0).getByRole("button", { name: "Compare and merge…" }).click();
    await expect(page.getByTestId("merge-column")).toHaveCount(2);
    const r = await new AxeBuilder({ page }).include("[data-testid=people-review]").analyze();
    expect(r.violations).toEqual([]);
  });
