/**
 * lib/connections.ts: which outside services this installation is actually connected to, read
 * from real state, and the short prompt block that tells the chief of staff so.
 *
 * WHY. The persona lists every capability the definition declares. On a fresh install with only
 * web chat and Telegram, "what can you do" then listed a CRM, Notion, Atlas and outreach that
 * nothing was connected to, and a missing Google connection was called "a setup fault on my
 * side". The model has no way to tell declared from connected, so it is told, per session.
 *
 * Each probe is cheap and answers "is it connected", never "is it healthy". A probe that cannot
 * decide (database down, timeout) is UNKNOWN, a third answer: the prompt says the check did not
 * settle it and the agent verifies with a real tool call. It never says "not connected" for a
 * service it could not check, because the connection may well be there.
 */
import { existsSync } from "node:fs";

import { storeRoot } from "@lares/agent-kit/notes-store";

import { googleConnectionStatus } from "./google.js";
import { allowedPrincipalIds, allowedSlackUserIds } from "@lares/agent-kit/principals";
import { withTimeout } from "./timeout.js";
import { connectedCrmId, NO_CRM_CONNECTED } from "@lares/crm";

export type ConnectionKey = "google" | "crm" | "notion" | "vault" | "atlas" | "slack";

/** "unknown" means the check could not settle it (slow, refused, errored). It is never shown as "not connected". */
export type ConnectionState = Record<ConnectionKey, boolean | "unknown">;

/** What each connection unlocks, in the owner's words. Order is the order they are listed in. */
const LABELS: Record<ConnectionKey, string> = {
  google: "Google (mail and calendar)",
  crm: "the CRM, including outreach follow-up",
  notion: "Notion",
  vault: "the personal vault of notes",
  atlas: "the shared business vault (Atlas)",
  slack: "Slack",
};

const KEYS = Object.keys(LABELS) as ConnectionKey[];

const PROBE_TIMEOUT_MS = 4_000;

export interface ConnectionProbes {
  google(): Promise<boolean | "unknown">;
  env: NodeJS.ProcessEnv;
  fileExists(path: string): boolean;
  slackUsers(): readonly string[];
}

const liveProbes: ConnectionProbes = {
  google: async () => {
    const status = await withTimeout(googleConnectionStatus(), PROBE_TIMEOUT_MS, "connections: google").catch(() => "unknown" as const);
    return status === "unknown" ? "unknown" : status === "connected";
  },
  env: process.env,
  fileExists: existsSync,
  slackUsers: allowedSlackUserIds,
};

function storeConfigured(store: "brain" | "atlas", env: NodeJS.ProcessEnv): boolean {
  try {
    storeRoot(store, env);
    return true;
  } catch {
    return false;
  }
}

/** Whether a CRM is connected, asked of the one function that knows which. No network call and
 *  no key is read. Used by the full list and by the shared-room line. */
function crmConnected(env: NodeJS.ProcessEnv, fileExists: (path: string) => boolean): boolean {
  return connectedCrmId(env, fileExists) !== null;
}

export async function readConnections(probes: ConnectionProbes = liveProbes): Promise<ConnectionState> {
  const { env } = probes;
  const google = await probes.google().catch(() => "unknown" as const);
  return {
    google,
    crm: crmConnected(env, probes.fileExists),
    notion: Boolean(env["NOTION_TOKEN"]?.trim()) || Boolean(env["NOTION_TOKEN_FILE"]?.trim()),
    vault: storeConfigured("brain", env),
    atlas: storeConfigured("atlas", env),
    slack: probes.slackUsers().length > 0,
  };
}

/** The only connection text a conversation started in a shared room gets: whether contacts are
 *  connected, and nothing about any other service. Everyone in the channel reads the answers, and
 *  the full list names the owner's services. Without this line the contact lookups would answer a
 *  missing connection with their own error text, and the persona describes the CRM without saying whether it is connected. */
export function sharedRoomContactsLine(probes: Pick<ConnectionProbes, "env" | "fileExists"> = liveProbes): string {
  return crmConnected(probes.env, probes.fileExists)
    ? "Your contacts service (the CRM) is connected; you can use the contact lookups you have here. If a lookup fails, say that the contact lookup did not work, and do not repeat a tool's error text."
    : "Your contacts service (the CRM) is not connected. If you are asked to look someone up, say that contacts are not connected. Nothing is broken, and do not repeat a tool's error text.";
}

/** The chat doors this installation talks through, worked out from its own state: web chat is always
 *  there, Slack when people are allowed on it, Telegram when the channel's own allow-list parser finds an id (so ",," counts as none). */
export function connectedDoors(state: Pick<ConnectionState, "slack">, env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    ...(state.slack === true ? ["Slack"] : []),
    ...(allowedPrincipalIds("telegram", env).length > 0 ? ["Telegram"] : []),
    "web chat",
  ];
}

/** "Slack, Telegram and web chat": a plain list for the sentence the model reads. */
function joinDoors(doors: string[]): string {
  const text = doors.length < 2 ? (doors[0] ?? "web chat") : `${doors.slice(0, -1).join(", ")} and ${doors[doors.length - 1]}`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The block the model reads. Names both lists so "not listed" is never ambiguous. */
export function connectionsMarkdown(state: ConnectionState, doors: string[] = connectedDoors(state)): string {
  const on = KEYS.filter((k) => state[k] === true).map((k) => LABELS[k]);
  const off = KEYS.filter((k) => state[k] === false).map((k) => LABELS[k]);
  const unknown = KEYS.filter((k) => state[k] === "unknown").map((k) => LABELS[k]);
  const lines = [
    "## What is connected right now",
    `${joinDoors(doors)} ${doors.length === 1 ? "is" : "are"} how I talk; the services below are separate connections the owner makes.`,
    `Connected: ${on.length ? on.join("; ") : "none of them yet"}.`,
    `Not connected: ${off.length ? off.join("; ") : unknown.length ? "nothing I know of" : "nothing, all are connected"}.`,
    ...(unknown.length
      ? [`Not checked yet: ${unknown.join("; ")}. I could not confirm ${unknown.length === 1 ? "this one" : "these"} at the start of the conversation. I never say ${unknown.length === 1 ? "it is" : "they are"} not connected. When asked about ${unknown.length === 1 ? "it" : "them"}, I say I will check, and I use the matching tool to find out.`]
      : []),
    ...(state.crm === false
      ? [`CRM: ${NO_CRM_CONNECTED}. I do not have the contact tools, and I say plainly that ${NO_CRM_CONNECTED} if asked about contacts or deals. I never say a key is unreadable.`]
      : []),
    "Only what is connected is something I can do today. When asked what I can do, I describe that, and I offer to help connect the rest (the owner does it in the console). A tool I carry for something that is not connected cannot work yet. I never call a missing connection a setup fault or an error on my side: it simply is not connected, and I say so plainly and offer to connect it.",
  ];
  return lines.join("\n");
}
