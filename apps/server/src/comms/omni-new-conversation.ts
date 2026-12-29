/**
 * A NEW iMessage/SMS conversation drafted by Omni (owner request 2026-12-08).
 *
 * The draft is an Omni `message` approval whose payload names a person's address instead of an
 * existing conversation: `{newConversation: {handle, network, name?}, body}`. Nothing here sends.
 *
 *  - `bindNewConversation` (wherever a draft becomes an approval: the propose hook, the owner's
 *    edit, a card option) normalises the address exactly as the Comms "New message" route does
 *    (comms/conversations.ts parseHandle: a phone WITH its country code → E.164, or an email),
 *    fixes the service, and looks the name up itself (a person note's strong key, else the Mac's
 *    Contacts). The proposer's own idea of the name is never stored: the card shows the address
 *    in full and the name Prism knows for it, or says that it knows none. All of it is digested.
 *  - A one-to-one conversation with that address that ALREADY exists refuses the proposal: the
 *    draft belongs in that conversation (kind `message`, roomId = its chat GUID), so Omni cannot
 *    open a second chat with the same person. Checked again at approve time and by the send
 *    route itself (which answers `existing` and sends nothing).
 *  - The executor (routes/omni.ts `newConversationExecutor`) runs only after the digest-bound
 *    device claim and posts through the SAME route an owner-typed first message takes
 *    (POST /api/comms/conversations): its gates, ledger, rate limit and audit apply unchanged.
 *
 * Which service: the first message is addressed to `iMessage;-;<handle>` or `SMS;-;<handle>` as the
 * draft says; BlueBubbles sends it with AppleScript to that participant OF THAT SERVICE. There is
 * no fallback from one to the other, and whether an address uses iMessage cannot be asked
 * beforehand (that needs BlueBubbles' Private API, which this install does not use, D6).
 * `serviceNote` says exactly that, for the card and for the proposer.
 */
import { config } from "../config";
import { ApprovalInputError, setNewConversationNote, setNewConversationSwitch } from "../omni/approvals";
import { omniConfig } from "../omni/config";
import { bbThreadSource } from "../bluebubbles/project";
import { blueBubblesActive, blueBubblesCreds } from "../bluebubbles/config";
import { blueBubblesBook } from "../bluebubbles/service";
import type { ContactBook } from "../bluebubbles/contacts";
import { existingThreadFor, parseHandle, type Handle, type StartNetwork } from "./conversations";
import { draftTextProblem, normalizeDraft } from "./draft-text";
import { TEXT_MAX_BYTES } from "./send";
import { imessageSendEnabled } from "./send-policy";

export interface NewConversation { handle: string; network: StartNetwork; name?: string }

/** The draft's target, or null when the payload is not a new-conversation draft. */
export function newConversationOf(payload: Record<string, unknown> | undefined): NewConversation | null {
  const n = payload?.newConversation;
  if (!n || typeof n !== "object" || Array.isArray(n)) return null;
  const o = n as Record<string, unknown>;
  if (typeof o.handle !== "string" || (o.network !== "imessage" && o.network !== "sms")) return null;
  return { handle: o.handle, network: o.network, ...(typeof o.name === "string" && o.name ? { name: o.name } : {}) };
}
export const isNewConversationDraft = (a: { kind: string; payload: Record<string, unknown> }): boolean =>
  a.kind === "message" && a.payload.newConversation !== undefined && a.payload.newConversation !== null;

/** Omni may start conversations: Omni in Comms is on and the iMessage connector is configured. */
export const newConversationAvailable = (): boolean =>
  config.commsEnabled && config.commsOmniEnabled && omniConfig.enabled() && blueBubblesActive() && !!blueBubblesCreds();

/** What will actually happen, in words (see the header). */
export function serviceNote(network: StartNetwork): string {
  return network === "sms"
    ? "Sent as an SMS text message from your number. It is not sent as an iMessage."
    : "Sent as an iMessage. It cannot be checked beforehand whether this address uses iMessage; if it does not, Messages reports it as not delivered. It is not re-sent as SMS.";
}

