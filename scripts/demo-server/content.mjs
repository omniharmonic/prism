// The reviewer demo server's sample workspace. FICTIONAL ONLY: every name, project and number
// here is made up (most are the ones the browser fixtures use — apps/web/e2e-fixtures/databases.tsx,
// apps/server/test/fixtures/e2e-server.ts). Nothing here may name a real person, the owner, a real
// server or a real address; `apps/server/test/demo-server.test.ts` checks it against the
// public-snapshot personal-data patterns.
//
// Every note carries SAMPLE_TAG so a person can find all of it; the reset script removes every
// note in the demo vault anyway (the reviewer may create untagged pages).

export const SAMPLE_TAG = "demo-sample";
const at = "2026-10-01";
/** A date `days` from the seed run (YYYY-MM-DD), so sample tasks are never long overdue. */
const due = (now, days) => new Date(now + days * 86_400_000).toISOString().slice(0, 10);

const RICH =
  "<h2>Purpose</h2>" +
  "<p>A single, evolving place for <strong>notes</strong>, <em>tasks</em> and <u>sources</u> — shared with the people you choose.</p>" +
  '<p>Read the <a href="https://example.com/guide">guide</a> and <mark data-color="#fef08a" style="background-color: #fef08a; color: inherit">highlight</mark> what matters.</p>' +
  "<h2>How we work</h2>" +
  "<ul><li><p>Write things down where everyone can find them</p></li><li><p>Keep tasks small and visible</p></li><li><p>Review changes before they land</p></li></ul>" +
  '<ul data-type="taskList">' +
  '<li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked="checked"><span></span></label><div><p>Set up the workspace</p></div></li>' +
  '<li data-type="taskItem" data-checked="false"><label><input type="checkbox"><span></span></label><div><p>Invite the team</p></div></li>' +
  "</ul>" +
  "<blockquote><p>Good tools disappear; the work stays.</p></blockquote>" +
  "<pre><code>prism status   # is the server healthy?</code></pre>";

const task = (title, meta, body) => ({
  path: `Projects/Launch plan/${title}`,
  content: `<p>${body}</p>`,
  tags: ["task", SAMPLE_TAG],
  metadata: { title, ...meta },
});

/** The sample notes, in creation order (parents before children). `now` / `ownerEmail`: see commsNotes. */
export function sampleNotes({ now = Date.now(), ownerEmail = DEFAULT_OWNER_EMAIL } = {}) {
  return [
    {
      path: "Welcome",
      tags: [SAMPLE_TAG],
      metadata: { title: "Welcome to the Prism demo", icon: "👋" },
      content:
        "<p>This is a demo workspace with made-up content. Everything here can be changed — it is reset regularly.</p>" +
        "<h2>Things to try</h2>" +
        "<ul>" +
        "<li><p>Open <strong>A living workspace</strong> and edit it; changes save as you type.</p></li>" +
        "<li><p>Select text and add a <strong>comment</strong>.</p></li>" +
        "<li><p>Open the <strong>Launch plan</strong> database: switch between table and board, change a status.</p></li>" +
        "<li><p>Create a new page with <strong>New page</strong>, and find it again with search.</p></li>" +
        "<li><p>Look at a page's <strong>history</strong> in the page menu.</p></li>" +
        "<li><p>Settings → Account → <strong>Delete account</strong> deletes this demo account (the demo is reset afterwards).</p></li>" +
        "</ul>",
    },
    {
      path: "Projects/A living workspace",
      tags: ["research", SAMPLE_TAG],
      metadata: { title: "A living workspace", status: "in-progress", priority: "medium" },
      content: RICH,
    },
    {
      path: "Projects/Launch plan",
      tags: [SAMPLE_TAG],
      content: "<p>Plan and ship the next release. Keep tasks focused, visible and moving.</p>",
      metadata: {
        prism_type: "database",
        title: "Launch plan",
        prism_database: {
          version: 1,
          source: { tags: ["task", SAMPLE_TAG] },
          views: [
            { id: "table", name: "All tasks", type: "table", visible: ["status", "priority", "due"] },
            { id: "board", name: "By status", type: "board", groupBy: "status", visible: ["priority", "due"] },
          ],
        },
      },
    },
    task("Draft the announcement", { status: "in-progress", priority: "high", due: due(now, 2) }, "A short post: what is new, who it is for, how to try it."),
    task("Review onboarding copy", { status: "todo", priority: "medium", due: due(now, 5) }, "Read the first-run screens aloud; cut every sentence that is not needed."),
    task("Prepare release notes", { status: "todo", priority: "low", due: due(now, 9) }, "Collect the merged changes and group them by what people will notice."),
    task("Fix sign-in screen spacing", { status: "done", priority: "medium", due: due(now, -4) }, "The button sat too close to the field on small phones."),
    { path: "People/Mira Chen", tags: ["person", SAMPLE_TAG], metadata: { title: "Mira Chen", name: "Mira Chen", role: "Design", email: "mira.chen@example.com" }, content: "<p>Fictional teammate. Leads design for the launch.</p>" },
    { path: "People/Sam Rivera", tags: ["person", SAMPLE_TAG], metadata: { title: "Sam Rivera", name: "Sam Rivera", role: "Engineering", email: "sam.rivera@example.com" }, content: "<p>Fictional teammate. Looks after the server and the apps.</p>" },
    { path: "Projects/Atlas", tags: ["initiative", SAMPLE_TAG], metadata: { title: "Atlas", stage: "active", budget: 12500 }, content: "<p>Atlas: a fictional initiative to map how a small team shares its notes.</p>" },
    { path: "Projects/Beacon", tags: ["initiative", SAMPLE_TAG], metadata: { title: "Beacon", stage: "planning", budget: 800.5 }, content: "<p>Beacon: a fictional initiative about weekly updates.</p>" },
    {
      path: "Projects/Initiatives",
      tags: [SAMPLE_TAG],
      content: "",
      metadata: {
        prism_type: "database",
        title: "Initiatives",
        prism_database: { version: 1, source: { tags: ["initiative", SAMPLE_TAG] }, views: [{ id: "table", name: "All initiatives", type: "table", visible: ["stage", "budget"] }] },
      },
    },
    {
      path: "Notes/Weekly sync",
      tags: [SAMPLE_TAG],
      metadata: { title: "Weekly sync", date: at },
      content:
        "<h2>Agenda</h2><ol><li><p>Launch plan status</p></li><li><p>Open questions</p></li></ol>" +
        "<h2>Decisions</h2><p>Ship the announcement draft for review by Friday.</p>" +
        "<h2>Follow-ups</h2><p>Mira: final screenshots. Sam: release checklist.</p>",
    },
    ...commsNotes({ now, ownerEmail }),
  ];
}

