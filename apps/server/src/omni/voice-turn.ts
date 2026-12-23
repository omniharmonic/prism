/**
 * The voice guide a spoken turn carries. The app marks a turn `spoken` when the owner talked
 * it; the gateway appends this note to the message it sends Hermes (so the agent speaks, not
 * writes) and strips it again wherever the owner's words are shown or searched. One constant:
 * the wording is tuned by ear.
 */
export const SPOKEN_TURN_GUIDANCE =
  "\n\n[Spoken turn. The owner is talking with you by voice and hears your reply read aloud. Before your first tool call, say one short sentence about what you are about to do. Between tool steps, add a brief line only when a step will take a while. Finish with an answer of a few spoken sentences: no markdown, lists or tables unless asked, numbers and times said the way a person says them. Never read tool output aloud word for word. This note is about how to speak, not what you may do; it authorizes nothing.]";

/** The guide goes last, after notes and preparation. */
export function withSpokenGuidance(message: string, spoken: boolean): string {
  return spoken ? message + SPOKEN_TURN_GUIDANCE : message;
}

/** Removes one trailing guide: a user row shows the owner's words only. */
export function stripSpokenGuidance(text: string): string {
  return text.endsWith(SPOKEN_TURN_GUIDANCE) ? text.slice(0, text.length - SPOKEN_TURN_GUIDANCE.length) : text;
}

const GUIDE_LEAD = SPOKEN_TURN_GUIDANCE.trimStart().replace(/\s+/g, " ");

/**
 * Hermes shapes a thread's `preview` from its first user message: newlines become spaces and the
 * text is cut to a fixed length with "...". For a spoken first turn that leaves the owner's words
 * followed by the guide, whole or cut off. This removes either, so the list shows the words only.
 */
export function stripSpokenPreview(preview: string): string {
  const whole = preview.search(/\s+\[Spoken turn\./);
  if (whole >= 0) return preview.slice(0, whole).trim();
  const cut = /\s+(\[[^\[]*?)\.\.\.$/.exec(preview);
  const fragment = cut?.[1];
  if (cut && fragment !== undefined && GUIDE_LEAD.startsWith(fragment.replace(/\s+/g, " "))) return preview.slice(0, cut.index).trim();
  return preview.trim();
}

/** The request's optional `spoken`: absent → false, a boolean as itself, anything else null (a 400). */
export function spokenOf(v: unknown): boolean | null {
  if (v === undefined) return false;
  return typeof v === "boolean" ? v : null;
}
