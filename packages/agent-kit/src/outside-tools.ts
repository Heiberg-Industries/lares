// Outside tools (MCP servers the owner connected;. Pure helpers shared by the
// definition check, the keeper (egress hosts, secret mounts) and the persona. No I/O, no
// credential reads, no module-scope work: eve evaluates modules during `eve build`.
//
// The capability is `outside`. A definition lists servers under `outsideTools`; the entries do
// nothing unless the agent also holds a grant of `outside` that is not `none` and its autonomy
// for `outside` is not `never` (see `outsideToolsInEffect`).
import { isIP } from "node:net";

import type { AgentDefinition, OutsideToolDeclaration } from "./definition.js";

export const OUTSIDE_CAPABILITY = "outside";
/** The placeholder tool a connection carries while the server is first asked what it offers. It never runs; the keeper counts it as a lookup. */
export const PENDING_OUTSIDE_TOOL = "connect-pending";

/** How the keeper names an outside tool's token file under the secrets directory. */
export function outsideSecretName(agentName: string, toolName: string): string {
  return `${agentName}-outside-${toolName}-token`;
}

/** Where the agent's container sees that file. The engine derives it from the entry's name and
 *  never reads a fixed list of files. */
export function outsideSecretTarget(toolName: string): string {
  return `outside-${toolName}`;
}

export type OutsideUrlCheck =
  | { ok: true; scheme: "https" | "http"; host: string }
  | { ok: false; reason: string };

const PRIVATE_TLDS = new Set(["local", "localhost", "internal", "lan", "home", "corp", "intranet", "arpa", "test", "invalid", "example"]);
const PUBLIC_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const SERVICE_NAME_RE = /^[a-z][a-z0-9-]{0,62}$/;

/** The same rules for everyone who reads an outside tool's URL. `https` needs a public hostname
 *  (never an IP address), the default port, no credentials and no fragment, exactly the keeper's
 *  `endpointHost`. `http` is accepted only for a single-label compose service name (inside the
 *  server's own network, which the egress seal already allows). */
export function checkOutsideUrl(value: string): OutsideUrlCheck {
  if (typeof value !== "string" || /[\s\\]/.test(value)) return { ok: false, reason: "the address contains spaces or backslashes" };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: "the address is not a valid URL" };
  }
  if (url.username || url.password) return { ok: false, reason: "the address must not contain credentials" };
  if (url.hash) return { ok: false, reason: "the address must not contain a fragment" };
  const host = url.hostname.toLowerCase();
  if (url.protocol === "https:") {
    if (url.port) return { ok: false, reason: "an https address must use port 443" };
    if (host.startsWith("[") || isIP(host) !== 0) return { ok: false, reason: "an https address must use a hostname, not an IP address" };
    const tld = host.slice(host.lastIndexOf(".") + 1);
    if (host.length > 253 || !PUBLIC_HOST_RE.test(host) || PRIVATE_TLDS.has(tld)) {
      return { ok: false, reason: "an https address must use a public hostname" };
    }
    return { ok: true, scheme: "https", host };
  }
  if (url.protocol === "http:") {
    if (host.startsWith("[") || isIP(host) !== 0 || !SERVICE_NAME_RE.test(host)) {
      return { ok: false, reason: "plain http is only allowed for a single-word service name on the box's own network" };
    }
    return { ok: true, scheme: "http", host };
  }
  return { ok: false, reason: "the address must start with https://" };
}

/** The entries that actually take effect: the agent holds a grant of `outside` (not `none`) and
 *  its autonomy for `outside` is not `never`. Anything else resolves to nothing. */
export function outsideToolsInEffect(
  d: Pick<AgentDefinition, "grants" | "autonomy" | "outsideTools">,
): OutsideToolDeclaration[] {
  const tools = d.outsideTools ?? [];
  if (tools.length === 0) return [];
  const grant = d.grants.find((g) => g.capability === OUTSIDE_CAPABILITY);
  if (!grant || grant.scope === "none") return [];
  if (d.autonomy[OUTSIDE_CAPABILITY] === "never") return [];
  return tools;
}

