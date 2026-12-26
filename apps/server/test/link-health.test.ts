/**
 * Link health (src/worker/link-health.ts): read-only measures of how well the
 * newest notes are linked. Offline: the listings are injected.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { config } from "../src/config";
import {
  buildTargets,
  floorsFromEnv,
  lastLinkHealthOutcome,
  LINK_MEASURES,
  linkHealthDue,
  measureLinks,
  personMail,
  projectValueResolves,
  runLinkHealthOnce,
  wikilinkTarget,
  type LinkRow,
} from "../src/worker/link-health";

const person = (id: string, slug: string): LinkRow => ({ id, path: `vault/people/${slug}`, tags: ["person"], metadata: {} });
const PEOPLE = [person("p1", "ann"), person("p2", "bo")];
const PROJECTS: LinkRow[] = [
  { id: "j1", path: "vault/projects/openworks/PROJECT", tags: ["project"], metadata: { title: "OpenWorks", aliases: ["OC"] } },
  { id: "j2", path: "vault/projects/legacy", tags: ["project"], metadata: {} },
];
const ORGS: LinkRow[] = [{ id: "o1", path: "vault/organizations/acme", tags: ["organization"], metadata: {} }];
const link = (sourceId: string, targetId: string, relationship: string) => ({ sourceId, targetId, relationship });

test("link-health: wikilink targets and project values", () => {
  assert.equal(wikilinkTarget("[[vault/people/ann|Ann]]"), "vault/people/ann");
  assert.equal(wikilinkTarget("[[vault/projects/x/PROJECT#Goals]]"), "vault/projects/x/PROJECT");
  assert.equal(wikilinkTarget("ann@x.org"), null);
  assert.equal(wikilinkTarget(7), null);
  const t = buildTargets(PEOPLE, PROJECTS, ORGS, 5000);
  assert.equal(projectValueResolves("[[vault/projects/openworks/PROJECT]]", t), true);
  assert.equal(projectValueResolves("[[vault/projects/openworks]]", t), false, "the folder form is not a note");
  assert.equal(projectValueResolves("[[vault/projects/legacy]]", t), true, "a legacy note AT the folder path is a note");
  assert.equal(projectValueResolves("openworks", t), true);
  assert.equal(projectValueResolves("oc", t), true, "alias, any case");
  assert.equal(projectValueResolves("Sprint 6 (10/6 - 10/20)", t), false);
  assert.equal(projectValueResolves("", t), false);
});

test("link-health: every measure from sampled rows (pure)", () => {
  const t = buildTargets(PEOPLE, PROJECTS, ORGS, 5000);
  const m = measureLinks(
    {
      meeting: [
        { id: "m1", tags: ["meeting"], metadata: { attendees: ["ann@x.org"], projects: ["[[vault/projects/openworks/PROJECT]]"] }, links: [link("m1", "p1", "attended-by")] },
        { id: "m2", tags: ["meeting"], metadata: { attendees: ["[[vault/people/bo]]", "[[vault/people/ghost]]"], projects: ["[[vault/projects/openworks]]"] }, links: [] },
        { id: "m3", tags: ["meeting"], metadata: { attendees: ["Someone"] }, links: [] },
      ],
      transcript: [
        { id: "t1", tags: ["transcript", "meeting"], metadata: {}, links: [] },
        { id: "t2", tags: ["transcript"], metadata: { meetingNoteId: "m1" }, links: [] },
        { id: "t3", tags: ["transcript"], metadata: {}, links: [link("m2", "t3", "has-transcript")] },
        { id: "t4", tags: ["transcript"], metadata: {}, links: [link("t4", "p1", "attended-by")] },
        // A Fireflies empty-source stub is not a transcript for this measure.
        { id: "t5", tags: ["transcript", "fireflies", "fireflies-empty-source"], metadata: {}, links: [] },
      ],
      task: [
        { id: "k1", tags: ["task"], metadata: { project: "openworks" }, links: [] },
        { id: "k2", tags: ["task"], metadata: { project: "Product Milestones" }, links: [link("k2", "j1", "belongs-to")] },
        { id: "k3", tags: ["task"], metadata: {}, links: [] },
      ],
      email: [
        { id: "e1", tags: ["email"], metadata: {}, links: [link("e1", "p2", "email-from")] },
        { id: "e2", tags: ["email"], metadata: {}, links: [] },
      ],
      "message-thread": [{ id: "h1", tags: ["message-thread"], metadata: {}, links: [link("h1", "p1", "messages-with")] }],
      person: [
        { id: "p1", tags: ["person"], metadata: {}, links: [link("m1", "p1", "attended-by")] },
        { id: "p2", tags: ["person"], metadata: {}, links: [] },
      ],
    },
    t,
  );
  assert.deepEqual(m["meeting.person"], { n: 3, hit: 2 }, "a vault link or a person wikilink counts; an address or a name does not");
  assert.deepEqual(m["meeting.project"], { n: 3, hit: 1 });
  assert.deepEqual(m["meeting.project.resolved"], { n: 2, hit: 1 });
  assert.deepEqual(m["transcript.meeting"], { n: 4, hit: 3 });
  assert.deepEqual(m["task.project"], { n: 3, hit: 2 });
  assert.deepEqual(m["task.project.resolved"], { n: 2, hit: 1 });
  assert.deepEqual(m["email.person"], { n: 2, hit: 1 });
  assert.deepEqual(m["thread.person"], { n: 1, hit: 1 });
  assert.deepEqual(m["person.linked"], { n: 2, hit: 1 });
  // Wikilinks into known folders: ann? no — bo (ok), ghost (dangling), openworks/PROJECT (ok), openworks folder (dangling).
  assert.deepEqual(m.dangling, { n: 4, hit: 2 });
  assert.deepEqual(Object.keys(m).sort(), [...LINK_MEASURES].sort());
});

test("link-health: a truncated target listing never produces dangling counts", () => {
  const t = buildTargets(PEOPLE, PROJECTS, ORGS, 2); // people + projects hit the cap of 2
  assert.deepEqual(t.truncated, ["person", "project"]);
  const m = measureLinks({ meeting: [{ id: "m", tags: ["meeting"], metadata: { attendees: ["[[vault/people/ghost]]"], projects: ["[[vault/projects/nope/PROJECT]]"], organizations: ["[[vault/organizations/nope]]"] }, links: [] }] }, t);
  assert.deepEqual(m.dangling, { n: 1, hit: 1 }, "only the organization listing is complete");
});

test("link-health: floors come from the environment, by measure", () => {
  assert.deepEqual(floorsFromEnv({ LINK_HEALTH_MIN_MEETING_PROJECT_RESOLVED: "0.8", LINK_HEALTH_MAX_DANGLING: "0.1", LINK_HEALTH_MIN_EMAIL_PERSON: "nope", LINK_HEALTH_MIN_TASK_PROJECT: "7" }), {
    "meeting.project.resolved": 0.8,
    dangling: 0.1,
  });
});

test("link-health: levels, the drop rule, floors, persistence and errors (injected listing)", async () => {
  const store = new Map<string, string>();
  const calls: Array<{ tag: string; keys: readonly string[]; limit: number; withLinks: boolean }> = [];
  const meetings = (linked: number, total: number): LinkRow[] =>
    Array.from({ length: total }, (_, i) => ({ id: `m${i}`, tags: ["meeting"], metadata: {}, links: i < linked ? [link(`m${i}`, "p1", "attended-by")] : [] }));
  let linked = 16;
  const deps = {
    getCursor: (v: string, n: string) => store.get(`${v}:${n}`) ?? null,
    setCursor: (v: string, n: string, val: string) => void store.set(`${v}:${n}`, val),
    sample: 20,
    minSample: 10,
    maxDrop: 0.2,
    targetCap: 5000,
    floors: {},
    list: async (tag: string, keys: readonly string[], limit: number, withLinks: boolean) => {
      calls.push({ tag, keys, limit, withLinks });
      if (tag === "person") return withLinks ? [] : PEOPLE;
      if (tag === "project") return PROJECTS;
      if (tag === "organization") return ORGS;
      return tag === "meeting" ? meetings(linked, 20) : [];
    },
  };
  const first = await runLinkHealthOnce("primary", deps);
  assert.equal(first.status, "ok");
  assert.deepEqual(first.measures["meeting.person"], { n: 20, hit: 16, share: 0.8, level: 0.8 });
  assert.equal(first.measures["email.person"]!.level, null, "no sample, no level");
  // Bounded, lean: three capped target listings without links, then one sample listing per tag with links.
  assert.deepEqual(calls.slice(0, 3).map((c) => [c.tag, c.limit, c.withLinks]), [["person", 5000, false], ["project", 5000, false], ["organization", 5000, false]]);
  assert.ok(calls.slice(3).every((c) => c.limit === (c.tag === "task" ? 5000 : c.tag === "email" ? 200 : 20) && c.withLinks));
  assert.ok(calls.every((c) => c.keys.length > 0), "never the whole metadata blob");

  linked = 15; // a small dip: not low, the level follows slowly
  const second = await runLinkHealthOnce("primary", deps);
  assert.equal(second.status, "ok");
  assert.equal(second.measures["meeting.person"]!.level, 0.79);

  linked = 4; // the linker stopped
  const third = await runLinkHealthOnce("primary", deps);
  assert.equal(third.status, "failing");
  assert.deepEqual(third.low, ["meeting.person"]);
  assert.equal(third.measures["meeting.person"]!.level, 0.79, "the level is frozen while the measure is low");
  const fourth = await runLinkHealthOnce("primary", deps);
  assert.equal(fourth.status, "failing", "still failing the next day: it is compared with how things were");
  assert.equal(lastLinkHealthOutcome("primary", deps.getCursor)!.status, "failing");

  linked = 15;
  assert.equal((await runLinkHealthOnce("primary", deps)).status, "ok", "recovers when linking does");

  // An explicit floor fails a measure that never dropped.
  const floored = await runLinkHealthOnce("primary", { ...deps, floors: { "meeting.person": 0.9 } });
  assert.deepEqual(floored.low, ["meeting.person"]);

  // A vault that cannot be listed: an error, never a throw; the levels survive it.
  const broken = await runLinkHealthOnce("primary", { ...deps, list: async () => { throw new Error("GET /notes: 503"); } });
  assert.equal(broken.status, "error");
  assert.match(broken.error!, /503/);
  assert.equal(broken.measures["meeting.person"]!.level, 0.782, "0.79 moved a fifth of the way to 0.75 on the recovered run");
  // Nothing but numbers and measure names is persisted.
  assert.ok(!JSON.stringify(broken).includes("vault/people"));
  assert.ok(!JSON.stringify(first).includes("vault/people"));
});

test('link-health: archived updates do not crowd out active tasks or inherit their old baseline', async () => {
  let stored = JSON.stringify({ at: '2026-10-01T00:00:00Z', status: 'failing', measures: { 'task.project': { n: 150, hit: 83, share: .553, level: .966 } } });
  const archived = Array.from({ length: 150 }, (_, i) => ({ id: `old-${i}`, metadata: { status: 'archived' } }));
  const active = Array.from({ length: 30 }, (_, i) => ({ id: `active-${i}`, metadata: { status: 'pending', projects: i < 20 ? ['openworks'] : [] } }));
  let fail = false;
  const deps = {
    sample: 150, minSample: 20, targetCap: 5000, floors: {},
    getCursor: () => stored, setCursor: (_v: string, _n: string, raw: string) => { stored = raw; },
    list: async (tag: string) => {
      if (fail) throw Error('offline');
      return tag === 'project' ? PROJECTS : tag === 'task' ? [...archived, ...active] : [];
    },
  };
  const first = await runLinkHealthOnce('primary', deps);
  assert.equal(first.status, 'ok');
  assert.equal(first.measures['task.project']!.n, 30);
  assert.equal(first.measures['task.project']!.hit, 20);
  assert.equal(first.measures['task.project']!.level, .667, 'fresh baseline for the active cohort only');
  assert.equal(first.measures['task.history.project']!.n, 150);
  assert.equal(first.measures['task.history.project']!.hit, 0);
  assert.equal(first.failureStreak, 0);
  const healthyAt = first.lastSuccessAt;
  fail = true;
  assert.equal((await runLinkHealthOnce('primary', deps)).failureStreak, 1);
  const secondFailure = await runLinkHealthOnce('primary', deps);
  assert.equal(secondFailure.failureStreak, 2, 'count persists across scan calls');
  assert.equal(secondFailure.lastSuccessAt, healthyAt);
  fail = false;
  const recovered = await runLinkHealthOnce('primary', deps);
  assert.equal(recovered.failureStreak, 0);
  const low = await runLinkHealthOnce('primary', { ...deps, floors: { 'task.project': .9, 'task.history.project': .9 } });
  assert.deepEqual(low.low, ['task.project'], 'archive coverage is report-only');
  assert.equal(low.failureStreak, 1);
  const capped = await runLinkHealthOnce('primary', { ...deps, targetCap: 180 });
  assert.equal(capped.status, 'error');
  assert.ok(capped.truncated.includes('task'));
  assert.equal(capped.failureStreak, 2);
  assert.match(capped.error!, /coverage is incomplete/);
  assert.equal(capped.measures['task.project']!.level, .667, 'incomplete scans cannot reset or train baselines');
});

test("link-health: only mail written by a person counts, whichever way its source marks it", () => {
  const mail = (id: string, source: string, labels: string[]): LinkRow => ({ id, tags: ["email"], metadata: { source, labels } });
  const kept = personMail([
    mail("a", "proton", ["DIRECT"]), mail("b", "proton", ["BULK"]), mail("c", "proton", []), mail("d", "proton", ["DIRECT", "TRANSACTIONAL"]),
    mail("e", "gmail", ["INBOX"]), mail("f", "gmail", ["CATEGORY_PROMOTIONS"]), { id: "g", tags: ["email"], metadata: {} },
  ]);
  assert.deepEqual(kept.map((r) => r.id), ["a", "d", "e", "g"]);
});

test("link-health: a wave of newsletters is no alarm, a linker that stops is, and the old mixed level is dropped once", async () => {
  let stored = JSON.stringify({ at: "2026-12-26T06:00:00Z", status: "failing", taskCohortVersion: 2, measures: { "email.person": { n: 150, hit: 9, share: 0.06, level: 0.27 } } });
  let newsletters = 100;
  let linkedOf = 40;
  const orders = new Map<string, string>();
  const deps = {
    sample: 150, minSample: 20, maxDrop: 0.2, targetCap: 5000, floors: {},
    getCursor: () => stored, setCursor: (_v: string, _n: string, raw: string) => void (stored = raw),
    list: async (tag: string, _keys: readonly string[], limit: number, withLinks: boolean, orderBy: string): Promise<LinkRow[]> => {
      orders.set(tag, orderBy);
      if (tag === "person") return withLinks ? [] : PEOPLE;
      if (tag !== "email") return [];
      return [
        ...Array.from({ length: newsletters }, (_, i): LinkRow => ({ id: `n${i}`, tags: ["email"], metadata: { source: "proton", labels: ["BULK"] }, links: [] })),
        ...Array.from({ length: 60 }, (_, i): LinkRow => ({ id: `d${i}`, tags: ["email"], metadata: { source: "proton", labels: ["DIRECT"] }, links: i < linkedOf ? [link(`d${i}`, "p1", "email-from")] : [] })),
      ].slice(0, limit);
    },
  };
  assert.equal(linkHealthDue("primary", Date.parse("2026-12-26T06:01:00Z"), deps.getCursor), config.linkHealthEnabled, "measured again at once, not a day later");
  const first = await runLinkHealthOnce("primary", deps);
  assert.deepEqual([first.status, first.measures["email.person"]], ["ok", { n: 50, hit: 40, share: 0.8, level: 0.8 }]);
  assert.equal(orders.get("email"), "created_at");
  newsletters = 900;
  assert.equal((await runLinkHealthOnce("primary", deps)).status, "ok");
  linkedOf = 20;
  assert.deepEqual((await runLinkHealthOnce("primary", deps)).low, ["email.person"]);
});
