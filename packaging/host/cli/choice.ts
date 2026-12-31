/**
 * Which apps the person wants (`prism setup --for comms,omni`, or the guided question). It decides
 * what the setup shows and in which order; the server is the same one for all of them. Kept in
 * `state.json` (`apps`), so that a later run remembers it. Choices only add up: choosing another
 * app later removes nothing.
 */
import { CliError, EXIT } from "./exit-codes";
import type { Layout } from "./paths";
import { readState, writeState } from "./state";

export const APP_IDS = ["prism", "comms", "omni", "minutes"] as const;
export type AppId = (typeof APP_IDS)[number];

const inOrder = (ids: Iterable<string>): AppId[] => {
  const s = new Set(ids);
  return APP_IDS.filter((a) => s.has(a));
};
const words = (text: string) => text.toLowerCase().split(/[\s,]+/).filter(Boolean);

/** `comms,omni` → the apps, in the order they are always listed. Anything else is a usage error. */
export function parseApps(text: string): AppId[] {
  const w = words(text);
  const unknown = w.filter((x) => !(APP_IDS as readonly string[]).includes(x));
  if (!w.length || unknown.length) throw new CliError(EXIT.USAGE, `--for takes one or more of ${APP_IDS.join(", ")}, with commas between them${unknown.length ? ` (not "${unknown.join(", ")}")` : ""}`);
  return inOrder(w);
}

/** An answer to the question: numbers (1 = the first app) or names; nothing typed = all. Null = not understood. */
export function parseAnswer(text: string): AppId[] | null {
  const w = words(text).map((x) => (/^[1-9]$/.test(x) ? APP_IDS[Number(x) - 1] ?? x : x));
  if (!w.length) return [...APP_IDS];
  return w.every((x) => (APP_IDS as readonly string[]).includes(x)) ? inOrder(w) : null;
}

/** What was chosen on this install so far; empty = never asked. */
export function readChoice(layout: Layout): AppId[] {
  return inOrder(readState(layout)?.apps ?? []);
}

export function addChoice(layout: Layout, apps: readonly AppId[], now: string): AppId[] {
  const s = readState(layout);
  const all = inOrder([...(s?.apps ?? []), ...apps]);
  if (s && all.length !== (s.apps ?? []).length) writeState(layout, { ...s, apps: all, updatedAt: now });
  return all;
}
