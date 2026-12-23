import type { Page } from "@playwright/test";
import { test, expect } from "./browser-compat";

/**
 * A vault of ~32k notes with several big folders open (8,500 emails, 11,000 job receipts in 45
 * day folders, 1,600 promises): the sidebar must hold a screenful of rows, not every open row.
 */
test.use({ trace: "off" });

async function openLargeVault(page: Page) {
  await page.addInitScript(() => {
    const w = window as any;
    w.prismFixtureExtension = {
      seed: (notes: any[], make: any) => {
        const add = (n: number, path: (i: number) => string) => { for (let i = 0; i < n; i++) notes.push(make(`big-${notes.length}`, path(i), "")); };
        const p = (i: number) => String(i).padStart(5, "0");
        add(8500, (i) => `vault/messages/email/Email ${p(i)}`);
        add(11000, (i) => `vault/agent/dispatches/day ${String(i % 45).padStart(2, "0")}/run ${p(i)}`);
        add(1600, (i) => `vault/promises/proposed/Promise ${p(i)}`);
        add(2000, (i) => `vault/shop/Item ${p(i)}`);
        add(8000, (i) => `vault/library/shelf ${i % 100}/Book ${p(i)}`);
      },
    };
  });
  await page.goto("/e2e-fixtures/pages-nav.html");
  const tree = page.locator(".workspace-navigation").getByRole("tree", { name: "Pages" });
  await expect(tree).toBeVisible({ timeout: 20_000 });
  return tree;
}

test("many big folders open: the sidebar stays small and quick", async ({ page }) => {
  test.setTimeout(120_000);
  const tree = await openLargeVault(page);
  const timing = await page.evaluate(async (folders) => {
    const frame = () => new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    const scroller = document.querySelector(".workspace-nav-scroll")!;
    const seek = async (name: string) => {
      scroller.scrollTop = 0; await frame();
      for (let i = 0; i < 2000; i++) {
        const el = document.querySelector<HTMLElement>(`.page-tree-disclosure[aria-label="Expand ${name}"]`);
        if (el) return el;
        const top = scroller.scrollTop; scroller.scrollTop += scroller.clientHeight; await frame();
        if (scroller.scrollTop === top) break;
      }
      throw new Error(`no folder row ${name}`);
    };
    const expand: Record<string, number> = {};
    // Smallest-first from the bottom of the tree up, so finding a row never has to pass an open big folder.
    for (const f of folders) { const el = await seek(f); const t = performance.now(); el.click(); await frame(); expand[f] = Math.round(performance.now() - t); }
    const ui = (window as any).prismFixtureUI;
    const t = performance.now(); ui.getState().openTab("weekly", "Weekly review", "document"); await frame();
    const openTab = Math.round(performance.now() - t);
    const worst: number[] = []; let last = performance.now();
    for (let i = 0; i < 60; i++) { scroller.scrollTop += 400; await new Promise((r) => requestAnimationFrame(r)); const n = performance.now(); worst.push(n - last); last = n; }
    return { expand, openTab, worstFrame: Math.round(Math.max(...worst)), rows: document.querySelectorAll(".page-tree-row").length };
  }, ["promises", "proposed", "messages", "email", "agent", "dispatches", "day 03", "day 02", "day 01", "day 00"]);
  console.log("NAV-LARGE", JSON.stringify(timing));
  expect(timing.rows).toBeLessThan(300);
  // Generous for a busy machine; before the window these were 4–15 s.
  expect(Math.max(...Object.values(timing.expand), timing.openTab)).toBeLessThan(2_000);
  await expect(tree).toBeVisible();
});

const bigFolder = async (page: Page) => {
  const tree = await openLargeVault(page);
  await tree.getByRole("button", { name: "Expand messages", exact: true }).click();
  await tree.getByRole("button", { name: "Expand email", exact: true }).click();
  await expect(tree.getByRole("treeitem", { name: "Email 00000", exact: true })).toHaveAttribute("aria-setsize", "8500");
  return tree;
};
/** Scroll the sidebar by a number of rows, whatever a row's height is. */
const scrollRows = (page: Page, rows: number) => page.locator(".workspace-nav-scroll").evaluate((el, n) => { el.scrollTop += n * el.querySelector(".page-tree-row")!.getBoundingClientRect().height; }, rows);
const focused = (page: Page) => page.evaluate(() => {
  const el = document.activeElement as HTMLElement | null, box = document.querySelector(".workspace-nav-scroll")!.getBoundingClientRect(), r = el?.getBoundingClientRect();
  return { name: el?.textContent, inView: !!r && r.top >= box.top - 1 && r.bottom <= box.bottom + 1 };
});

test("the keyboard reaches every row of a long list, mounted or not", async ({ page }) => {
  const tree = await bigFolder(page);
  const first = tree.getByRole("treeitem", { name: "Email 00000", exact: true }).locator(".page-tree-open");
  await first.focus();
  for (let i = 0; i < 80; i++) await page.keyboard.press("ArrowDown");
  await expect.poll(() => focused(page)).toEqual({ name: "Email 00080", inView: true });
  await page.keyboard.press("End");
  await expect(tree.locator(".page-tree-open").last()).toBeFocused();
  await expect(tree.getByRole("treeitem", { name: "Email 00080", exact: true })).toHaveCount(0);
  expect((await focused(page)).inView).toBe(true);
  await page.keyboard.press("Home");
  await expect(tree.locator(".page-tree-open").first()).toBeFocused();
  expect((await focused(page)).inView).toBe(true);
});

test("a row being used survives scrolling away, and rows line up without gaps", async ({ page }) => {
  const tree = await bigFolder(page);
  const row = tree.getByRole("treeitem", { name: "Email 00003", exact: true });
  await row.locator(".page-tree-open").focus();
  await scrollRows(page, 2_000);
  await expect(tree.getByRole("treeitem", { name: "Email 02000", exact: true })).toBeAttached();
  expect((await focused(page)).name).toBe("Email 00003");
  // No blank or doubled line: neighbours on screen touch.
  const gaps = await tree.locator(".page-tree-row").evaluateAll((els: Element[]) => {
    const r = els.map((e) => e.getBoundingClientRect()).filter((b) => b.top > 0 && b.bottom < innerHeight);
    return r.slice(1).map((b, i) => Math.round(b.top - r[i]!.bottom)).filter(Boolean);
  });
  expect(gaps).toEqual([]);
});

test("a half-typed name survives scrolling away", async ({ page }) => {
  const tree = await openLargeVault(page);
  await tree.getByRole("button", { name: "Expand shop", exact: true }).click();
  await tree.getByRole("treeitem", { name: "Item 00003", exact: true }).locator(".page-tree-open").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
  const name = page.getByRole("textbox", { name: "Rename Item 00003" });
  await name.fill("Half typed");
  await scrollRows(page, 1_000);
  await expect(tree.getByRole("treeitem", { name: "Item 01000", exact: true })).toBeAttached();
  await expect(name).toHaveValue("Half typed");
});