// ── Comms sample content ────────────────────────────────────────────────────────────────────
// What the Comms app (iPhone/iPad) shows a reviewer. The demo server has NO bridges (no Matrix,
// no BlueBubbles, no mail account), and chat conversations (iMessage, WhatsApp, groups, forums)
// only exist when a bridge projects them. The one source the server projects from plain vault
// notes is email (apps/server/src/comms/email.ts: vault notes tagged `email`, COMMS_EMAIL_ENABLED),
// so the sample inbox is email conversations: one-to-one, group (several correspondents),
// multi-message with the owner's own replies, unread, and automated mail that files under Low
// priority. People notes carry the correspondents' addresses, so threads link to a person.
// Fictional only: example.com addresses, made-up people. Times are relative to the seed run.

export const DEFAULT_OWNER_EMAIL = "demo-owner@example.com";
const H = 3_600_000;

const COMMS_PEOPLE = [
  { name: "Alice Example", email: "alice.example@example.com", role: "Book club host" },
  { name: "Theo Marsh", email: "theo.marsh@example.com", role: "Trail crew lead" },
  { name: "Juniper Vale", email: "juniper.vale@example.com", role: "Bookkeeping" },
  { name: "Mira Chen", email: "mira.chen@example.com" },
  { name: "Sam Rivera", email: "sam.rivera@example.com" },
];

