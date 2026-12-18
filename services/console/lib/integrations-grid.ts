// The Integrations list: one row per shared service the installation can use. The words on a row
// are fixed here; whether it is "Enabled" always comes from the same data the detail pages read.
import type { ConnectionRowDTO } from "./contracts";
import type { CredentialView } from "./credentials";
import type { ConnectorView } from "./connector-schema";
import type { Logo } from "../components/LogoTile";
import type { GatewayStatusView } from "./gateway-status";
import type { BindingStatus, BindingStatuses } from "../app/actions/outside-connect";
import { connectorReach, type ApplicationStates } from "./outside-connector-words";

export type CardStatus = "enabled" | "available" | "unavailable" | "waiting" | "failed" | "works" | "attention" | "not-set-up" | "allowed" | "signin-later" | "not-reachable" | "not-ready" | "unreadable";
export interface IntegrationCard { id: string; name: string; line: string; logo: Logo; status: CardStatus; href: string; /** What to do, for a card that needs attention. */ note?: string }

interface Entry { id: string; name: string; line: string; logo: Logo }
export const STATUS_TEXT: Record<CardStatus, string> = { enabled: "Connected", available: "Not connected", unavailable: "Status unavailable", waiting: "Waiting", failed: "Failed", works: "Works", attention: "Needs attention", "not-set-up": "Allowed, not set up", allowed: "Allowed", "signin-later": "Sign-in comes later", "not-reachable": "Not reachable", "not-ready": "Not ready", unreadable: "Status unreadable" };
/** The badge colour that goes with each status word. */
export const STATUS_BADGE: Record<CardStatus, "success" | "neutral" | "warning"> = { enabled: "success", available: "neutral", unavailable: "warning", waiting: "warning", failed: "warning", works: "success", attention: "warning", "not-set-up": "neutral", allowed: "neutral", "signin-later": "neutral", "not-reachable": "warning", "not-ready": "warning", unreadable: "warning" };
/** Catalogue entries that are personal accounts live on "Your accounts", not here. */
const PERSONAL = new Set(["google", "microsoft"]);
/** The model vendors whose key the owner sets here: the keeper lists them (key only, no address), so a card shows only when it does. */
export const VENDOR_KEYS = new Set(["openai", "mistral"]);
const ENTRIES: Entry[] = [
  { id: "notion", name: "Notion", line: "Pages and databases your agents read and write.", logo: { kind: "letter", text: "N" } },
  { id: "twenty", name: "Twenty CRM", line: "Keep people and conversations in your CRM.", logo: { kind: "letter", text: "20" } },
  { id: "slack", name: "Slack (bot)", line: "Agents answer and post in your Slack.", logo: { kind: "letter", text: "S" } },
  { id: "telegram", name: "Telegram (bot)", line: "Talk to your agents from Telegram.", logo: { kind: "letter", text: "T" } },
  { id: "karakeep", name: "Karakeep", line: "Bookmarks your agents can read.", logo: { kind: "letter", text: "K" } },
  { id: "readability", name: "Readability worker", line: "Turns saved links into clean text.", logo: { kind: "icon", name: "readability" } },
  { id: "openai", name: "OpenAI", line: "A model vendor the gateway can use for a job.", logo: { kind: "letter", text: "O" } },
  { id: "mistral", name: "Mistral", line: "A model vendor the gateway can use for a job.", logo: { kind: "letter", text: "M" } },
  { id: "gateway", name: "Model gateway", line: "Where your agents' AI model calls go.", logo: { kind: "icon", name: "gateway" } },
  { id: "signals", name: "Alerts", line: "Brings alerts from your sources into one feed.", logo: { kind: "icon", name: "signals" } },
];

/** A connection counts as in use only on real evidence: a recorded use, an enrolled account or a stored
 *  account. A grant to an agent alone is not evidence, and a status the console could not read is not either. */
export function isActiveRow(r: ConnectionRowDTO): boolean {
  return r.status === "live" || r.status === "enrolled" || r.accounts.length > 0;
}

export interface CardInput { rows: ConnectionRowDTO[]; credential: CredentialView; gateway: GatewayStatusView; connectors?: ConnectorView }

/** The model gateway is read from the gateway itself, not from connection rows: it is "Connected" only when
 *  it is reachable. Every other state says so; an agent set to use a model of a gateway that is not set up
 *  shows "Allowed, not set up". */
