/**
 * THE ONE REFUSAL LIST (ADR-0041).
 *
 * Every time Lares refuses to do something with an outside tool, the same four things are written down once, here:
 * the code, the line the keeper log carries, the sentence the person is told, and what the owner does about it.
 * The runtime, Keeper and every door (web chat, Slack, Telegram, ...) read this file. A door adds no wording of its own.
 *
 * A code is either exact (`exchange.12`) or a family (`exchange.*`, matching every `exchange.<anything>`). An exact entry wins.
 * A code with no entry here is not logged by name (the log prints the fixed word `error`) and a test fails for it.
 * Nothing here ever carries request content: the log line and both sentences are fixed text.
 */

export interface RefusalEntry {
  /** An exact code, or `family.*`. */
  readonly code: string;
  /** What the keeper log says besides the operation, the code and the time. Fixed text, never request content. */
  readonly log: string;
  /** What the person is told, in plain words. */
  readonly person: string;
  /** What the owner does about it; empty when there is nothing to do. */
  readonly owner: string;
}

/** The sentences a room gets (ADR-0037 section 4.4). */
export const OUTSIDE_NOT_AVAILABLE_HERE = "That is not available here.";
export const OUTSIDE_PRIVATE_IN_ROOM =
  "That answer is private, so I will not give it in a shared room. I can answer in a direct message if you ask me there.";
export const OUTSIDE_CHANGES_IN_ROOM = "That changes something, so I will not do it in a shared room. Ask me in a direct message.";
/** What the model is told when a whole connection could not be read. */
export const OUTSIDE_CONNECTION_UNAVAILABLE =
  "This outside connection could not be reached just now, so none of its tools are available in this conversation. Tell the person that plainly and do not guess a reason. They can try again later; the owner can check the connection in the console.";
/** What the agent says when a lookup would have needed a card (the turn already read outside text). */
export const OUTSIDE_DOOR_NEEDS_CARD =
  "This lookup cannot run here after the conversation has read text from outside. Ask again in a new message, or ask in the console's web chat, where it can ask the owner first.";
/** Telegram has no approval card the owner has seen work. */
export const TELEGRAM_OUTSIDE_REFUSAL =
  "Approving a change to an outside tool is not available from Telegram yet. Ask for it again in Slack, where the approval card works, and nothing was done here.";

const STALE = "Another attempt changed this connection while the screen was open. Press Start over.";
const NOTHING_SENT = "That step was refused before anything was sent to the outside server.";
const family = (name: string, what: string, owner = "Read the keeper log for the check code, then try the step again from the console."): RefusalEntry =>
  ({ code: `${name}.*`, log: `${name}: ${what}`, person: NOTHING_SENT, owner });

export const REFUSALS: readonly RefusalEntry[] = [
  // Keeper's request reasons for an outside call (the broker's closed set).
  { code: "outside", log: "outside: the place or the call could not be confirmed", person: OUTSIDE_NOT_AVAILABLE_HERE, owner: "Check the room's switch and the connection in the console." },
  { code: "trust", log: "trust: the tool does not run in this place", person: OUTSIDE_NOT_AVAILABLE_HERE, owner: "Nothing to do; a Private lookup or a change does not run in a shared room." },
  { code: "grant", log: "grant: the agent's access does not allow this tool", person: OUTSIDE_NOT_AVAILABLE_HERE, owner: "Change the agent's outside access in the console if it should be allowed." },
  { code: "approval", log: "approval: no matching approval for this call", person: "That needs your approval first, and it was not given for this exact request.", owner: "Ask again and answer the card." },
  { code: "receipt", log: "receipt: the approval was already used or does not match", person: "That approval was already used. Ask again to get a new one.", owner: "" },
  // The custody checks (every code in outside-custody.ts belongs to one of these families).
  family("accept", "accepting a tool catalog"),
  family("activation", "activating a connection"),
  family("apply-preview", "previewing a change"),
  family("apply", "applying a change"),
  family("approve", "approving a step"),
  { code: "capacity.*", log: "capacity: a fixed limit on saved attempts or tokens is used up", person: NOTHING_SENT, owner: "Use a different connection name for now." },
  family("claim-mint", "starting a claim"),
  family("claim-spend", "finishing a claim"),
  { code: "claim.*", log: "claim: the connection changed under this screen", person: STALE, owner: "Press Start over." },
  family("device-issue", "issuing a device"),
  family("device-preview", "previewing a device"),
  family("device-revoke", "revoking a device"),
  family("device-status", "reading a device"),
  family("discover", "discovering the server"),
  family("dispatch", "sending a call"),
  family("evidence", "checking the evidence for a call"),
  family("exchange-ready", "checking the exchange is ready"),
  { code: "exchange.12", log: "exchange.12: the server's answer was larger than the limit", person: "The outside tool's answer was too large to use, so nothing came back.", owner: "Ask the tool for less at a time (a narrower search or a smaller range)." },
  family("exchange", "the exchange with the outside server"),
  family("main-namespace", "the namespace check"),
  family("namespace", "the namespace check"),
  { code: "phase2.*", log: "phase2: the connection changed under this screen", person: STALE, owner: "Press Start over." },
  family("publish", "publishing a catalog"),
  family("remove", "removing a connection"),
  family("replay", "a repeated request"),
  family("review-activation", "activating a reviewed change"),
  family("rollback", "rolling back"),
  family("runtime-tools", "listing the tools the agent may use"),
  { code: "status.1", log: "status.1: the agent or connection name is not valid, or names a retired connection", person: "That connection is not available, so its status could not be read.", owner: "Check the agent and connection names, and that the connection has not been removed." },
  { code: "status.2", log: "status.2: the agent belongs to another owner", person: "That connection is not available, so its status could not be read.", owner: "Ask the agent's own owner, or use an agent you own." },
  family("session", "the session check"),
  family("stage", "staging a change"),
  family("transition", "a state change"),
];

const EXACT = new Map<string, RefusalEntry>();
const FAMILIES = new Map<string, RefusalEntry>();
for (const entry of REFUSALS) {
  if (entry.code.endsWith(".*")) FAMILIES.set(entry.code.slice(0, -2), entry);
  else EXACT.set(entry.code, entry);
}

/** The entry for a code, or undefined when the list does not know it. */
export function refusalFor(code: unknown): RefusalEntry | undefined {
  if (typeof code !== "string" || code.length === 0 || code.length > 64) return undefined;
  const exact = EXACT.get(code);
  if (exact) return exact;
  const dot = code.indexOf(".");
  return dot > 0 && dot < code.length - 1 ? FAMILIES.get(code.slice(0, dot)) : undefined;
}

/** The sentence for the person for a code; the general one when the list does not know it. */
export function refusalSentence(code: unknown): string {
  return refusalFor(code)?.person ?? NOTHING_SENT;
}

/** The code to write to the keeper log for a refusal: the code itself when the list knows it, else undefined. */
export function loggableRefusalCode(code: unknown): string | undefined {
  return refusalFor(code) ? (code as string) : undefined;
}
