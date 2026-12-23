import { test, expect } from "@playwright/test";
import { answerConfirm } from "./in-app-dialog-helpers";
const fixture = "/e2e-fixtures/connections.html";
test("actual workspace settings presents honest account rows and preserved processing evidence", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.goto(fixture);
  await expect(
    page.getByRole("heading", { name: "Connections", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Manage Matrix", exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByText("Saved credentials do not confirm a successful sync.", {
      exact: false,
    }),
  ).toBeVisible();
  // One honest row per account kind ServerPanel knows (INTEGRATION_FIELDS). BlueBubbles
  // (iMessage/SMS) joined in #212 (720ab72b); every row is named so the next new kind
  // fails here by name rather than as an off-by-one count.
  const accounts = page.getByRole("tabpanel", { name: "Accounts", exact: true });
  const accountRows = [
    "Proton Mail Bridge",
    "ClickUp",
    "Fireflies",
    "Fathom",
    "Notion",
    "GitHub",
    "Google",
    "Matrix",
    "BlueBubbles",
  ];
  await expect(accounts.getByRole("button", { name: /^Manage / })).toHaveText(
    accountRows.map((name) => new RegExp(`^${name}`)),
  );
  await page.screenshot({ path: info.outputPath("connections-desktop.png") });
  await page
    .getByRole("button", { name: "Manage Matrix", exact: true })
    .click();
  await expect(page.getByLabel("Homeserver", { exact: false })).toHaveValue(
    "https://matrix.example.test",
  );
  await expect(page.getByLabel("Access token", { exact: false })).toHaveValue(
    "",
  );
  await expect(
    page.getByRole("button", { name: "Save credentials" }),
  ).toBeDisabled();

  await page.getByRole("tab", { name: "Processing", exact: true }).click();
  await expect(
    page.getByText("Transcript linking", { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByText(/inferred from the newest vault note/),
  ).toBeVisible();
  await expect(
    page.getByText(/Calendar source has not reported recent notes/),
  ).toBeVisible();
  expect(
    await page.evaluate(() => (window as any).prismConnections.writes),
  ).toEqual([]);
});
test("Proton detection sends no password and requires explicit trust before saving", async ({
  page,
}) => {
  await page.goto(fixture);
  await page.getByRole("button", { name: "Manage Proton Mail Bridge" }).click();
  await page
    .getByLabel("Bridge password", { exact: false })
    .fill("fixture-bridge-secret");
  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  await page.getByLabel("Port", { exact: true }).fill("2143");
  await page.getByRole("button", { name: "Detect", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Save credentials" }),
  ).toBeDisabled();
  await page
    .getByRole("checkbox", { name: "I confirm this is my Proton Mail Bridge" })
    .check();
  await page.getByRole("button", { name: "Save credentials" }).click();
  await expect(page.getByRole("status")).toContainText(
    "Proton Mail Bridge credentials saved",
  );
  const writes = await page.evaluate(
    () => (window as any).prismConnections.writes,
  );
  expect(writes[0]).toMatchObject({
    op: "detect",
    kind: "proton-bridge",
    action: "detect-cert",
    body: { host: "127.0.0.1", port: 2143, security: "starttls" },
  });
  expect(writes[0].body.password).toBeUndefined();
  expect(writes[1]).toMatchObject({
    op: "save",
    kind: "proton-bridge",
    body: {
      username: "bridge@example.test",
      password: "fixture-bridge-secret",
      certSha256: "a".repeat(64),
      port: 2143,
    },
  });
  await page.getByRole("button", { name: "Manage Proton Mail Bridge" }).click();
  await expect(
    page.getByLabel("Bridge password", { exact: false }),
  ).toHaveValue("");
});
test("credential failure retains draft and optional scope values; sync and removal keep exact seams", async ({
  page,
}) => {
  await page.goto(fixture);
  await page.getByRole("button", { name: "Manage ClickUp" }).click();
  await page
    .getByLabel("API key", { exact: false })
    .fill("fixture-clickup-secret");
  await page.evaluate(() => {
    (window as any).prismConnections.fail = "save";
  });
  await page.getByRole("button", { name: "Save credentials" }).click();
  await expect(page.getByRole("alert")).toContainText("Fixture save failed");
  await expect(page.getByLabel("API key", { exact: false })).toHaveValue(
    "fixture-clickup-secret",
  );
  await expect(
    page.getByRole("checkbox", { name: "Only tasks assigned to me" }),
  ).not.toBeChecked();
  await page.evaluate(() => {
    (window as any).prismConnections.fail = "";
  });
  await page.getByRole("button", { name: "Save credentials" }).click();
  await expect(page.getByRole("status")).toContainText(
    "ClickUp credentials saved",
  );
  const saves = await page.evaluate(
    () => (window as any).prismConnections.writes,
  );
  expect(saves[1].body).toEqual({
    apiKey: "fixture-clickup-secret",
    teamId: "team-7",
    spaceIds: "space-a,space-b",
    assignedOnly: false,
  });
  await page.getByRole("button", { name: "Manage ClickUp" }).click();
  await page.getByRole("button", { name: "Sync now", exact: true }).click();
  await expect(page.getByRole("status")).toContainText(
    "3 imported · 1 updated",
  );
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await answerConfirm(page, "Cancel", "Remove the stored clickup credential?");
  expect(
    await page.evaluate(() =>
      (window as any).prismConnections.writes.filter(
        (w: any) => w.op === "remove",
      ),
    ),
  ).toEqual([]);
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await answerConfirm(page, "Remove");
  await expect(page.getByRole("status")).toContainText(
    "ClickUp credentials removed",
  );
});
test("unknown per-kind state cannot be mistaken for absent credentials or edited", async ({
  page,
}) => {
  await page.goto(fixture + "?unavailable");
  const row = page.getByRole("button", { name: "Manage Matrix", exact: true });
  await expect(row).toContainText("Status unavailable");
  await expect(row).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Manage ClickUp" }),
  ).toBeEnabled();
  await page.evaluate(() => {
    (window as any).prismConnections.failedKinds = [];
  });
  await page.getByRole("button", { name: "Refresh connections" }).click();
  await expect(row).toBeEnabled();
  await expect(row).toContainText("Credentials saved");
});
test("vault switch clears private credential draft and suppresses an old refresh", async ({
  page,
}) => {
  await page.goto(fixture);
  await page
    .getByRole("button", { name: "Manage Matrix", exact: true })
    .click();
  await page.getByLabel("Access token", { exact: false }).fill("private-draft");
  await page.evaluate(() => {
    (window as any).prismConnections.hold = "read:matrix";
  });
  await page.getByRole("button", { name: "Refresh connections" }).click();
  await expect
    .poll(() =>
      page.evaluate(() => typeof (window as any).prismConnections.release),
    )
    .toBe("function");
  await page.evaluate(() => {
    const f = (window as any).prismConnections;
    f.switchScope();
    f.release();
  });
  const row = page.getByRole("button", { name: "Manage Matrix", exact: true });
  await expect(row).toContainText("Not configured");
  await expect(page.getByLabel("Access token", { exact: false })).toHaveCount(
    0,
  );
  await row.click();
  await expect(page.getByLabel("Access token", { exact: false })).toHaveValue(
    "",
  );
  expect(
    await page.evaluate(() => (window as any).prismConnections.writes),
  ).toEqual([]);
});
test("outer non-owner admin reaches Connections while host controls and member gates remain intact", async ({
  page,
}, info) => {
  await page.goto(fixture + "?admin");
  await expect(
    page.getByRole("button", { name: "Manage Matrix", exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByRole("tab", { name: "Server operations" }),
  ).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.screenshot({path: info.outputPath("connections-admin-entry.png")});
  await page.goto(fixture + "?member");
  await expect(
    page.getByRole("heading", { name: "Connections", exact: true }),
  ).toHaveCount(0);
});
test("server operator actions preserve confirmation, dry run, notifications and write-only rotation", async ({
  page,
}) => {
  await page.goto(fixture);
  await page.getByRole("tab", { name: "Server operations" }).click();
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await answerConfirm(page, "Cancel", "Stop the tunnel?");
  expect(
    await page.evaluate(() => (window as any).prismConnections.writes),
  ).toEqual([]);
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await answerConfirm(page, "Stop tunnel");
  await expect(page.getByRole("status")).toContainText("Tunnel stop requested");
  await page.getByRole("button", { name: "Revoke all + notify" }).click();
  await answerConfirm(page, "Revoke", /Revoke \d+ token/);
  await expect(page.getByRole("status")).toContainText("notified 1");
  const legacy = await page.evaluate(() =>
    (window as any).prismConnections.writes.filter(
      (w: any) => w.op === "legacy",
    ),
  );
  expect(legacy.map((w: any) => w.body)).toEqual([
    { notify: true, dryRun: true },
    { notify: true, dryRun: false },
  ]);
  await page.getByTitle("Replace this vault's token (write-only)").click();
  await page
    .getByPlaceholder("new token — never shown again")
    .fill("fixture-vault-token");
  await page.getByRole("button", { name: "Replace", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("replaced");
  await expect(
    page.getByPlaceholder("new token — never shown again"),
  ).toHaveCount(0);
});
test("phone dark connections and credential forms fit with touch-sized controls", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(fixture + "?dark");
  await expect(
    page.getByRole("button", { name: "Manage Matrix", exact: true }),
  ).toBeEnabled();
  await page.screenshot({
    path: info.outputPath("connections-phone-dark.png"),
  });
  await page
    .getByRole("button", { name: "Manage Matrix", exact: true })
    .click();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  expect(
    (await page
      .getByRole("button", { name: "Save credentials" })
      .boundingBox())!.height,
  ).toBeGreaterThanOrEqual(44);
  await page
    .getByRole("button", { name: "Save credentials" })
    .scrollIntoViewIfNeeded();
  await page.screenshot({
    path: info.outputPath("connections-credentials-phone-dark.png"),
  });
});

test("connection sections support arrow keys and retain a same-vault draft", async ({
  page,
}) => {
  await page.goto(fixture);
  await page
    .getByRole("button", { name: "Manage Matrix", exact: true })
    .click();
  await page
    .getByLabel("Access token", { exact: false })
    .fill("unsaved-fixture-secret");
  await page.getByRole("tab", { name: "Accounts", exact: true }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(
    page.getByRole("tab", { name: "Processing", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("End");
  await expect(
    page.getByRole("tab", { name: "Server operations" }),
  ).toBeFocused();
  await page.keyboard.press("Home");
  await expect(page.getByLabel("Access token", { exact: false })).toHaveValue(
    "unsaved-fixture-secret",
  );
});

test("pending credential saves cannot duplicate or change fields and failures stay actionable", async ({
  page,
}) => {
  await page.goto(fixture);
  await page
    .getByRole("button", { name: "Manage Matrix", exact: true })
    .click();
  await page
    .getByLabel("Access token", { exact: false })
    .fill("fixture-secret");
  await page.evaluate(() => {
    Object.assign((window as any).prismConnections, {
      hold: "save",
      fail: "save",
    });
  });
  await page.getByRole("button", { name: "Save credentials" }).click();
  await expect(
    page.getByRole("button", { name: "Saving…", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByLabel("Access token", { exact: false }),
  ).toBeDisabled();
  await page.evaluate(() => (window as any).prismConnections.release());
  await expect(page.getByRole("alert")).toContainText("Fixture save failed");
  await expect(page.getByLabel("Access token", { exact: false })).toHaveValue(
    "fixture-secret",
  );
  expect(
    await page.evaluate(() => (window as any).prismConnections.writes.length),
  ).toBe(1);
});

test("failed status refresh disables an open form without losing its same-scope draft", async ({
  page,
}) => {
  await page.goto(fixture);
  await page
    .getByRole("button", { name: "Manage Matrix", exact: true })
    .click();
  await page
    .getByLabel("Access token", { exact: false })
    .fill("same-scope-draft");
  await page.evaluate(() => {
    (window as any).prismConnections.failedKinds = ["matrix"];
  });
  await page.getByRole("button", { name: "Refresh connections" }).click();
  await expect(
    page.getByRole("button", { name: "Close Matrix", exact: true }),
  ).toContainText("Status unavailable");
  await expect(page.getByLabel("Access token", { exact: false })).toHaveValue(
    "same-scope-draft",
  );
  await expect(
    page.getByRole("button", { name: "Save credentials" }),
  ).toBeDisabled();
  await page.evaluate(() => {
    (window as any).prismConnections.failedKinds = [];
  });
  await page.getByRole("button", { name: "Refresh connections" }).click();
  await expect(
    page.getByRole("button", { name: "Save credentials" }),
  ).toBeEnabled();
  await expect(page.getByLabel("Access token", { exact: false })).toHaveValue(
    "same-scope-draft",
  );
});

test("ingress and server sender configuration retain their explicit operator payloads", async ({
  page,
}) => {
  await page.goto(fixture);
  await page.getByRole("tab", { name: "Server operations" }).click();
  await page
    .getByRole("button", { name: "2. Add ingress rules & restart tunnel" })
    .click();
  await answerConfirm(page, "Add and restart");
  await expect(page.getByRole("status")).toContainText(
    "Routed: research.example.test",
  );
  const sender = page.getByPlaceholder("Prism <prism@example.test>");
  await sender.fill("Prism Team <team@example.test>");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("restart the server");
  expect(
    await page.evaluate(() => (window as any).prismConnections.writes),
  ).toEqual([
    { op: "ingress", vault: "personal" },
    {
      op: "config",
      key: "MAGIC_FROM",
      value: "Prism Team <team@example.test>",
      vault: "personal",
    },
  ]);
});

test("a late legacy-token dry run cannot prompt or revoke after a vault switch", async ({
  page,
}) => {
  await page.goto(fixture);
  await page.getByRole("tab", { name: "Server operations" }).click();
  let dialogs = 0;
  page.on("dialog", async (d) => {
    dialogs++;
    await d.dismiss();
  });
  await page.evaluate(() => {
    (window as any).prismConnections.hold = "legacy";
  });
  await page.getByRole("button", { name: "Revoke all + notify" }).click();
  await expect
    .poll(() =>
      page.evaluate(() => typeof (window as any).prismConnections.release),
    )
    .toBe("function");
  await page.evaluate(() => {
    const f = (window as any).prismConnections;
    f.switchScope();
    f.release();
  });
  await expect(
    page.getByRole("button", { name: "Manage Matrix", exact: true }),
  ).toContainText("Not configured");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect(dialogs).toBe(0);
  expect(
    await page.evaluate(() =>
      (window as any).prismConnections.writes.map((w: any) => w.body),
    ),
  ).toEqual([{ notify: true, dryRun: true }]);
});

test("phone server operations preserve readable fields without overflowing the viewport", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(fixture);
  await page.getByRole("tab", { name: "Server operations" }).click();
  await page.getByTitle("Replace this vault's token (write-only)").click();
  await expect(
    page.getByLabel("New access token for Personal notes"),
  ).toBeVisible();
  await page.getByLabel("Email 'from' address").scrollIntoViewIfNeeded();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: info.outputPath("connections-server-phone.png"),
  });
  expect(
    await page.evaluate(() => (window as any).prismConnections.writes),
  ).toEqual([]);
});

test("outer unknown role and missing integration seam never expose admin connections",async({page})=>{
 for(const suffix of ["?unknown", "?admin&no-integrations", "?no-viewer"]){
  await page.goto(fixture+suffix);
  await expect(page.getByRole("region",{name:"Workspace settings"})).toBeVisible();
  await expect(page.getByRole("tab",{name:"Connections",exact:true})).toHaveCount(0);
  await expect(page.getByRole("button",{name:"Manage Matrix"})).toHaveCount(0);
  expect(await page.evaluate(()=>(window as any).prismConnections.reads)).toEqual([]);
 }
});

test("removing admin authority hides the selected connection panel and restores an allowed tab",async({page})=>{
 await page.goto(fixture+"?admin&fallback");
 const connections=page.getByRole("tab",{name:"Connections",exact:true});
 await connections.click();
 await expect(page.getByRole("button",{name:"Manage Matrix"})).toBeVisible();
 await page.evaluate(()=>{const c=(window as any).prismConnections;c.hold="viewer";c.role="member";c.switchScope();});
 await expect(page.getByRole("button",{name:"Manage Matrix"})).toHaveCount(0);
 await expect.poll(()=>page.evaluate(()=>!!(window as any).prismConnections.viewerRelease)).toBe(true);
 await page.evaluate(()=>(window as any).prismConnections.viewerRelease());
 await expect(connections).toHaveCount(0);
 await expect(page.getByRole("tab",{name:"Vaults",exact:true})).toHaveAttribute("aria-selected","true");
 await expect(page.getByRole("tab",{name:"Server operations"})).toHaveCount(0);
 expect(await page.evaluate(()=>(window as any).prismConnections.writes)).toEqual([]);
});