/** The three levels an outside tool can have (ADR-0037). A tool is a lookup only while the designated owner's confirmation
 *  (an entry in `levels`) still matches the description in force. Any other allowed tool changes something. */
export type OutsideLevel = "public-lookup" | "private-lookup" | "changes-something";

/** The owner's recorded lookup level for one tool: only a tool in `allow` can have it. */
export function levelGrantFor(entry: Pick<OutsideToolDeclaration, "tools">, bareTool: string): NonNullable<OutsideToolDeclaration["tools"]["levels"]>[number] | undefined {
  return entry.tools.allow.includes(bareTool) ? (entry.tools.levels ?? []).find((t) => t.tool === bareTool) : undefined;
}

/** The level of one tool NOW. `currentPin` is the description in force (`toolPinHash`); with no entry, no current pin, or a pin
 *  that no longer matches, the tool changes something. A tool that is not allowed has no level. */
export function outsideLevelOf(entry: Pick<OutsideToolDeclaration, "tools">, bareTool: string, currentPin: string | undefined): OutsideLevel | undefined {
  if (!entry.tools.allow.includes(bareTool)) return undefined;
  const grant = levelGrantFor(entry, bareTool);
  return grant !== undefined && currentPin !== undefined && grant.pin === currentPin ? grant.level : "changes-something";
}

/** What a read-only agent is told when a tool is not a confirmed lookup. */
export const OUTSIDE_READ_ONLY_REFUSAL = "This agent may only look things up, and this tool is not a confirmed lookup, so it cannot run.";

/** The one execution guard (ADR-0037). On an agent whose outside access is read-only, a tool runs only if it is a confirmed lookup whose
 *  stored level pin matches the tool's current description: card or no card, and whatever the agent's read list says. The runtime and
 *  Keeper both call this, so a mismatched read list can never be enough. An agent that is not read-only is not held by it. */
export function outsideRunsOnReadOnly(d: Pick<AgentDefinition, "grants">, entry: Pick<OutsideToolDeclaration, "tools">, bareTool: string, currentPin: string | undefined): boolean {
  if (d.grants.find((g) => g.capability === OUTSIDE_CAPABILITY)?.scope !== "read") return true;
  const level = outsideLevelOf(entry, bareTool, currentPin);
  return level !== undefined && level !== "changes-something";
}

/** The owner's recorded danger-zone permission for one tool: only a tool in `allow` with no entry in `levels` can have it. */
export function dangerGrantFor(entry: Pick<OutsideToolDeclaration, "tools">, bareTool: string): NonNullable<OutsideToolDeclaration["tools"]["danger"]>[number] | undefined {
  return entry.tools.allow.includes(bareTool) && levelGrantFor(entry, bareTool) === undefined ? (entry.tools.danger ?? []).find((t) => t.tool === bareTool) : undefined;
}

/** Whether the designated owner let this tool, which changes something, run without a card, NOW (the description pin must still match). */
export function isDangerRun(entry: Pick<OutsideToolDeclaration, "tools">, bareTool: string, currentPin: string | undefined): boolean {
  const grant = dangerGrantFor(entry, bareTool);
  return grant !== undefined && currentPin !== undefined && grant.pin === currentPin;
}

/** A conversation's definition with the owner's switches (`levels`, `danger`) as they are NOW.
 *  A conversation keeps the definition it started on, but those switches are not part of that identity (`hashOf` leaves
 *  them out), so without this a switch flipped mid-conversation only reached the next one: a tool just switched on stayed
 *  behind its card, and a tool just switched off kept skipping the card and was then refused by Keeper. The caller passes
 *  `current` only when it is the SAME definition (equal `hashOf`), so nothing else about the conversation moves. Entries are
 *  matched by name; `levelGrantFor` and `dangerGrantFor` still hold each switch to the entry's own `allow`. */
