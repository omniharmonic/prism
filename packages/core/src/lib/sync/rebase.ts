/**
 * H1 — a plain-editor save named its base revision and the server answered 409.
 * That is a real conflict only if the CONTENT changed underneath. A metadata, path
 * or tag write (an icon set from this tab, a property set on another device) also
 * moves the revision while the text stays exactly what this editor is built on.
 *
 * `sent` is what the refused request was built on: the revision it NAMED and the
 * stored content of that revision. Judge against those, not against the editor's
 * base as it is now — a re-read can rebase the editor while the save is in flight,
 * and comparing the server's revision with that moved base would mistake "only the
 * revision moved" for "nothing moved" and park a draft that conflicts with nothing.
 *
 * Returns the revision to rebase onto and send once more, or null: a genuine
 * conflict (or nothing to learn), and the draft goes to "Needs review". Never `force`.
 */
export function sameContentRebase(
  sent: { base: string | null; content: string | null },
  current: { updatedAt?: unknown; content?: unknown } | null,
): string | null {
  if (!sent.base || sent.content === null || !current) return null;
  if (typeof current.updatedAt !== "string" || !current.updatedAt) return null;
  // The server is still on the revision the save named: the 409 was not about the
  // revision moving, so a retry would only be refused again.
  if (current.updatedAt === sent.base) return null;
  // Someone changed the text: a real conflict, decided by a person in "Needs review".
  if (current.content !== sent.content) return null;
  return current.updatedAt;
}

const later = (a: string | null, b: string): boolean => {
  const x = a ? Date.parse(a) : NaN;
  const y = Date.parse(b);
  return Number.isFinite(x) && Number.isFinite(y) && x > y;
};

export interface EditorBase {
  /** The revision this editor's content is built on. */
  base: string | null;
  /** The stored content of that revision. */
  content: string | null;
}

/**
 * Send a plain-editor save under the H1 rule: name the editor's base; on a 409
 * whose re-read shows only the revision moved, rebase and send exactly ONCE more.
 * Any other failure — including a second 409 — is thrown for the caller to park
 * or report. `send` only ever receives a base to name: there is no way to force.
 */
export async function sendWithRebase<T>(io: {
  /** The editor's base as it is NOW (a re-read may move it while a save is in flight). */
  base: () => EditorBase;
  setBase: (base: string) => void;
  send: (base: string | null) => Promise<T>;
  /** The server's current note, bypassing caches; null when it cannot be read. */
  reread: () => Promise<{ updatedAt?: unknown; content?: unknown } | null>;
  isConflict: (error: unknown) => boolean;
}): Promise<T> {
  const sent = { ...io.base() };
  try {
    return await io.send(sent.base);
  } catch (error) {
    if (!io.isConflict(error) || !sent.base) throw error;
    const next = sameContentRebase(sent, await io.reread().catch(() => null));
    if (!next) throw error;
    // Never move the base backwards: a re-read that landed while ours was in flight
    // may already have moved it past `next` (and checked that content was the same).
    if (!later(io.base().base, next)) io.setBase(next);
    return await io.send(io.base().base);
  }
}
