// The sentences the console uses for an outside tool server's key. Shared by the agent's page and the
// Integrations page so both say the same thing. No server code here: client components import it.
import type { AgentUse } from "./outside-connector-view";
import type { OutsideToolEvidence } from "./outside-tools";

export function keyLine(needsKey: boolean, keys: OutsideToolEvidence["keys"] | undefined, tool: string): string {
  if (!needsKey) return "Needs a key: no";
  if (!keys) return "Needs a key: yes";
  if (!keys.available) return "Needs a key: yes. Key status unavailable: the keeper could not be asked.";
  const present = keys.value[tool];
  if (present === "custody") return "Needs a key: yes. Key kept in Lares.";
  if (present === "file") return "Needs a key: yes. Key file in place.";
  if (present === "missing") return "Needs a key: yes. Key file missing: the agent cannot use this tool until the key is placed on the server.";
  return "Needs a key: yes. Key status unavailable: the keeper could not check the key.";
}

/** Where a connection's tools work, in plain words. `all`: tools the agent may use; `danger`: of those, the ones that change something and run without asking. */
export function whereToolsWork(all: number, danger = 0): string {
  const changing = danger > 0 ? ` ${danger} of them change${danger === 1 ? "s" : ""} something and ${danger === 1 ? "runs" : "run"} without asking, also in private Slack and Telegram chats, never in a channel. After reading text from outside, ${danger === 1 ? "it asks" : "they ask"} first in web chat and ${danger === 1 ? "is" : "are"} refused in Slack and Telegram.` : "";
  return `Where these tools work: web chat, all ${all}. A tool that changes something and needs your approval is approved in web chat and is not offered in Slack or Telegram chats. Private lookups run without asking in private chats and web chat, never in a channel. Public lookups may also run in channels.${changing}`;
}

/** The choice put to the owner when a tool changes something and the agent's outside access is read-only. */
export function readOnlyChoiceWords(agent: string, tools: string[]): string {
  return `${agent}'s outside access is read-only, and ${tools.join(", ")} changes something. Everything else is saved. Leave ${tools.length === 1 ? "it" : "them"} out, or let ${agent} use ${tools.length === 1 ? "it" : "them"} only after asking you first?`;
}

/** The red badge on a tool that changes something and runs without asking. The same words on the connector, agent and directory pages. */
export const DANGER_BADGE = "Runs without asking: changes something";

/** Said when the tool's description changed: the same sentence in the danger zone as for a lookup that lost its confirmation. */
export const DANGER_CHANGED_WORDS = "Run without asking was switched off for this tool because the tool changed. It asks you first again. Switch it on again here if you still want that.";

/** The tools the owner let run without asking although they change something, as `{ on }` for a live permission. Shown red everywhere a tool is listed. */
export function dangerCount(uses: readonly AgentUse[]): number {
  return uses.reduce((n, u) => n + u.tools.filter(t => t.danger === "on").length, 0);
}

/** The three levels, in the order the menu shows them, each with the one line the owner reads. */
/** Text of a JSON value with object keys sorted, so two descriptions that differ only in key order compare equal (as the fingerprint does). */
export function canonicalText(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalText).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec).sort().filter((k) => rec[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalText(rec[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export const LEVELS = [
  { level: "public-lookup", label: "Public lookup", line: "Anyone who can talk to the agent may see what this finds, in channels too." },
  { level: "private-lookup", label: "Private lookup", line: "Only you, in private chats and web chat. Never in a channel." },
  { level: "changes-something", label: "Changes something", line: "Asks you with a card first, in web chat. Not offered in Slack or Telegram chats." },
] as const;

export function levelLabel(level: string | undefined | null): string {
  return LEVELS.find(l => l.level === level)?.label ?? "Changes something";
}

/** "Changed 5 Dec 2026 by <person>" under a tool's level menu. Nothing when no level was ever confirmed. */
export function levelChangedLine(level: { by: string; at: string } | null | undefined): string | null {
  if (!level) return null;
  const when = new Date(level.at);
  const date = Number.isNaN(when.getTime()) ? level.at : when.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  return `Changed ${date} by ${level.by}`;
}

/** Shown before an owner makes a tool a lookup when its server did not say the tool is read-only. */
export const UNMARKED_TOOL_WARNING = "The server did not say whether this tool changes anything. Check before you accept.";
export const NO_TOKEN_LEVEL_LINE = "This server needs no login, so Lares cannot read its tools yet. Every tool starts as Changes something and asks you first. After the agent has talked to the server once, set lookups on this connector's page.";

/** Said before Save: these tools stop being lookups, and the agent's outside access is read-only, so the save takes them off it. */
export function losesToolsLine(agent: string, tools: readonly string[]): string {
  return `Saving takes ${tools.join(", ")} off ${agent}: ${tools.length === 1 ? "it" : "they"} will change something, and ${agent}'s outside access is read-only. You can put ${tools.length === 1 ? "it" : "them"} back after saving.`;
}

/** Folded line for the tools a replaced token leaves exactly as they were. */
export const unchangedLine = (n: number): string => `${n} unchanged`;

/** The words on an outside server's card, from what the keeper says about its saved token. Never "Connected" from the agent list alone. */
export const SERVER_STATUS = {
  works: { label: "Works", tone: "success" },
  "needs-attention": { label: "Needs attention", tone: "warning" },
  "not-set-up": { label: "Allowed, not set up", tone: "neutral" },
} as const;

/** Under a tool whose level an admin who is not the owner cannot save: it asks for approval until the owner confirms its level. */
export const ASKS_UNTIL_OWNER_LINE = "Asks for approval until the owner confirms.";
/** The intro on the connect review for an admin who is not the owner. */
export const NON_OWNER_CONNECT_INTRO = "Each tool shows what it does. Only the owner can confirm what a tool does, so every tool here asks for approval each time until the owner confirms it. If the server later changes a tool's description, that tool stops until it is reviewed again.";
/** The line before Accept on the Replace token review for an admin who is not the owner. */
export const NON_OWNER_ACCEPT_LINE = "Accepting does not confirm any level. New or changed tools ask for approval until the owner confirms them; unchanged tools keep their saved level.";
