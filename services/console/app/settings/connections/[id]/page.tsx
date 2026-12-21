import Link from "next/link";
import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { mayUse, memberAuditAddress, requirePage } from "../../../../lib/auth";
import { connectorStatusFor } from "../../../../lib/connectors";
import { ConnectorForm } from "../../../../components/ConnectorForm";
import { CrmConnection } from "../../../../components/CrmConnection";
import { Notice, Page } from "@lares/ui/patterns";
import { getConnectionRows } from "../../../../lib/connections";
import { getBoardRows } from "../../../../lib/board";
import { getCredentialView } from "../../../../lib/credentials";
import { getClippingView } from "../../../../lib/clipping";
import { getNotionSyncStatus } from "../../../../lib/queries";
import { getNotionProposalsView } from "../../../../lib/notion-proposals";
import { getNotionSyncView } from "../../../../lib/notion-sync";
import { notionAgents } from "../../../../lib/notion-agents";
import type { NotionAgent } from "../../../../lib/notion-connection";
import { getGatewayStatusView } from "../../../../lib/gateway-status";
import { listAgents } from "../../../../lib/agents";
import { agentNames } from "../../../../lib/connection-words";
import { gatewayAgents, integrationCard } from "../../../../lib/integrations-grid";
import { SlackChannels } from "../../../../components/SlackChannels";
import { channelsFor, type ChannelRow } from "../../../../lib/outside-rooms-view";
import { IntegrationDetail } from "../../../../components/IntegrationDetail";
import { NotionConnection } from "../../../../components/NotionConnection";
import { NotionProposalsCard } from "../../../../components/NotionProposalsCard";
import { ClippingCard } from "../../../../components/ClippingCard";
import { NotionSyncControl } from "../../../../components/NotionSyncControl";

export const dynamic = "force-dynamic";

type Credential = Awaited<ReturnType<typeof getCredentialView>>;
type NotionSettings = {
  people: Awaited<ReturnType<typeof getNotionSyncView>>;
  clipping: Awaited<ReturnType<typeof getClippingView>>;
  documents: Awaited<ReturnType<typeof getNotionSyncStatus>>;
  proposals: Awaited<ReturnType<typeof getNotionProposalsView>>;
  /** null when the agents could not be read: step 2 then lists none. */
  agents: NotionAgent[] | null;
};

const when = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

/** The Notion page, in the order a person meets it: one sentence on where things stand, 1. Connect,
 *  2. Which agents may use Notion, then Clipping and People sync, folded until both steps are done.
 *  Nothing about meetings: the meetings database is chosen on the Meetings page. Document sync and
 *  the changes waiting for a decision belong to a sync service a standard install does not run, so
 *  they show only when there is something in them. */
function NotionExtras({ credential, notion, owner, names }: { credential: Credential; notion: NotionSettings; owner: boolean; names: Record<string, string> }) {
  const { documents, proposals } = notion;
  const documentsHere = !documents.unavailable && (documents.lastRunAt !== null ||
    documents.synced + documents.needsYou + documents.retrying + documents.unmatched > 0);
  const proposalsHere = !proposals.unavailable && (proposals.proposals.length > 0 || proposals.frozen.length > 0);
  return (
    <>
      <NotionConnection initial={credential} agents={notion.agents ?? []} names={names}>
        <ClippingCard initial={notion.clipping} credential={credential} />
        {/* Null also means this installation offers no people sync, so nothing is shown rather than an error. */}
        {notion.people && <NotionSyncControl initial={notion.people} />}
      </NotionConnection>
      {notion.agents === null && <Notice tone="needs-you">The agents that may use Notion could not be read. Reload the page to try again.</Notice>}
      {documentsHere && (
        <Notice tone={documents.needsYou > 0 ? "needs-you" : "info"}>
          Document sync last ran {documents.lastRunAt ? when(documents.lastRunAt) : "never"}: {documents.synced} synced
          {documents.needsYou > 0 && <>, {documents.needsYou} need you</>}
          {documents.retrying > 0 && <>, {documents.retrying} retrying</>}
          {documents.unmatched > 0 && <>, {documents.unmatched} unmatched</>}.
        </Notice>
      )}
      {proposalsHere && <NotionProposalsCard proposals={proposals.proposals} frozen={proposals.frozen} canDecide={owner} />}
    </>
  );
}

