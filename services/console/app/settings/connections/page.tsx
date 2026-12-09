import { cookies } from "next/headers";
import { memberAuditAddress, requirePage } from "../../../lib/auth";
import { connectorStatusFor } from "../../../lib/connectors";
import { Page, PageHeader } from "@lares/ui/patterns";
import { getConnectionRows } from "../../../lib/connections";
import { getCredentialView } from "../../../lib/credentials";
import { getGatewayStatusView } from "../../../lib/gateway-status";
import { buildIntegrationCards, outsideToolCards } from "../../../lib/integrations-grid";
import { IntegrationsGrid } from "../../../components/IntegrationsGrid";
import { listConnectors } from "../../actions/outside-connectors";
import { connectApplicationStates, connectBindingStatuses } from "../../actions/outside-connect";
import { agentUsesByConnector } from "../../../lib/outside-connector-view";

export const dynamic = "force-dynamic";

export default async function ConnectionsPage() {
  const member = await requirePage("admin");
  const sessionToken = (await cookies()).get("lares_session")?.value;
  const auditAddress = sessionToken ? await memberAuditAddress(member.id) : null;
  const [rows, credential, gateway, connectors, uses, keeperConnectors] = await Promise.all([getConnectionRows(), getCredentialView(), getGatewayStatusView(), listConnectors(), agentUsesByConnector(),
    sessionToken && auditAddress ? connectorStatusFor(sessionToken, auditAddress) : undefined]);
  const users = [...new Set(Object.values(uses ?? {}).flat().map(u => u.agent))];
  const applied = users.length ? await connectApplicationStates({ agents: users }) : { ok: true as const, value: {} };
  const states = applied.ok ? applied.value : null;
  const pairs = Object.entries(uses ?? {}).flatMap(([slug, list]) => list.filter(u => u.needsKey).map(u => ({ agent: u.agent, connection: slug })));
  const checked = pairs.length ? await connectBindingStatuses({ pairs }) : { ok: true as const, value: {} };
  const cards = [...buildIntegrationCards({ rows, credential, gateway, connectors: keeperConnectors }), ...(connectors.ok ? outsideToolCards(connectors.value, uses, states, checked.ok ? checked.value : null) : [])];
  return (
    <Page className="lares-stack">
      <PageHeader title="Connections" description="Every service your agents read from or act in. Only the owner connects or changes them." />
      <IntegrationsGrid cards={cards} />
      {!connectors.ok && <p className="lares-muted">Your custom connections could not be read just now. Reload the page to try again.</p>}
    </Page>
  );
}
