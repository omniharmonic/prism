/**
 * Live check of the Auto model router against the REAL decision model (read-only: it only asks
 * questions). Two halves, so the request is built by the same code the server runs:
 *
 *   node --import tsx scripts/auto-model-live.ts build > /tmp/auto-requests.json   # anywhere
 *   node --import tsx scripts/auto-model-live.ts run /tmp/auto-requests.json       # on the machine with LM Studio
 *
 * `run` posts each request to OMNI_AUTO_ROUTER_URL (default http://127.0.0.1:1234/v1/systemone) and
 * prints agreement per class (route and personal) and latency. Prompts: test/fixtures/auto-model-prompts.json.
 */
import { readFileSync } from "node:fs";
import { AUTO_OPTIONS, routerRequest, routerState, type AutoOption } from "../src/omni/auto-model";

type Prompt = { class: string; expect: AutoOption; personal: boolean; text: string };
const fixture = JSON.parse(readFileSync(new URL("../test/fixtures/auto-model-prompts.json", import.meta.url), "utf8")) as { prompts: Prompt[] };
const [mode, file] = process.argv.slice(2);

if (mode === "build") {
  const model = process.env.OMNI_AUTO_ROUTER_MODEL ?? "local/nemotron-decision-8b";
  const out = fixture.prompts.map((p) => ({ ...p, body: routerRequest(model, routerState(p.text, [], 0), [...AUTO_OPTIONS]) }));
  process.stdout.write(JSON.stringify(out));
} else if (mode === "run" && file) {
  const url = process.env.OMNI_AUTO_ROUTER_URL ?? "http://127.0.0.1:1234/v1/systemone";
  const reqs = JSON.parse(readFileSync(file, "utf8")) as Array<Prompt & { body: unknown }>;
  const by = new Map<string, { n: number; route: number; personal: number; ms: number[] }>();
  for (const r of reqs) {
    const t0 = performance.now();
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(r.body) });
    const a = ((await res.json()) as { answers: { route: { probabilities: Record<string, number> }; personal: { noul: number } } }).answers;
    const ms = performance.now() - t0;
    const pick = Object.entries(a.route.probabilities).sort((x, y) => y[1] - x[1])[0]![0];
    const personal = a.personal.noul >= 0.5;
    const effective = personal ? "local" : pick;
    const s = by.get(r.class) ?? { n: 0, route: 0, personal: 0, ms: [] };
    s.n++;
    if (effective === r.expect) s.route++;
    if (personal === r.personal) s.personal++;
    s.ms.push(ms);
    by.set(r.class, s);
    console.log(`${r.class.padEnd(9)} expect=${r.expect.padEnd(13)} got=${effective.padEnd(13)} choice=${pick.padEnd(13)} personal=${a.personal.noul.toFixed(2)} ${Math.round(ms)}ms`);
  }
  const all = [...by.values()].flatMap((s) => s.ms).sort((x, y) => x - y);
  for (const [k, s] of by) console.log(`${k}: route ${s.route}/${s.n}, personal ${s.personal}/${s.n}`);
  console.log(`latency ms: median ${Math.round(all[Math.floor(all.length / 2)]!)}, max ${Math.round(all.at(-1)!)}`);
} else {
  console.error("usage: auto-model-live.ts build | run <requests.json>");
  process.exit(2);
}