export function gatewayAgents(view: GatewayStatusView): string[] {
  return view.kind === "status" && view.usage ? [...new Set(Object.values(view.usage).flat())].sort() : [];
}
function gatewayStatus(view: GatewayStatusView): CardStatus {
  if (view.kind !== "status") return "unavailable";
  switch (view.status.reachability) {
    case "reachable": return "enabled";
    case "unreachable": return "not-reachable";
    case "not-ready": return "not-ready";
    case "readiness-unreadable": return "unreadable";
    case "not-configured": return gatewayAgents(view).length > 0 ? "not-set-up" : "available";
  }
}

function statusOf(id: string, input: CardInput): CardStatus {
  const rows = input.rows.filter(r => r.connectionId === id);
  if (id === "gateway") return gatewayStatus(input.gateway);
  // No grant leads to Karakeep, so use cannot show it. The keeper says "connected" only when an agent has the key.
  const connectorId = id === "twenty" ? "crm" : id;
  if (id === "karakeep" || id === "twenty" || VENDOR_KEYS.has(id)) {
    // The keeper's word comes first. No view at all means there was no sign-in session to ask with, which is not an outage.
    if (input.connectors?.kind === "unavailable") return "unavailable";
    const state = input.connectors?.kind === "status" ? input.connectors.connectors.find(c => c.id === connectorId)?.state : undefined;
    if (state === "connected") return "enabled";
    if (state === "restarting") return "waiting";
    if (state === "not-working") return "failed";
    if (state === "put-back") return "attention";
  }
  if (id === "notion" && input.credential.kind === "status" && input.credential.status.state === "applied") return "enabled";
  if (rows.some(isActiveRow)) return "enabled";
  if (rows.length > 0 && rows.every(r => r.status === "unavailable")) return "unavailable";
  if (rows.some(r => r.usedBy.length > 0)) return "allowed";
  return "available";
}

/** The card the grid shows for this id, or null when the grid would not show one. The detail page
 *  reads its name, line, logo and status from here, so the two never disagree. */
export function integrationCard(id: string, input: CardInput): IntegrationCard | null {
  const e = ENTRIES.find(x => x.id === id);
  const vendorHere = VENDOR_KEYS.has(id) && input.connectors?.kind === "status" && input.connectors.connectors.some(c => c.id === id);
  if (!e || (PERSONAL.has(e.id) || (!input.rows.some(r => r.connectionId === e.id) && !vendorHere))) return null;
  return { ...e, status: statusOf(e.id, input), href: `/settings/connections/${e.id}` };
}

export function buildIntegrationCards(input: CardInput): IntegrationCard[] {
  return ENTRIES.flatMap(e => integrationCard(e.id, input) ?? []);
}

/** What an outside server's card says when its saved token cannot be confirmed. The reason for each code comes from the shared refusal list when it has one; this line is the same for every code. */
export const NEEDS_ATTENTION_LINE = "Lares could not confirm that the saved token still works. Open the server, check it, and replace the token if needed.";

/** One card status from what the keeper said about each agent's saved token. Any problem wins; a status that could not be read is never taken as working. */
export function bindingCardStatus(states: readonly (BindingStatus | undefined)[]): CardStatus {
  if (states.some(s => s?.state === "needs-attention")) return "attention";
  if (states.some(s => s === undefined)) return "unavailable";
  if (states.some(s => s?.state === "not-set-up")) return "not-set-up";
  return "works";
}

/** One row per outside tool (MCP connector) the owner set up. A server that needs a token says Works only when the keeper confirms the saved token
 *  of every agent that has it; one that needs none says Works when every agent runs it as saved (`connectorReach`). Never "Connected" from the rows alone. */
export function outsideToolCards(
  connectors: readonly { id: string; slug: string; displayName: string; description: string; authKind?: string }[],
  uses: Record<string, readonly { agent: string; displayName: string; needsKey?: boolean }[]> | null,
  states: ApplicationStates | null = null,
  bindings: BindingStatuses | null = null,
): IntegrationCard[] {
  return connectors.map(c => {
    const agents = uses?.[c.slug] ?? [];
    const reach = connectorReach(c.slug, agents, states);
    let status: CardStatus = c.authKind === "signin" ? "signin-later" : uses === null ? "unavailable" : agents.length === 0 ? "available"
      : reach.state === "connected" ? "works" : reach.state === "waiting" ? "waiting" : reach.state === "failed" ? "failed" : "unavailable";
    if (uses !== null && agents.length > 0 && c.authKind === "token" && reach.state !== "failed")
      status = bindingCardStatus(agents.map(a => bindings?.[a.agent]?.[c.slug]));
    return { id: `outside-${c.id}`, name: c.displayName, line: c.description || "A tool from a server outside Lares.", logo: { kind: "icon", name: "outside" } as const, status, href: `/settings/connections/outside-tools/${c.id}`,
      ...(status === "attention" ? { note: NEEDS_ATTENTION_LINE } : {}) };
  });
}