let bookOverride: ContactBook | null = null;
/** Tests: the contact book names are read from (null restores the live one). */
export function setNewConversationBookForTests(b: ContactBook | null): void {
  bookOverride = b;
}

/** The chat GUID of the existing one-to-one conversation with `h`, or null. */
export function existingChatFor(h: Handle, network: StartNetwork): string | null {
  const thread = existingThreadFor(h, network);
  return thread ? bbThreadSource(thread)?.chatGuid ?? null : null;
}

const NAME_MAX = 120;

/** Bind a new-conversation draft (see the header). Throws ApprovalInputError; returns other payloads untouched. */
export async function bindNewConversation(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const raw = payload.newConversation;
  if (raw === undefined || raw === null) return payload;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ApprovalInputError("newConversation: an object {handle, network}");
  for (const k of ["roomId", "commsThreadId", "commsTopicId", "media"]) {
    if (payload[k] !== undefined) throw new ApprovalInputError(`newConversation: cannot be combined with ${k} (a new conversation has no existing conversation, and carries text only)`);
  }
  if (!newConversationAvailable()) throw new ApprovalInputError("newConversation: starting an iMessage/SMS conversation is not available on this server (Omni in Comms or the iMessage connector is off)");
  const o = raw as Record<string, unknown>;
  const h = parseHandle(o.handle);
  if (!h) throw new ApprovalInputError("newConversation.handle: a phone number WITH its country code (+1 …) or an email address, exactly as it is in the person's note or as the owner gave it");
  if (o.network !== undefined && o.network !== null && o.network !== "imessage" && o.network !== "sms") throw new ApprovalInputError("newConversation.network: imessage or sms");
  const network: StartNetwork = o.network === "sms" ? "sms" : "imessage";
  if (network === "sms" && h.kind !== "phone") throw new ApprovalInputError("newConversation: an SMS needs a phone number");
  const existing = existingChatFor(h, network);
  if (existing) {
    throw new ApprovalInputError(`newConversation: a conversation with this address already exists. Propose the message INTO it instead: kind message with roomId ${JSON.stringify(existing)} (the blueBubblesChatGuid of its message-thread note). Nothing was proposed`);
  }
  if (typeof payload.body !== "string") throw new ApprovalInputError("body: required");
  const body = normalizeDraft(payload.body);
  const problem = draftTextProblem(body, TEXT_MAX_BYTES);
  if (problem) throw new ApprovalInputError(`body: ${problem}`);
  let name: string | null = null;
  try {
    name = (bookOverride ?? (await blueBubblesBook())).nameOf(h.value);
  } catch {
    name = null; // a name is a nicety; the address is what is approved
  }
  const clean = name ? name.replace(/[\u0000-\u001f\u007f]|\p{Cf}/gu, " ").replace(/\s+/g, " ").trim().slice(0, NAME_MAX) : "";
  return { newConversation: { handle: h.value, network, ...(clean ? { name: clean } : {}) }, body };
}

/** For the proposer's answer and the approval's view (display only; the payload holds the facts). */
export function newConversationChannel(payload: Record<string, unknown>): { approveIn: "omni"; newConversation: true; network: string; handle: string; name: string | null; serviceNote: string } | null {
  const n = newConversationOf(payload);
  return n ? { approveIn: "omni", newConversation: true, network: n.network, handle: n.handle, name: n.name ?? null, serviceNote: serviceNote(n.network) } : null;
}

// The approval store asks this module (it cannot import it: this module imports the store).
// Sending also needs the iMessage leg switched on and BlueBubbles answering (send-policy.ts).
setNewConversationSwitch(() => newConversationAvailable() && imessageSendEnabled());
setNewConversationNote((payload) => {
  const n = newConversationOf(payload);
  return n ? serviceNote(n.network) : null;
});
