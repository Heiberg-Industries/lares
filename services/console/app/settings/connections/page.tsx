import { requirePage } from "../../../lib/auth";
import { Page, PageHeader } from "@lares/ui/patterns";
import { getConnectionRows } from "../../../lib/connections";
import { getCredentialView } from "../../../lib/credentials";
import { getGatewayStatusView } from "../../../lib/gateway-status";
import { buildIntegrationCards, outsideToolCards } from "../../../lib/integrations-grid";
import { IntegrationsGrid } from "../../../components/IntegrationsGrid";
import { listConnectors } from "../../actions/outside-connectors";
import { connectApplicationStates } from "../../actions/outside-connect";
import { agentUsesByConnector } from "../../../lib/outside-connector-view";

export const dynamic = "force-dynamic";

export default async function ConnectionsPage() {
  await requirePage("admin");
  const [rows, credential, gateway, connectors, uses] = await Promise.all([getConnectionRows(), getCredentialView(), getGatewayStatusView(), listConnectors(), agentUsesByConnector()]);
  const users = [...new Set(Object.values(uses ?? {}).flat().map(u => u.agent))];
  const applied = users.length ? await connectApplicationStates({ agents: users }) : { ok: true as const, value: {} };
  const states = applied.ok ? applied.value : null;
  const cards = [...buildIntegrationCards({ rows, credential, gateway }), ...(connectors.ok ? outsideToolCards(connectors.value, uses, states) : [])];
  return (
    <Page className="lares-stack">
      <PageHeader title="Connections" description="Every service your agents read from or act in. Only the owner connects or changes them." />
      <IntegrationsGrid cards={cards} />
      {!connectors.ok && <p className="lares-muted">Your custom connections could not be read just now. Reload the page to try again.</p>}
    </Page>
  );
}