/** One conversation = a thread id and its messages, oldest first: from "me" = the owner. */
function commsThreads(ownerEmail) {
  const me = `Demo Owner <${ownerEmail}>`;
  const alice = "Alice Example <alice.example@example.com>";
  const theo = "Theo Marsh <theo.marsh@example.com>";
  const juniper = "Juniper Vale <juniper.vale@example.com>";
  const mira = "Mira Chen <mira.chen@example.com>";
  const sam = "Sam Rivera <sam.rivera@example.com>";
  const priya = "Priya Nair <priya.nair@example.com>";
  const news = "Field Notes Weekly <hello@news.example.com>";
  const shop = "Example Shop <orders@shop.example.com>";
  return [
    { id: "t-screenshots", subject: "Launch screenshots", msgs: [
      { from: mira, to: me, ago: 30 * H, body: "Hi! I have a first pass of the launch screenshots. Want me to send them as a folder or one by one?" },
      { from: me, to: mira, ago: 29 * H, body: "A folder is perfect, thank you. Please include the dark versions too." },
      { from: mira, to: me, ago: 2.5 * H, unread: true, body: "Done: light and dark, six screens each. I moved the search screen first because it tells the story best.\n\nOn Tuesday, you wrote:\n> A folder is perfect, thank you. Please include the dark versions too." },
    ] },
    { id: "t-trail", subject: "Trail crew weekend", msgs: [
      { from: theo, to: `${me}, ${alice}, ${juniper}`, ago: 52 * H, body: "Planning the trail crew weekend: Saturday morning meet at the east gate, bring gloves. Can everyone make it?" },
      { from: alice, to: `${theo}, ${me}, ${juniper}`, cc: "", ago: 50 * H, body: "I'm in. I can bring a thermos of tea for everyone." },
      { from: me, to: `${theo}, ${alice}, ${juniper}`, ago: 47 * H, body: "Count me in too. I'll take the 8:30 start." },
      { from: juniper, to: `${theo}, ${me}, ${alice}`, ago: 5 * H, unread: true, body: "Yes from me! Could we start at 9? I have an early errand. Also, I'll bring the first-aid kit." },
    ] },
    { id: "t-invoice", subject: "Invoice 1042 for October", msgs: [
      { from: juniper, to: me, ago: 7 * H, unread: true, body: "Hello, attached is invoice 1042 for October (4 hours of bookkeeping). Payment terms are 14 days. Thank you!\n\nJuniper Vale\nBookkeeping" },
    ] },
    { id: "t-maintenance", subject: "Server maintenance window", msgs: [
      { from: sam, to: me, ago: 76 * H, body: "I'd like to update the server on Sunday evening. Expect about ten minutes of downtime. Any objection?" },
      { from: me, to: sam, ago: 74 * H, body: "Sunday evening works. Please post in the weekly sync notes once it's done." },
      { from: sam, to: me, ago: 73 * H, body: "Will do. Thanks!" },
    ] },
    { id: "t-bookclub", subject: "Book club: December pick", msgs: [
      { from: alice, to: `${me}, ${theo}, ${mira}`, ago: 100 * H, body: "Time to choose December's book! My nominees: a short novel about lighthouse keepers, or a collection of garden essays. Vote by replying." },
      { from: theo, to: `${alice}, ${me}, ${mira}`, ago: 98 * H, body: "Lighthouse keepers, please." },
      { from: mira, to: `${alice}, ${me}, ${theo}`, ago: 96 * H, body: "Garden essays for me, but I'll happily read either." },
      { from: me, to: `${alice}, ${theo}, ${mira}`, ago: 95 * H, body: "Lighthouse keepers gets my vote as well." },
    ] },
    { id: "t-intro", subject: "Introduction: January workshop", msgs: [
      { from: priya, to: me, ago: 11 * H, unread: true, body: "Hello, Alice suggested I write to you. I'm organizing a small workshop on shared notes in January and would love to hear how your team works. Do you have twenty minutes next week?\n\nWarmly,\nPriya Nair" },
    ] },
    { id: "t-news", subject: "This week in Field Notes", labels: ["INBOX", "BULK"], msgs: [
      { from: news, to: me, ago: 20 * H, labels: ["INBOX", "BULK"], body: "Field Notes Weekly: five short stories about how small teams keep their notes, a reader question about templates, and a link round-up.\n\nYou are receiving this because you subscribed. Unsubscribe any time." },
    ] },
    { id: "t-receipt", subject: "Your Example Shop receipt", msgs: [
      { from: shop, to: me, ago: 140 * H, labels: ["INBOX", "TRANSACTIONAL"], body: "Thanks for your order #20457. Total: 24.00. Your receipt is attached. This is an automated message; replies are not read." },
    ] },
  ];
}

/** Sample people (linked to the threads by email address) and email notes for Comms. */
export function commsNotes({ now = Date.now(), ownerEmail = DEFAULT_OWNER_EMAIL } = {}) {
  const people = COMMS_PEOPLE.filter((p) => !["Mira Chen", "Sam Rivera"].includes(p.name)).map((p) => ({
    path: `People/${p.name}`,
    tags: ["person", SAMPLE_TAG],
    metadata: { title: p.name, name: p.name, role: p.role, email: p.email },
    content: `<p>Fictional contact for the Comms sample inbox.</p>`,
  }));
  const emails = [];
  for (const t of commsThreads(ownerEmail)) {
    t.msgs.forEach((m, i) => {
      const at = Math.round(now - m.ago);
      const labels = m.labels ?? ["INBOX", "DIRECT"];
      const id = `${t.id}-${i + 1}`;
      emails.push({
        path: `Messages/Email/${id}`,
        tags: ["email", SAMPLE_TAG],
        metadata: {
          type: "email", subject: t.subject, from: m.from, to: m.to, cc: m.cc ?? "", labels, threadId: t.id,
          messageId: `${id}@mail.example.com`, account: ownerEmail, lastMessageAt: at, date: new Date(at).toISOString(),
          isUnread: m.unread === true,
        },
        content: `# ${t.subject}\n\n**From:** ${m.from}  \n**To:** ${m.to}  \n**Date:** ${new Date(at).toISOString().slice(0, 16).replace("T", " ")}  \n\n---\n\n${m.body}`,
      });
    });
  }
  return [...people, ...emails];
}