export function withSwitchesFrom<D extends Pick<AgentDefinition, "outsideTools">>(pinned: D, current: Pick<AgentDefinition, "outsideTools">): D {
  if (pinned.outsideTools === undefined) return pinned;
  return { ...pinned, outsideTools: pinned.outsideTools.map((entry) => {
    const { trusted: _trusted, levels: _levels, danger: _danger, ...tools } = entry.tools;
    const now = current.outsideTools?.find((e) => e.name === entry.name)?.tools;
    return { ...entry, tools: { ...tools, ...(now?.levels ? { levels: now.levels } : {}), ...(now?.danger ? { danger: now.danger } : {}) } };
  }) };
}

/** Whether a definition's switches obey the rules the definition check holds them to
 *  (`validateDefinition`, the outside-tools block): a level is set on an allowed tool, a danger-zone tool is an allowed tool with
 *  no level on a grant that is not read-only, and no tool is listed twice. A fresh read whose switches break these is an invalid
 *  hand edit: the agent keeps its last valid switches, as it keeps its last valid definition. */
export function switchesHold(d: Pick<AgentDefinition, "grants" | "outsideTools">): boolean {
  const readOnly = d.grants.find((g) => g.capability === OUTSIDE_CAPABILITY)?.scope === "read";
  return (d.outsideTools ?? []).every(({ tools }) => {
    const levels = (tools.levels ?? []).map((t) => t.tool);
    const danger = (tools.danger ?? []).map((t) => t.tool);
    return levels.every((t) => tools.allow.includes(t)) && new Set(levels).size === levels.length
      && danger.every((t) => tools.allow.includes(t) && !levels.includes(t)) && new Set(danger).size === danger.length
      && !(danger.length > 0 && readOnly);
  });
}

/** Where a conversation happens, for the one question "may this outside tool be offered here, and does it ask?" (ADR-0037 section 4).
 *  `web-chat`: the console's own verified session.
 *  `private-door-chat`: the claimed person in a private chat on a door (Slack, Telegram, ...).
 *  `room-claimed` and `room-other`: a shared room, with the claimed person or with someone else. */
export type OutsidePlace = "web-chat" | "private-door-chat" | "room-claimed" | "room-other";

/** `runs`: offered, no card. `card`: offered, asks first. `not-offered`: the model never sees the tool. */
export type OutsidePlacement = "runs" | "card" | "not-offered";

/** The one placement rule, written once; the runtime and Keeper both read it so they cannot disagree.
 *  - web chat and a private door chat: both lookups run; a tool that changes something asks with a card, or runs when it is in the danger zone;
 *  - a room: only a Public lookup runs. A Private lookup is never offered there, not even for the claimed person; a tool that
 *    changes something and a danger-zone tool are not offered either. */
export function outsidePlacement(place: OutsidePlace, level: OutsideLevel, inDangerZone: boolean): OutsidePlacement {
  if (place === "room-claimed" || place === "room-other") return level === "public-lookup" ? "runs" : "not-offered";
  if (level === "changes-something") return inDangerZone ? "runs" : "card";
  return "runs";
}

/** What the model is told when a door-chat lookup would have needed a card (the turn already read outside text). */
export const OUTSIDE_DOOR_NEEDS_CARD =
  "This lookup cannot run here after the conversation has read text from outside. Ask again in a new message, or ask in the console's web chat, where it can ask the owner first.";

/** What the agent says when a Private lookup was asked for in a shared room. */
export const OUTSIDE_PRIVATE_IN_ROOM =
  "That answer is private, so I will not give it in a shared room. I can answer in a direct message if you ask me there.";

/** The https hostnames the keeper must open in the proxy for these entries. Internal http
 *  service names add nothing (the internal networks are already reachable). An entry whose URL
 *  fails the check is skipped here; the definition check refuses it at save. */
export function outsideHttpsHosts(tools: readonly Pick<OutsideToolDeclaration, "url">[]): string[] {
  const hosts = new Set<string>();
  for (const t of tools) {
    const c = checkOutsideUrl(t.url);
    if (c.ok && c.scheme === "https") hosts.add(c.host);
  }
  return [...hosts].sort();
}