export default async function IntegrationPage({ params }: { params: Promise<{ id: string }> }) {
  const member = await requirePage("admin");
  const { id } = await params;
  const [rows, credential, gateway] = await Promise.all([getConnectionRows(), getCredentialView(), getGatewayStatusView()]);
  // The shared connector form (ADR-0033). Its status also decides the card's badge, for anyone who may open the page;
  // the form itself is the owner's.
  const hasConnectorForm = id === "readability" || id === "karakeep" || id === "twenty" || id === "openai" || id === "mistral";
  // The Twenty card is the CRM row: the form sets the one CRM connector, of which Twenty is the choice on offer.
  const connectorId = id === "twenty" ? "crm" : id;
  const sessionToken = hasConnectorForm ? (await cookies()).get("lares_session")?.value : undefined;
  const auditAddress = sessionToken ? await memberAuditAddress(member.id) : null;
  const connectors = sessionToken && auditAddress ? await connectorStatusFor(sessionToken, auditAddress) : null;
  const input = { rows, credential, gateway, connectors: connectors ?? undefined };
  const card = integrationCard(id, input);
  if (!card) notFound();

  // Clipping is a Notion setting, so it sits on the Notion page. Only an installation with no Notion page keeps it here.
  const clippingHere = card.id === "readability" && integrationCard("notion", input) === null;
  const [board, notion, clipping, agents] = await Promise.all([
    getBoardRows({ strict: true }).catch(() => null),
    card.id === "notion"
      ? Promise.all([getNotionSyncView(), getClippingView(), getNotionSyncStatus(), getNotionProposalsView(), notionAgents().catch(() => null)])
        .then(([people, clip, documents, proposals, chiefs]): NotionSettings => ({ people, clipping: clip, documents, proposals, agents: chiefs }))
      : null,
    clippingHere ? getClippingView() : null,
    listAgents(),
  ]);
  const shown = rows.filter((r) => r.connectionId === card.id).map((r) => {
    const ids = card.id === "gateway" && r.usedBy.length === 0 ? gatewayAgents(gateway) : r.usedBy;
    return { ...r, usedBy: agentNames(ids, agents) };
  });
  const form = hasConnectorForm && mayUse(member, "owner");
  // Slack's channels: the owner's list, one switch each, from the keeper's own rows. Only the owner reads them.
  let channels: ChannelRow[] | null | undefined;
  if (card.id === "slack" && mayUse(member, "owner")) {
    const token = (await cookies()).get("lares_session")?.value, address = await memberAuditAddress(member.id);
    // Slack is a door, not a capability: the agents with an enabled Slack door are the ones that can be mentioned in a channel.
    const slackAgents = agents.filter((a) => a.doors.some((d) => d.kind === "slack" && d.enabled)).map((a) => a.name);
    if (!token || !address) channels = null;
    else {
      const per = await Promise.all(slackAgents.map((a) => channelsFor(a, "slack", token, address)));
      channels = per.some((p) => p === null) ? null : per.flatMap((p) => p ?? []).sort((a, b) => (a.lastUsed < b.lastUsed ? 1 : -1));
    }
  }
  const connector = connectors?.kind === "status" ? connectors.connectors.find((c) => c.id === connectorId) : undefined;
  return (
    <Page className="lares-stack">
      <IntegrationDetail card={card} rows={shown} board={board} owner={mayUse(member, "owner")} usage={!notion}>
        {form && connectors?.kind === "status" && connector && id === "twenty" && <CrmConnection connector={connector} privateNote={connectors.privateNote} connectorId={connectorId} />}
        {form && connectors?.kind === "status" && connector && id !== "twenty" && <ConnectorForm connector={connector} initial={connector} privateNote={connectors.privateNote} />}
        {form && connectors?.kind === "unavailable" && <Notice tone="needs-you">The connection settings could not be read. Reload the page to try again.</Notice>}
        {notion && <NotionExtras credential={credential} notion={notion} owner={mayUse(member, "owner")}
          names={Object.fromEntries([...agents.map((a) => [a.name, a.displayName] as const), ...(notion.agents ?? []).map((a) => [a.name, a.displayName] as const)])} />}
      </IntegrationDetail>
      {channels !== undefined && <SlackChannels agents={Object.fromEntries(agents.map((a) => [a.name, a.displayName] as const))} rows={channels} />}
      {clipping && <ClippingCard initial={clipping} credential={credential} />}
      {card.id === "readability" && !clippingHere && <p className="lares-muted">Saving links from a Notion database is set up on the <Link href="/settings/connections/notion">Notion</Link> page, under Clipping.</p>}
    </Page>
  );
}
