import { test, expect, type Page } from "@playwright/test";
import { grantClipboard } from "./browser-compat";
import { serveAttachments, transferRequests, transferUrl, unzip } from "./transfer-helpers";

/** Pages & navigation (nested pages, move, Trash, page menu, synced favorites/recents, breadcrumbs, templates). */
const SHOTS = process.env.PAGES_NAV_SHOTS;
const url = (q = "") => `/e2e-fixtures/pages-nav.html${q}`;
const nav = (page: Page) => page.locator(".workspace-navigation").first();
const writes = (page: Page) => page.evaluate(() => (window as any).prismFixtureWrites as Array<Record<string, unknown>>);
const notePath = (page: Page, id: string) => page.evaluate((id) => (window as any).prismFixtureNotes.find((n: any) => n.id === id)?.path, id);
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` }); };
const tree = (page: Page) => nav(page).getByRole("region", { name: "Pages", exact: true });
const row = (page: Page, name: string) => tree(page).getByRole("button", { name, exact: true });
async function expand(page: Page, name: string) {
  await expect(row(page, name)).toBeVisible();
  const toggle = tree(page).getByRole("button", { name: `Expand ${name}`, exact: true });
  if (await toggle.count()) await toggle.click();
}

test("a page with sub-pages is one node: it opens, discloses its children, and adds a page inside", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url());
  // The open page's ancestors are revealed; "Prism" is a page AND the parent of its sub-pages.
  await expect(row(page, "Prism")).toBeVisible();
  await expect(nav(page).getByRole("button", { name: "Collapse Prism", exact: true })).toBeVisible();
  await expect(row(page, "Plan")).toBeVisible();
  await expect(row(page, "Week 1")).toHaveCount(0);
  await expand(page, "Plan");
  await expect(row(page, "Week 1")).toBeVisible();
  await row(page, "Prism").click();
  await expect(page.getByRole("heading", { name: "Rename Prism", exact: true })).toBeVisible();
  await shot(page, "tree-nested-1440");

  // "+" on a row creates the sub-page at once, title focused (NP-SB-13): type the name, Enter.
  await nav(page).getByRole("button", { name: "Add a page inside Prism", exact: true }).click();
  const title = page.getByRole("textbox", { name: "Document title" });
  await expect(title).toBeFocused();
  await expect(title).toHaveValue("Untitled");
  expect((await writes(page)).find((w) => w.create)).toMatchObject({ create: { path: "vault/Projects/Prism/Untitled" } });
  await title.fill("Roadmap");
  await title.press("Enter");
  await expect(page.getByRole("heading", { name: "Rename Roadmap", exact: true })).toBeVisible();
  await expect(row(page, "Roadmap")).toBeVisible();
});

// NP-SB-06
test("tree expansion persists on this device", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url());
  await expect(row(page, "Plan")).toBeVisible();
  await expect(row(page, "Week 1")).toHaveCount(0);
  await expand(page, "Plan");
  await expect(row(page, "Week 1")).toBeVisible();
  await page.reload();
  await expect(row(page, "Week 1")).toBeVisible(); // still open, nothing clicked
  await tree(page).getByRole("button", { name: "Collapse Plan", exact: true }).click();
  await expect(row(page, "Week 1")).toHaveCount(0);
  await page.reload();
  await expect(row(page, "Plan")).toBeVisible();
  await expect(row(page, "Week 1")).toHaveCount(0);
  // Remembered per account + vault, and nowhere but this device's storage.
  const keys = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("prism:tree-expanded:")));
  expect(keys).toHaveLength(1);
});

test("Move to… moves a page with its sub-pages, and the breadcrumbs follow", async ({ page }) => {
  await page.goto(url("?open=week1"));
  await expect(page.getByRole("navigation", { name: "Document location" })).toContainText("Plan");
  await nav(page).getByRole("button", { name: "Page actions for Plan", exact: true }).click();
  await page.getByRole("menuitem", { name: "Move to…" }).click();
  const dialog = page.getByRole("dialog", { name: "Move “Plan”" });
  await expect(dialog).toBeVisible();
  // Its own subtree is never offered as a destination.
  await dialog.getByLabel("Find a page or folder").fill("Week 1");
  await expect(dialog.getByRole("option")).toHaveCount(0);
  await dialog.getByLabel("Find a page or folder").fill("Archive");
  await shot(page, "move-picker-1440");
  await dialog.getByRole("option", { name: /Archive/ }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "Moved “Plan”" })).toBeVisible();
  expect(await notePath(page, "plan")).toBe("vault/Archive/Plan");
  expect(await notePath(page, "week1")).toBe("vault/Archive/Plan/Week 1");
  const move = (await writes(page)).find((w) => w.move);
  expect(move).toMatchObject({ move: "plan", newParentPath: "vault/Archive" });
  expect(typeof move!.if_updated_at).toBe("string");
  const crumbs = page.getByRole("navigation", { name: "Document location" });
  await expect(crumbs).toContainText("Archive");
  await crumbs.getByRole("button", { name: "Plan", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Rename Plan", exact: true })).toBeVisible();
});

test("drag and drop reparents a page and reorders siblings", async ({ page }) => {
  await page.goto(url());
  await expand(page, "Plan");
  // Drop Week 1 onto the middle of Archive → nested inside it.
  await row(page, "Week 1").dragTo(row(page, "Archive"));
  await expect.poll(() => notePath(page, "week1")).toBe("vault/Archive/Week 1");
  // Drop Plan on the top edge of "A living workspace" → reordered before it.
  const target = row(page, "A living workspace");
  const box = (await target.boundingBox())!;
  await row(page, "Plan").dragTo(target, { targetPosition: { x: 20, y: 2 } });
  await expect.poll(async () => (await writes(page)).filter((w) => (w.set as any)?.prism_order !== undefined).length).toBeGreaterThan(0);
  // The tree re-renders after the order write settles: poll (reading it once raced the refetch under load).
  await expect.poll(async () => {
    const order = await nav(page).locator(".page-tree-open").allTextContents();
    return order.indexOf("Plan") >= 0 && order.indexOf("Plan") < order.indexOf("A living workspace");
  }).toBe(true);
  expect(box.height).toBeGreaterThan(0);
});

test("drag and drop moves a page into a plain folder", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url());
  await expect(row(page, "Journal")).toBeVisible();
  // "Journal" has no page note of its own: a plain folder row.
  await row(page, "Plan").dragTo(row(page, "Journal"));
  await expect.poll(() => notePath(page, "plan")).toBe("vault/Journal/Plan");
  expect(await notePath(page, "week1")).toBe("vault/Journal/Plan/Week 1");
  expect((await writes(page)).find((w) => w.move === "plan")).toMatchObject({ newParentPath: "vault/Journal" });
});

test("drag and drop moves a plain folder, never into itself", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url());
  await expect(row(page, "Areas")).toBeVisible();
  await expect(row(page, "Areas").locator("xpath=..")).toHaveAttribute("draggable", "true");
  // Onto its own sub-folder: refused, nothing written.
  await tree(page).getByRole("button", { name: "Expand Areas", exact: true }).click();
  await expect(row(page, "Research")).toBeVisible();
  const before = (await writes(page)).length;
  await row(page, "Areas").dragTo(row(page, "Research"));
  await page.waitForTimeout(300);
  expect(await notePath(page, "watersheds")).toBe("vault/Areas/Research/Bioregions/Watersheds/South Platte");
  expect((await writes(page)).length).toBe(before);
  // Onto the middle of a page: everything under the folder moves inside it.
  await row(page, "Journal").dragTo(row(page, "Archive"));
  await expect.poll(() => notePath(page, "weekly")).toBe("vault/Archive/Journal/Weekly review");
  // Onto another plain folder.
  await row(page, "Areas").dragTo(row(page, "Projects"));
  await expect.poll(() => notePath(page, "watersheds")).toBe("vault/Projects/Areas/Research/Bioregions/Watersheds/South Platte");
  expect(await notePath(page, "prism")).toBe("vault/Projects/Prism");
});

test("a partial move reports what moved and finishes on retry", async ({ page }) => {
  await page.goto(url("?fail-move=week1"));
  await nav(page).getByRole("button", { name: "Page actions for Plan", exact: true }).click();
  await page.getByRole("menuitem", { name: "Move to…" }).click();
  const dialog = page.getByRole("dialog", { name: "Move “Plan”" });
  await dialog.getByLabel("Find a page or folder").fill("Archive");
  await dialog.getByRole("option", { name: /Archive/ }).click();
  const alert = page.getByRole("alert").filter({ hasText: "Part of “Plan” moved" });
  await expect(alert).toBeVisible();
  expect(await notePath(page, "plan")).toBe("vault/Archive/Plan");
  expect(await notePath(page, "week1")).toBe("vault/Projects/Prism/Plan/Week 1");
  await alert.getByRole("button", { name: "Finish move" }).click();
  await expect.poll(() => notePath(page, "week1")).toBe("vault/Archive/Plan/Week 1");
  expect((await writes(page)).filter((w) => w.move).at(-1)).toMatchObject({ moveId: "move-1" });
});

test("Trash: delete moves to Trash with Undo; the Trash restores and deletes permanently", async ({ page }) => {
  await page.goto(url());
  await nav(page).getByRole("button", { name: "Page actions for Plan", exact: true }).click();
  await page.getByRole("menuitem", { name: "Move to Trash" }).click();
  const toast = page.getByRole("status").filter({ hasText: "Moved “Plan” and 1 page inside to Trash" });
  await expect(toast).toBeVisible();
  await expect(row(page, "Plan")).toHaveCount(0);
  await toast.getByRole("button", { name: "Undo" }).click();
  await expect(row(page, "Plan")).toBeVisible();

  await nav(page).getByRole("button", { name: "Page actions for Plan", exact: true }).click();
  await page.getByRole("menuitem", { name: "Move to Trash" }).click();
  await expect(row(page, "Plan")).toHaveCount(0);
  await nav(page).getByRole("button", { name: "Trash", exact: true }).click();
  const trash = page.getByRole("dialog", { name: "Trash" });
  await expect(trash.getByRole("listitem", { name: "Plan" })).toContainText("1 page inside");
  await expect(trash).toContainText("Pages stay in the Trash until you delete them."); // NP-SB-10 retention notice
  await shot(page, "trash-1440");
  await trash.getByLabel("Search the Trash").fill("nothing-matches");
  await expect(trash).toContainText("No matching pages");
  await trash.getByLabel("Search the Trash").fill("plan");
  await trash.getByRole("button", { name: "Restore Plan" }).click();
  await expect(trash).toContainText("No matching pages");
  await trash.getByLabel("Search the Trash").fill("");
  await expect(trash).toContainText("Trash is empty");
  await trash.getByRole("button", { name: "Close Trash" }).click();
  await expand(page, "Plan");
  await expect(row(page, "Week 1")).toBeVisible();

  // Delete permanently is two explicit steps, from the Trash only.
  await nav(page).getByRole("button", { name: "Page actions for Archive", exact: true }).click();
  await page.getByRole("menuitem", { name: "Move to Trash" }).click();
  await nav(page).getByRole("button", { name: "Trash", exact: true }).click();
  await trash.getByRole("button", { name: "Delete Archive permanently" }).click();
  await trash.getByRole("button", { name: "Delete forever" }).click();
  await expect(trash).toContainText("Trash is empty");
  expect(await notePath(page, "archive")).toBeUndefined();
});

test("integration-owned pages can't be moved or trashed from the page menu", async ({ page }) => {
  await page.goto(url());
  await expand(page, "messages");
  await expand(page, "chat");
  await nav(page).getByRole("button", { name: "Page actions for Team room", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Move to…" })).toBeDisabled();
  await expect(page.getByRole("menuitem", { name: "Move to Trash" })).toBeDisabled();
  // …and each says why, in the menu itself (NP-PG-07).
  const reason = await page.getByRole("menuitem", { name: "Move to…" }).locator(".page-menu-detail").innerText();
  expect(reason.trim().length).toBeGreaterThan(10);
  await expect(page.getByRole("menuitem", { name: "Move to Trash" }).locator(".page-menu-detail")).toHaveText(reason);
  await page.keyboard.press("Escape");
  await expect(nav(page).getByRole("button", { name: "Add a page inside Team room" })).toHaveCount(0);
});

// NP-PG-15: a sub-page made from the tree's "+" is listed on its parent whether or not the parent is on screen.
const noteBody = (page: Page, id: string) => page.evaluate((id) => (window as any).prismFixtureNotes.find((n: any) => n.id === id)?.content as string, id);
const appends = async (page: Page) => (await writes(page)).filter((w) => "append" in w);
const rowsFor = (body: string, id: string) => body.split(`data-page-id="${id}"`).length - 1;

test("tree +: the parent is NOT open — its stored body gets the sub-page row, once", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url());
  await expand(page, "Prism");
  await row(page, "A living workspace").click(); // the open page is a sibling: "Plan" has no editor
  await expect(page.getByRole("heading", { name: "Rename A living workspace", exact: true })).toBeVisible();
  await nav(page).getByRole("button", { name: "Add a page inside Plan", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Document title" })).toHaveValue("Untitled");
  const created = (await writes(page)).find((w) => w.create) as { create: { path: string } };
  expect(created.create.path).toBe("vault/Projects/Prism/Plan/Untitled");
  await expect.poll(async () => (await appends(page)).length).toBe(1);
  const id = await page.evaluate(() => (window as any).prismFixtureNotes.find((n: any) => n.path === "vault/Projects/Prism/Plan/Untitled").id as string);
  expect((await appends(page))[0]).toMatchObject({ append: "plan", html: `<div data-type="child-page" data-page-id="${id}"></div>`, requestId: `subpage_${id}` });
  const body = await noteBody(page, "plan");
  expect(body.startsWith("<p>The plan.</p>"), "what the parent said is kept").toBe(true);
  expect(rowsFor(body, id)).toBe(1);
  await expect(page.getByRole("alert")).toHaveCount(0);
  // Opening the parent shows the row, and it opens the sub-page.
  await row(page, "Plan").click();
  await expect(page.locator(".tiptap .prism-child-page[data-state=ready]")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Open sub-page: Untitled" })).toBeVisible();
  expect(rowsFor(await noteBody(page, "plan"), id)).toBe(1);
});

test("tree +: the parent IS open — its editor adds the row and the server is not asked for a second one", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url());
  await expand(page, "Prism");
  await row(page, "Plan").click();
  await expect(page.getByRole("heading", { name: "Rename Plan", exact: true })).toBeVisible();
  await expect(page.locator(".tiptap[contenteditable=true]")).toBeVisible();
  await nav(page).getByRole("button", { name: "Add a page inside Plan", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Document title" })).toHaveValue("Untitled");
  const id = await page.evaluate(() => (window as any).prismFixtureNotes.find((n: any) => n.path === "vault/Projects/Prism/Plan/Untitled").id as string);
  // The row was saved by the parent's own editor BEFORE the new page took its place…
  expect(rowsFor(await noteBody(page, "plan"), id)).toBe(1);
  expect(await appends(page), "…so the server was not asked to add it").toEqual([]);
  // …and coming back shows the parent WITH the row — not the old text with the row offered as a foreign change.
  await row(page, "Plan").click();
  await expect(page.locator(`.tiptap .prism-child-page[data-page-id="${id}"]`)).toHaveCount(1);
  await page.waitForTimeout(1500); // past the editor's autosave
  expect(rowsFor(await noteBody(page, "plan"), id)).toBe(1);
  expect(await appends(page)).toEqual([]);
  expect(await page.evaluate(() => (window as any).prismFixtureUI.getState().ghostText ?? null), "the saved row is not offered back as a foreign change").toBeNull();
});

test("tree +: a locked parent — the page is still created and opened, and a notice says why it has no link", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url());
  await expand(page, "Prism");
  await row(page, "A living workspace").click();
  await expect(page.getByRole("heading", { name: "Rename A living workspace", exact: true })).toBeVisible();
  // Locked on the SERVER only (somebody else locked it a moment ago): this device's tree still thinks it is open.
  await page.evaluate(() => { const n = (window as any).prismFixtureNotes.find((x: any) => x.id === "plan"); n.metadata = { ...n.metadata, prism_locked: true }; });
  await nav(page).getByRole("button", { name: "Add a page inside Plan", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Document title" })).toHaveValue("Untitled");
  const notice = page.getByRole("alert").filter({ hasText: "is locked" });
  await expect(notice).toContainText("“Untitled” was created. “Plan” is locked, so it has no link on that page");
  expect(await notePath(page, await page.evaluate(() => (window as any).prismFixtureNotes.find((n: any) => n.path === "vault/Projects/Prism/Plan/Untitled").id))).toBe("vault/Projects/Prism/Plan/Untitled");
  expect(await noteBody(page, "plan")).toBe("<p>The plan.</p>");
  await expect(row(page, "Untitled")).toBeVisible();
});

test("tree +: a page created in a plain folder asks for no row anywhere", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url());
  // A folder's "+" opens the title-first dialog ("Choose page type"): the same rule holds on that path.
  await nav(page).getByRole("button", { name: "New page in Journal", exact: true }).click();
  const create = page.getByRole("dialog", { name: "New page", exact: true });
  await create.getByLabel("Page title").fill("Log");
  await create.getByRole("button", { name: "Create page", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Rename Log", exact: true })).toBeVisible();
  expect(((await writes(page)).find((w) => w.create) as { create: { path: string } }).create.path).toBe("vault/Journal/Log");
  await page.waitForTimeout(800);
  expect(await appends(page)).toEqual([]);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a page created OFFLINE under a page is listed on its parent when its queued create is delivered", async ({ page }) => {
  await page.goto(url());
  await expect(row(page, "Archive")).toBeVisible();
  // What `appendRowToClosedParent` keeps for a queued create (a temporary id is never written into a body)…
  const kept = await page.evaluate(async () => {
    const link = (window as any).prismFixtureSubPageLink;
    const tree = (window as any).prismFixtureNotes.map((n: any) => ({ id: n.id, path: n.path, tags: n.tags, metadata: n.metadata }));
    const how = await link.appendRowToClosedParent({ id: "offline-abc123", title: "Field trip", folder: "vault/Projects/Prism/Plan", tree });
    return { how, stored: JSON.parse(localStorage.getItem("prism:offline-sublinks") ?? "{}") };
  });
  expect(kept.how).toBe("queued");
  expect(kept.stored).toEqual({ "offline-abc123": { parentId: "plan", parentTitle: "Plan", title: "Field trip" } });
  expect(await appends(page)).toEqual([]);
  // …and the outbox's announcement that the create was delivered, with the page's real id.
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("prism:offline-note-resolved", { detail: { temporaryId: "offline-abc123", noteId: "real-77" } })));
  await expect.poll(async () => (await appends(page)).length).toBe(1);
  expect((await appends(page))[0]).toMatchObject({ append: "plan", html: '<div data-type="child-page" data-page-id="real-77"></div>', requestId: "subpage_real-77" });
  expect(await page.evaluate(() => localStorage.getItem("prism:offline-sublinks"))).toBeNull();
  // Delivered twice (two tabs): nothing is asked again.
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("prism:offline-note-resolved", { detail: { temporaryId: "offline-abc123", noteId: "real-77" } })));
  await page.waitForTimeout(300);
  expect((await appends(page)).length).toBe(1);
});

// NP-SB-07
test("tree row hover + and ⋯", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url());
  const plan = row(page, "Plan");
  await expect(plan).toBeVisible();
  const add = nav(page).getByRole("button", { name: "Add a page inside Plan", exact: true });
  const more = nav(page).getByRole("button", { name: "Page actions for Plan", exact: true });
  // Quiet at rest, revealed on hover (and on keyboard focus).
  const shown = (l: typeof add) => l.evaluate((el) => Number(getComputedStyle(el.closest(".page-tree-actions") ?? el).opacity) > 0.5);
  await page.mouse.move(900, 500);
  expect(await shown(add)).toBe(false);
  expect(await shown(more)).toBe(false);
  await plan.hover();
  await expect.poll(() => shown(add)).toBe(true);
  await expect.poll(() => shown(more)).toBe(true);
  await more.click();
  const menu = page.getByRole("menu");
  for (const name of ["Add to Favorites", "Duplicate", "Copy link", "Rename", "Move to…", "Open in new tab", "Move to Trash"]) await expect(menu.getByRole("menuitem", { name, exact: true }), name).toBeVisible();
  // Open in new tab: the page opens as a tab behind the one being read.
  await menu.getByRole("menuitem", { name: "Open in new tab", exact: true }).click();
  const tabs = page.getByRole("navigation", { name: "Open document tabs" });
  await expect(tabs.getByRole("button", { name: "Open Plan", exact: true })).toBeVisible();
  await expect(tabs.getByRole("button", { name: "Open A living workspace", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("status").filter({ hasText: "Opened “Plan” in a new tab" })).toBeVisible();
  await page.getByRole("button", { name: "Go to tab", exact: true }).click();
  await expect(tabs.getByRole("button", { name: "Open Plan", exact: true })).toHaveAttribute("aria-current", "page");
});

// NP-PG-07
test("page ⋯ menu: Open in new tab opens the page's own address", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url("?open=prism"));
  await expect(page.getByRole("heading", { name: "Rename Prism", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Page actions", exact: true }).click();
  const popup = page.waitForEvent("popup");
  await page.getByRole("menuitem", { name: "Open in new tab", exact: true }).click();
  expect((await popup).url()).toMatch(/\/page\/prism$/);
});

test("page ⋯ menu: favorite, duplicate, copy link, lock, export and history", async ({ page, context, browserName }) => {
  await grantClipboard(context, browserName);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url("?open=prism"));
  await expect(page.getByRole("heading", { name: "Rename Prism", exact: true })).toBeVisible();
  const open = async () => page.getByRole("button", { name: "Page actions", exact: true }).click();
  await open();
  await shot(page, "page-menu-1440");
  await page.getByRole("menuitem", { name: "Add to Favorites" }).click();
  await expect(page.getByRole("region", { name: "Favorites", exact: true })).toContainText("Prism");

  await open();
  await page.getByRole("menuitem", { name: "Copy link" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/\/page\/prism$/);

  await open();
  await page.getByRole("menuitem", { name: "Lock page" }).click();
  await expect(page.getByText("This page is locked, so editing is off.")).toBeVisible();
  await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", "false");
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(page.locator(".tiptap[contenteditable=true]")).toBeVisible();
  expect((await writes(page)).filter((w) => w.meta === "prism").map((w) => (w.set as any)?.prism_locked)).toEqual([true, false]);

  await open();
  const download = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: "Export as Markdown" }).click();
  expect((await download).suggestedFilename()).toBe("Prism.md");

  await open();
  await page.getByRole("menuitem", { name: "Version history" }).click();
  expect(await page.evaluate(() => { const s = (window as any).prismFixtureUI.getState(); return [s.contextPanelOpen, s.contextPanelTab]; })).toEqual([true, "history"]);

  await open();
  await page.getByRole("menuitem", { name: "Duplicate" }).click();
  await expect(page.getByRole("heading", { name: "Rename Prism (copy)", exact: true })).toBeVisible();
  expect((await writes(page)).find((w) => w.create)).toMatchObject({ create: { path: "vault/Projects/Prism (copy)", tags: ["page"] } });
});

// NP-SB-04
test("favorites reorder by drag and keyboard", async ({ page, browser }) => {
  const seed = { favorites: ["plan", "archive", "weekly"], recents: [] };
  await page.goto(url(`?prefs=${encodeURIComponent(JSON.stringify(seed))}`));
  const favorites = page.getByRole("region", { name: "Favorites", exact: true });
  const names = () => favorites.locator(".workspace-nav-row").evaluateAll((rows) => rows.map((r) => r.querySelector("button")!.textContent!.trim()));
  await expect.poll(names).toEqual(["Plan", "Archive", "Weekly review"]);
  // Keyboard: Alt+Shift+↓ moves the focused favorite down; focus stays on it and the move is announced.
  const plan = favorites.getByRole("button", { name: "Plan", exact: true });
  await plan.focus();
  await page.keyboard.press("Alt+Shift+ArrowDown");
  await expect.poll(names).toEqual(["Archive", "Plan", "Weekly review"]);
  await expect(plan).toBeFocused();
  await expect(favorites.getByRole("status")).toHaveText("Plan moved to position 2 of 3 in Favorites");
  await page.keyboard.press("Alt+Shift+ArrowDown");
  await page.keyboard.press("Alt+Shift+ArrowDown"); // already last: nothing happens
  await expect.poll(names).toEqual(["Archive", "Weekly review", "Plan"]);
  await page.keyboard.press("Alt+Shift+ArrowUp");
  await expect.poll(names).toEqual(["Archive", "Plan", "Weekly review"]);
  // Drag: "Weekly review" onto "Archive" puts it first.
  await favorites.locator(".workspace-nav-row", { hasText: "Weekly review" }).dragTo(favorites.locator(".workspace-nav-row", { hasText: "Archive" }));
  await expect.poll(names).toEqual(["Weekly review", "Archive", "Plan"]);
  // The order is the synced record: the server has it, and another device shows it.
  await expect.poll(async () => (await page.evaluate(() => (window as any).prismFixturePrefs())).prefs.favorites).toEqual(["weekly", "archive", "plan"]);
  const server = await page.evaluate(() => (window as any).prismFixturePrefs());
  const other = await browser.newContext();
  const second = await other.newPage();
  await second.goto(url(`?prefs=${encodeURIComponent(JSON.stringify(server.prefs))}`));
  const there = second.getByRole("region", { name: "Favorites", exact: true });
  await expect.poll(() => there.locator(".workspace-nav-row").evaluateAll((rows) => rows.map((r) => r.querySelector("button")!.textContent!.trim()))).toEqual(["Weekly review", "Archive", "Plan"]);
  await other.close();
});

test("favorites and recents sync through the server and migrate this device's shortcuts once", async ({ page, browser }) => {
  const scope = (origin: string) => JSON.stringify([origin + "/api", "default", "primary", "owner@example.test"]);
  await page.addInitScript((key) => {
    // This device's older per-device favorites (seeded once, before the first load).
    if (!sessionStorage.getItem("seeded")) {
      localStorage.setItem(key.replace(encodeURIComponent("ORIGIN"), encodeURIComponent(location.origin)), JSON.stringify({ version: 1, favorites: ["archive"], recents: [], legacyHandled: true }));
      sessionStorage.setItem("seeded", "1");
    }
  }, "prism:note-shortcuts:v1:" + encodeURIComponent(scope("ORIGIN")));
  await page.goto(url());
  const favorites = page.getByRole("region", { name: "Favorites", exact: true });
  await expect(favorites).toContainText("Archive");
  const migrations = (await writes(page)).filter((w) => (w.preferences as any)?.preferences?.favorites?.includes("archive"));
  expect(migrations.length).toBeGreaterThanOrEqual(1);
  await row(page, "Plan").click();
  await page.getByRole("button", { name: "Add to Favorites", exact: true }).click();
  await expect(favorites).toContainText("Plan");
  const server = await page.evaluate(() => (window as any).prismFixturePrefs());
  expect(server.prefs.favorites).toEqual(["plan", "archive"]);
  expect(server.prefs.recents.slice(0, 2)).toEqual(["plan", "living"]);
  await page.reload();
  await expect(favorites).toContainText("Plan");
  expect((await writes(page)).filter((w) => w.preferences && (w.preferences as any).preferences.favorites.length === 1)).toHaveLength(0);

  // Another device: no local storage at all, the server's record alone.
  const other = await browser.newContext();
  const phone = await other.newPage();
  await phone.setViewportSize({ width: 390, height: 844 });
  await phone.goto(url(`?prefs=${encodeURIComponent(JSON.stringify(server.prefs))}`));
  await phone.getByRole("button", { name: "Notes", exact: true }).click();
  const drawer = phone.getByRole("dialog", { name: "Workspace navigation" });
  await expect(drawer.getByRole("region", { name: "Favorites", exact: true })).toContainText("Plan");
  await expect(drawer.getByRole("region", { name: "Favorites", exact: true })).toContainText("Archive");
  await shot(phone, "drawer-favorites-390");
  await other.close();
});

test("⌘K lists recent pages first, and the palette opens the Trash and templates", async ({ page }) => {
  await page.goto(url(`?prefs=${encodeURIComponent(JSON.stringify({ recents: ["week1", "archive"] }))}`));
  // The shortcut is handled by the mounted shell: pressing it before the app has
  // rendered is lost (this flaked ~1 in 25 under load).
  await expect(row(page, "Prism")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+k");
  const search = page.getByRole("dialog", { name: "Search workspace" });
  const recent = search.getByRole("group", { name: "Recent pages" });
  await expect(recent.getByRole("option").first()).toContainText("A living workspace");
  await expect(recent).toContainText("Week 1");
  await shot(page, "command-k-recents-1440");
  await page.keyboard.press("Enter");
  await expect(search).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+k");
  await search.getByRole("combobox").fill("Open Trash");
  await search.getByRole("option", { name: "Open Trash" }).click();
  await expect(page.getByRole("dialog", { name: "Trash" })).toBeVisible();
});

test("breadcrumbs open parent pages, reveal folders, and collapse long trails", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url("?open=watersheds"));
  const crumbs = page.getByRole("navigation", { name: "Document location" });
  await expect(crumbs.getByRole("button", { name: "Show 1 more location" })).toBeVisible();
  await expect(crumbs).toContainText("Areas");
  await expect(crumbs).toContainText("Watersheds");
  await shot(page, "breadcrumbs-1440");
  await crumbs.getByRole("button", { name: "Show 1 more location" }).click();
  await page.getByRole("menuitem", { name: "Research" }).click();
  await expect(row(page, "Research")).toBeVisible();
  await page.goto(url("?open=week1"));
  await page.getByRole("navigation", { name: "Document location" }).getByRole("button", { name: "Prism", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Rename Prism", exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url("?open=watersheds"));
  // Phone (NP-PG-06): the header shows the page's name; tapping it lists the whole trail.
  const where = page.getByRole("navigation", { name: "Document location" }).getByRole("button", { name: "South Platte — show 4 locations" });
  await expect(where).toBeVisible();
  await where.click();
  await expect(page.getByRole("menu", { name: "Locations" }).getByRole("menuitem")).toHaveText(["Areas", "Research", "Bioregions", "Watersheds"]);
  await page.keyboard.press("Escape");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("New page from template copies the template's body, properties and tags", async ({ page }) => {
  await page.goto(url());
  await nav(page).getByRole("button", { name: "New page from template", exact: true }).click();
  const create = page.getByRole("dialog", { name: "New page", exact: true });
  const templates = create.getByRole("group", { name: "Templates" });
  await expect(templates.getByRole("button")).toHaveText(["Blank page", "Meeting notes", "Project brief", "Task", "Manage templates…"]);
  await shot(page, "templates-1440");
  await templates.getByRole("button", { name: "Project brief" }).click();
  // A template somebody else made: its tags are applied only when ticked (never silently).
  await create.getByRole("group", { name: "Tags from this template" }).getByRole("checkbox", { name: "project" }).check();
  await create.getByLabel("Page title").fill("Design sync");
  await create.getByRole("button", { name: "Create page", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Rename Design sync", exact: true })).toBeVisible();
  await expect(page.locator(".tiptap")).toContainText("Problem");
  const created = (await writes(page)).find((w) => w.create)!.create as Record<string, any>;
  expect(created.tags).toEqual(["project"]);
  expect(created.metadata).toMatchObject({ title: "Design sync", status: "planning", type: "document" });
  expect(created.path).toBe("vault/Projects/Prism/Design sync");
});

test("phone: the drawer tree offers page actions in a sheet and the header ⋯ works", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url());
  await page.getByRole("button", { name: "Notes", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "Workspace navigation" });
  await drawer.getByRole("button", { name: "Page actions for Plan", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "Plan" });
  await expect(sheet.getByRole("button", { name: "Move to Trash" })).toBeVisible();
  await shot(page, "phone-actions-sheet-390");
  await sheet.getByRole("button", { name: "Move to Trash" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Moved “Plan”" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Page actions", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "A living workspace" }).getByRole("button", { name: "Move to…" })).toBeVisible();
});


// ── wave 2D mounts (sharing) ─────────────────────────────────────────────────
test("sidebar: Shared with me lists shared pages for a member and opens them", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url("?shared"));
  const shared = nav(page).getByRole("region", { name: "Shared with me" });
  await expect(shared.getByRole("button", { name: /Archive/ })).toBeVisible();
  await expect(shared.getByRole("button", { name: /Archive/ })).toContainText("with sub-pages");
  await expect(tree(page)).toBeVisible(); // a member keeps the workspace sections
  await shared.getByRole("button", { name: /Weekly review/ }).click();
  await expect(page.getByRole("heading", { name: "Rename Weekly review", exact: true })).toBeVisible();
  await expect(shared.getByRole("button", { name: /Weekly review/ })).toHaveAttribute("aria-current", "page");
  await shot(page, "shared-with-me-1440");
  // Nothing shared → no section at all for a member.
  await page.goto(url());
  await expect(tree(page)).toBeVisible();
  await expect(nav(page).getByRole("region", { name: "Shared with me" })).toHaveCount(0);
});

test("sidebar: a guest sees Shared with me and none of the workspace sections", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url("?guest"));
  const shared = nav(page).getByRole("region", { name: "Shared with me" });
  await expect(shared.getByRole("button", { name: /Archive/ })).toBeVisible();
  await expect(nav(page).getByRole("region", { name: "Pages", exact: true })).toHaveCount(0);
  await expect(nav(page).getByRole("region", { name: "Tools", exact: true })).toHaveCount(0);
  for (const name of ["Messages", "New page", "Trash"]) await expect(nav(page).getByRole("button", { name, exact: true })).toHaveCount(0);
  await expect(nav(page).getByRole("button", { name: "Home", exact: true })).toBeVisible();
  await shot(page, "shared-with-me-guest-1440");
  // A guest with nothing shared gets the explicit empty state, still no workspace.
  await page.goto(url("?guest=empty"));
  await expect(nav(page).getByRole("region", { name: "Shared with me" })).toContainText("Nothing has been shared with you yet");
  await expect(nav(page).getByRole("region", { name: "Pages", exact: true })).toHaveCount(0);
});

test("page ⋯ menu ends with the page info footer", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url("?open=living"));
  await expect(page.getByRole("heading", { name: "Rename A living workspace", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Page actions", exact: true }).click();
  const info = page.locator(".page-menu dl.prism-page-info"); // beside the menu, not one of its items
  await expect(info).toBeVisible();
  const value = (label: string) => info.locator("div", { has: page.locator("dt", { hasText: new RegExp(`^${label}$`) }) }).locator("dd");
  // "Purpose" + "A shared place to think, write, and build with the same context."
  await expect(value("Word count")).toHaveText("13");
  await expect(value("Last edited by")).toHaveText("Ada Park");
  await expect(value("Created")).not.toHaveText("");
  await shot(page, "page-menu-info-1440");
});

test("Move to… confirms first when the move changes who can open the page", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url("?shared"));
  await expand(page, "Prism");
  await nav(page).getByRole("button", { name: "Page actions for Plan", exact: true }).click();
  await page.getByRole("menuitem", { name: "Move to…" }).click();
  const dialog = page.getByRole("dialog", { name: /Move/ });
  await dialog.getByRole("combobox").fill("Archive");
  await dialog.getByRole("option", { name: /Archive/ }).click();
  // Nothing moved yet: the notice names who gains access and asks.
  const notice = dialog.getByRole("alert");
  await expect(notice).toContainText("Ada Park, Grace Lin will gain access");
  expect(await notePath(page, "plan")).toBe("vault/Projects/Prism/Plan");
  await shot(page, "move-access-notice-1440");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(notice).toHaveCount(0);
  expect(await notePath(page, "plan")).toBe("vault/Projects/Prism/Plan");
  await dialog.getByRole("option", { name: /Archive/ }).click();
  await dialog.getByRole("button", { name: "Move to Archive anyway" }).click();
  await expect.poll(() => notePath(page, "plan")).toBe("vault/Archive/Plan");
  // A move that changes nobody's access goes straight through (no extra step).
  await nav(page).getByRole("button", { name: "Page actions for A living workspace", exact: true }).click();
  await page.getByRole("menuitem", { name: "Move to…" }).click();
  const again = page.getByRole("dialog", { name: /Move/ });
  await again.getByRole("combobox").fill("Journal");
  await again.getByRole("option", { name: /Journal/ }).first().click();
  await expect.poll(() => notePath(page, "living")).toBe("vault/Journal/A living workspace");
});

// NP-TX-03 (wave 3A): the page menu's "Export…" — sub-pages and images as a ZIP,
// one plain file when neither is wanted, PDF through the print dialog.
test("export with sub-pages and images", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => { (window as any).printCalls = 0; window.print = () => { (window as any).printCalls++; }; });
  await serveAttachments(page);
  await page.goto(transferUrl("?open=prism"));
  await expect(page.getByRole("heading", { name: "Rename Prism", exact: true })).toBeVisible();
  const open = async () => {
    await page.getByRole("button", { name: "Page actions", exact: true }).click();
    await page.getByRole("menuitem", { name: /^Export…/ }).click();
  };
  await open();
  const dialog = page.getByRole("dialog", { name: "Export “Prism”" });
  await expect(dialog.getByRole("radio")).toHaveText(["Markdown", "HTML", "PDF"]);
  const sub = dialog.getByRole("checkbox", { name: /Sub-pages/ });
  const files = dialog.getByRole("checkbox", { name: /Images and files/ });
  await expect(sub).toBeChecked();
  await expect(files).toBeChecked();
  await expect(dialog).toContainText("3 pages inside this one, in matching folders.");
  await expect(dialog).toContainText("Downloads a .zip");
  await shot(page, "export-page-1440");

  let download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Export", exact: true }).click();
  let file = await download;
  expect(file.suggestedFilename()).toBe("Prism.zip");
  await expect(dialog.getByRole("heading", { name: "Export ready" })).toBeVisible();
  await expect(dialog).toContainText("4 pages and 1 file in Prism.zip");
  const zip = await unzip(file);
  const image = [...zip.files.keys()].find((n) => n.startsWith("_attachments/"))!;
  expect([...zip.files.keys()].sort()).toEqual(["Prism.md", "Prism/A living workspace.md", "Prism/Plan.md", "Prism/Plan/Week 1.md", image, "_export.json"].sort());
  expect(zip.files.get("Prism.md")).toContain(`src="${image.replace(" ", "%20")}"`);
  expect(zip.files.get("Prism/Plan/Week 1.md")).toContain("First week.");
  expect((await transferRequests(page)).find((r) => r.export)!.export).toEqual({ scope: "page", noteId: "prism", format: "markdown", subpages: true, attachments: true });
  await dialog.getByRole("button", { name: "Done", exact: true }).click();

  // Neither sub-pages nor files: one plain file, made on this device.
  await open();
  await sub.uncheck();
  await files.uncheck();
  await expect(dialog).toContainText("Downloads one .md file");
  download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Export", exact: true }).click();
  file = await download;
  expect(file.suggestedFilename()).toBe("Prism.md");
  await expect(dialog).toHaveCount(0);
  expect((await transferRequests(page)).filter((r) => r.export)).toHaveLength(1);

  // PDF: the print dialog, for the page as it appears.
  await open();
  await dialog.getByRole("radio", { name: "PDF" }).click();
  await expect(sub).toHaveCount(0);
  await dialog.getByRole("button", { name: "Print…" }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).printCalls)).toBe(1);
});

// NP-MB-03 — what the phone page-actions sheet holds, its row size and how it is dismissed.
// Share, Find and Agent are NOT rows of this sheet today (Share is a header button, Agent lives in More, Find is
// keyboard-only): product gap recorded in PARITY-EVIDENCE.md.
test("phone: the page actions sheet lists every page action with 44px rows and closes three ways", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url());
  const open = async () => {
    await page.getByRole("button", { name: "Page actions", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "A living workspace" });
    await expect(sheet).toBeVisible();
    return sheet;
  };
  let sheet = await open();
  for (const name of ["Add to Favorites", "Copy link", "Move to…", "Lock page", "Version history", "Export as Markdown", "Move to Trash", "Duplicate"]) {
    const item = sheet.getByRole("button", { name, exact: true });
    await expect(item, name).toBeVisible();
    expect(await item.evaluate((el) => el.getBoundingClientRect().height), `${name} row height`).toBeGreaterThanOrEqual(44);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  // Esc.
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  // The Close control.
  sheet = await open();
  await sheet.getByRole("button", { name: "Close sheet" }).click();
  await expect(sheet).toHaveCount(0);
  // The drag handle.
  sheet = await open();
  const handle = sheet.locator(".prism-mobile-sheet-handle");
  await handle.evaluate((element) => {
    for (const [type, y] of [["touchstart", 100], ["touchmove", 230], ["touchend", 230]] as const) {
      const event = new Event(type, { bubbles: true });
      Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX: 100, clientY: y }] });
      element.dispatchEvent(event);
    }
  });
  await expect(sheet).toHaveCount(0);
});

// ── NP-PG-18: Duplicate copies the sub-pages too ─────────────────────────────
const fixtureNotes = (page: Page) => page.evaluate(() => ((window as any).prismFixtureNotes as Array<{ id: string; path: string; tags: string[]; metadata: Record<string, unknown> }>).map((n) => ({ id: n.id, path: n.path, trashed: n.tags.includes("prism-trashed"), order: n.metadata?.prism_order ?? null })));
const copies = async (page: Page) => (await fixtureNotes(page)).filter((n) => n.path.startsWith("vault/Projects/Prism (copy)"));

test("Duplicate on a page with two levels of sub-pages copies them all, keeps their order, and one Undo trashes the whole copy", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url("?dup"));
  await expect(row(page, "Prism")).toBeVisible();
  await nav(page).getByRole("button", { name: "Page actions for Prism", exact: true }).click();
  await page.getByRole("menuitem", { name: "Duplicate", exact: true }).click();
  const toast = page.getByRole("status").filter({ hasText: "Duplicated 4 pages" });
  await expect(toast).toBeVisible();
  // ONE request did it; the app created nothing itself.
  const sent = await writes(page);
  expect(sent.filter((w) => w.duplicate)).toHaveLength(1);
  expect(sent.find((w) => w.duplicate)).toMatchObject({ duplicate: "prism" });
  expect(String(sent.find((w) => w.duplicate)!.requestId)).toMatch(/^dup-[0-9a-z]{10,}$/);
  expect(sent.some((w) => w.create)).toBe(false);
  // What exists on the "server": the page, both sub-pages and the sub-sub-page, with the same order keys.
  expect((await copies(page)).map((n) => [n.path, n.order]).sort()).toEqual([
    ["vault/Projects/Prism (copy)", null],
    ["vault/Projects/Prism (copy)/A living workspace", 2],
    ["vault/Projects/Prism (copy)/Plan", 1],
    ["vault/Projects/Prism (copy)/Plan/Week 1", null],
  ]);
  // The copy opens, and the sidebar shows it with its sub-pages in the ORIGINAL's order (Plan before "A living workspace").
  await expect(page.getByRole("heading", { name: "Rename Prism (copy)", exact: true })).toBeVisible();
  await expand(page, "Prism (copy)");
  await expect.poll(async () => {
    const text = await tree(page).innerText();
    const after = text.slice(text.indexOf("Prism (copy)"));
    return after.indexOf("Plan") > 0 && after.indexOf("Plan") < after.indexOf("A living workspace");
  }).toBe(true);
  await shot(page, "duplicate-subtree-1440");
  // The original is untouched.
  expect(await notePath(page, "week1")).toBe("vault/Projects/Prism/Plan/Week 1");

  await toast.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Moved the copy of “Prism” to Trash" })).toBeVisible();
  await expect(row(page, "Prism (copy)")).toHaveCount(0);
  expect((await copies(page)).map((n) => n.trashed)).toEqual([true, true, true, true]);
  expect((await writes(page)).filter((w) => w.trash)).toHaveLength(1);
  await expect(row(page, "Prism")).toBeVisible();
});

test("Duplicate says how many sub-pages were skipped; a partial copy offers Finish and Undo, and Finish never makes a second copy", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url("?dup&dup-skip=living&dup-fail=week1"));
  await nav(page).getByRole("button", { name: "Page actions for Prism", exact: true }).click();
  await page.getByRole("menuitem", { name: "Duplicate", exact: true }).click();
  const partial = page.getByRole("alert").filter({ hasText: "Copied 2 of 3 pages of “Prism”." });
  await expect(partial).toBeVisible();
  await expect(partial.getByRole("button", { name: "Undo" })).toBeVisible();
  expect((await copies(page)).map((n) => n.path).sort()).toEqual(["vault/Projects/Prism (copy)", "vault/Projects/Prism (copy)/Plan"]);
  await partial.getByRole("button", { name: "Finish" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Duplicated 3 pages (1 skipped)" })).toBeVisible();
  const sent = (await writes(page)).filter((w) => w.duplicate);
  expect(sent).toHaveLength(2);
  expect(sent[0]!.requestId).toBe(sent[1]!.requestId);
  expect((await copies(page)).map((n) => n.path).sort()).toEqual(["vault/Projects/Prism (copy)", "vault/Projects/Prism (copy)/Plan", "vault/Projects/Prism (copy)/Plan/Week 1"]);
  expect((await fixtureNotes(page)).filter((n) => n.path.includes("(copy) 2"))).toHaveLength(0);
});

test("without the server route the one page is copied and the toast says its sub-pages were not", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url());
  await nav(page).getByRole("button", { name: "Page actions for Prism", exact: true }).click();
  await page.getByRole("menuitem", { name: "Duplicate", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Duplicated “Prism”. Its 3 sub-pages were not copied" })).toBeVisible();
  expect((await copies(page)).map((n) => n.path)).toEqual(["vault/Projects/Prism (copy)"]);
});

test("phone: Duplicate from the page sheet copies the sub-pages and Undo works", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url("?dup"));
  await page.getByRole("button", { name: "Notes", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "Workspace navigation" });
  await drawer.getByRole("button", { name: "Page actions for Prism", exact: true }).click();
  await page.getByRole("dialog", { name: "Prism" }).getByRole("button", { name: "Duplicate" }).click();
  const toast = page.getByRole("status").filter({ hasText: "Duplicated 4 pages" });
  await expect(toast).toBeVisible();
  expect(await copies(page)).toHaveLength(4);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await shot(page, "duplicate-subtree-390");
  await toast.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Moved the copy of “Prism” to Trash" })).toBeVisible();
  expect((await copies(page)).every((n) => n.trashed)).toBe(true);
});
