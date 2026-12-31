/**
 * Live check of the "left out" judge (src/omni/left-out.ts) against the REAL decision model. Read-only.
 *
 *   node --import tsx scripts/left-out-live.ts build > requests.json   # anywhere
 *   node --import tsx scripts/left-out-live.ts run requests.json       # on the machine with LM Studio
 *
 * Questions and titles are invented: test/fixtures/left-out-questions.json.
 */
import { readFileSync } from "node:fs";
import { ABOUT_THEM, judgeRequest } from "../src/omni/left-out";

type Case = { needed: boolean; question: string; leftOut: string[] };
const [mode, file] = process.argv.slice(2);
if (mode === "build") {
  const { cases } = JSON.parse(readFileSync(new URL("../test/fixtures/left-out-questions.json", import.meta.url), "utf8")) as { cases: Case[] };
  const model = process.env.OMNI_AUTO_ROUTER_MODEL ?? "local/nemotron-decision-8b";
  process.stdout.write(JSON.stringify(cases.map((c) => ({ ...c, body: judgeRequest(model, c.question, c.leftOut) }))));
} else if (mode === "run" && file) {
  const url = process.env.OMNI_AUTO_ROUTER_URL ?? "http://127.0.0.1:1234/v1/systemone";
  const cases = JSON.parse(readFileSync(file, "utf8")) as Array<Case & { body: unknown }>;
  let right = 0;
  for (const c of cases) {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(c.body) });
    const p = ((await res.json()) as { answers: { needed: { noul: number } } }).answers.needed.noul;
    const ok = p >= ABOUT_THEM === c.needed;
    right += ok ? 1 : 0;
    if (!ok) console.log(`wrong: needed=${c.needed} p=${p.toFixed(2)} ${c.question}`);
  }
  console.log(`${right}/${cases.length} right at ${ABOUT_THEM}`);
} else {
  console.error("usage: left-out-live.ts build | run <requests.json>");
  process.exit(2);
}
