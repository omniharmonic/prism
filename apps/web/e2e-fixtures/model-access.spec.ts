import { test, expect, type Page } from "@playwright/test";

const saves = (page: Page) => page.evaluate(() => (window as any).prismAccessFixture.calls.filter((c: any) => c.method === "PUT").map((c: any) => c.body));
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const ai = (page: Page, name: string) => page.getByRole("group", { name, exact: true });
const url = "/e2e-fixtures/model-access.html";
const none = { about: null, keepOn: null };

for (const dark of ["", "?dark"]) test(`phone${dark}: what each AI sees, that nothing is blocked, and what would have been held back`, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(url + dark);
  await expect(page.getByRole("status")).toHaveText("Only watching. Every AI can still open every note.");
  await expect(page.getByLabel("small-1 may see")).toHaveValue("all");
  await expect(page.getByLabel("Cloud Co may see")).toHaveValue("only");
  await expect(page.getByLabel("Any AI you add later may see")).toHaveValue("none");
  await expect(ai(page, "Cloud Co").getByText("Notes without one of these tags stay hidden.")).toBeVisible();
  await expect(page.getByText("4 notes of 30 it opened")).toBeVisible();
  await expect(page.getByText("Tagged garden, a, b, c and 1 more. Would be hidden from big-9")).toBeVisible();
  await expect(page.getByText("Nobody knows what is in it. Would be hidden from big-9")).toBeVisible();
  await expect(page.getByText("Private. Would be hidden from big-9")).toBeVisible();
  expect(await fits(page)).toBe(true);
  await page.screenshot({ path: `test-results/model-access${dark ? "-dark" : ""}.png`, fullPage: true });
});

test("first use: any tag, straight away, with nothing to set up anywhere else", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}?new`);
  await expect(page.getByRole("status")).toHaveText("Not set up yet. Every AI can open every note.");
  await page.getByLabel("Cloud Co may see").selectOption("except");
  await page.getByRole("button", { name: "Save and start watching" }).click();
  await expect(page.getByText("Add a tag for Cloud Co first.")).toBeVisible();
  expect(await saves(page)).toEqual([]);
  await ai(page, "Cloud Co").getByRole("button", { name: /^Add garden/ }).click();
  await ai(page, "Cloud Co").getByRole("searchbox").fill("rec");
  await page.keyboard.press("Enter");
  await page.getByLabel("Any AI you add later may see").selectOption("only");
  await page.getByRole("button", { name: "Save and start watching" }).click();
  await expect(page.getByText("Add a tag for Any AI you add later first.")).toBeVisible();
  await ai(page, "Any AI you add later").getByRole("button", { name: /^Add studio/ }).click();
  expect(await fits(page)).toBe(true);
  await page.screenshot({ path: "test-results/model-access-new.png", fullPage: true });
  await page.getByRole("button", { name: "Save and start watching" }).click();
  await expect(page.getByRole("status")).toHaveText("Only watching. Every AI can still open every note.");
  expect(await saves(page)).toEqual([{ watching: true, rules: [{ provider: "homebox", model: "*", access: "all" }, { provider: "cloudco", model: "*", access: { except: ["garden", "recipes"] } }], other: { only: ["studio"] }, privateChats: none }]);
});

test("the tags stay when the choice is turned round, one model can differ, and changes can be undone", async ({ page }) => {
  await page.goto(url);
  await page.getByLabel("Cloud Co may see").selectOption("except");
  await expect(ai(page, "Cloud Co").getByText("Notes you haven’t tagged can still be seen.")).toBeVisible();
  await page.getByLabel("One model needs its own choice?").selectOption("cloudco:big-10");
  await page.getByLabel("big-10 may see").selectOption("all");
  await expect(ai(page, "Cloud Co").getByText("All its other models: big-9")).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  expect((await saves(page))[0].rules).toEqual([{ provider: "homebox", model: "*", access: "all" }, { provider: "cloudco", model: "*", access: { except: ["studio"] } }, { provider: "cloudco", model: "big-10", access: "all" }]);
  await page.getByRole("button", { name: "Remove the choice for big-10" }).click();
  await expect(page.getByLabel("big-10 may see")).toHaveCount(0);
  await page.getByRole("button", { name: "Undo changes" }).click();
  await expect(page.getByLabel("big-10 may see")).toHaveValue("all");
  expect((await saves(page)).length).toBe(1);
});

test("what counts as private, and where it stays, in the owner's own words", async ({ page }) => {
  await page.goto(url);
  const words = page.getByLabel("What counts as private in a conversation");
  await expect(words).toHaveValue("health, money or finances");
  await words.fill("The merger and client names");
  await page.getByLabel("Keep those on").selectOption("cloudco:big-9");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  expect((await saves(page))[0].privateChats).toEqual({ about: "The merger and client names", keepOn: { provider: "cloudco", model: "big-9" } });
  await page.goto(`${url}?noauto`);
  await expect(page.getByRole("status")).toBeVisible();
  await expect(words).toHaveCount(0);
});

test("an AI added later follows the last line, and gets a choice of its own only when asked", async ({ page }) => {
  await page.goto(`${url}?later`);
  await expect(page.getByLabel("fresh-1 may see")).toHaveValue("none");
  await expect(ai(page, "fresh-1").getByText("New. Same as “Any AI you add later”")).toBeVisible();
  await page.getByLabel("fresh-1 may see").selectOption("all");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  expect((await saves(page))[0].rules.at(-1)).toEqual({ provider: "newco", model: "*", access: "all" });
});

test("a refusal is shown and loses nothing; watching can be stopped", async ({ page }) => {
  await page.goto(url);
  await page.getByRole("button", { name: "Stop watching" }).click();
  await expect(page.getByRole("status")).toHaveText("Off. Every AI can open every note, and nothing is recorded.");
  expect((await saves(page))[0]).toMatchObject({ watching: false, other: { only: [] } });
  await page.getByLabel("small-1 may see").selectOption("none");
  await page.evaluate(() => { (window as any).prismAccessFixture.fail = "Not like that."; });
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Not like that.");
  await expect(page.getByLabel("small-1 may see")).toHaveValue("none");
});

test("no Omni, not the owner, an older server", async ({ page }) => {
  await page.goto(`${url}?off`);
  await expect(page.getByRole("alert")).toContainText("doesn’t have Omni turned on");
  await page.goto(`${url}?deny`);
  await expect(page.getByRole("alert")).toContainText("Only the owner of this server");
  await page.goto(`${url}?old`);
  await expect(page.getByRole("alert")).toContainText("needs a newer Prism Server");
});
