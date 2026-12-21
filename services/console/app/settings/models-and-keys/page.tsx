import Link from "next/link";
import { cookies } from "next/headers";
import { Notice, Page, PageHeader, Row, Rows } from "@lares/ui/patterns";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@lares/ui/primitives/card";
import { memberAuditAddress, requirePage } from "../../../lib/auth";
import { ModelsSection } from "../../../components/ModelsSection";
import { AgentLimitControl } from "../../../components/AgentLimitControl";
import { getAgentLimitView } from "../../../lib/agent-limit";
import { getVendorModelsView } from "../../../lib/vendor-models";
import { getGatewayStatusView } from "../../../lib/gateway-status";
import { listAgents, listSavedAgentsNotStarted } from "../../../lib/agents";
import { providerKeyStatusFor } from "../../../lib/provider-key";
export const dynamic = "force-dynamic";

const when = (iso: string) => iso.slice(0, 10);

export default async function ModelsAndKeysPage() {
  const actor = await requirePage("owner");
  const sessionToken = (await cookies()).get("lares_session")?.value;
  const auditAddress = await memberAuditAddress(actor.id);
  const [gateway, vendors, limit, agentList] = await Promise.all([
    getGatewayStatusView(),
    getVendorModelsView(sessionToken),
    getAgentLimitView(),
    Promise.all([listAgents({ strict: true }), listSavedAgentsNotStarted({ strict: true })]).then(([running, saved]) => { const seen = new Set(running.map((a) => a.name)); return [...running, ...saved.filter((a) => !seen.has(a.name))]; }, () => null),
  ]);
  const agents = agentList ?? [];
  const keys = await Promise.all(agents.map(async (a) => ({
    agent: a,
    view: sessionToken && auditAddress ? await providerKeyStatusFor(sessionToken, a.name, auditAddress) : ({ kind: "unavailable" } as const),
  })));
  return (
    <Page className="lares-stack">
      <PageHeader title="Models and keys" description="The AI service your agents use, each agent's own key and the agent limit." />
      <ModelsSection view={gateway} vendors={vendors} />
      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={2}>Agent keys</CardTitle>
          <CardDescription>Whether each agent uses its own key or the installation's key. A key is changed on the agent's page and is never shown. The installation's main AI key is replaced on the server with <span className="mono">lares provider-key set</span>.</CardDescription>
        </CardHeader>
        {agentList === null ? <CardContent><Notice error>The list of agents could not be loaded. Reload this page to try again.</Notice></CardContent> : keys.length === 0 ? <CardContent><p>No agents are running yet.</p></CardContent> : (
          <Rows label="Agent keys">
            {keys.map(({ agent, view }) => (
              <Row
                key={agent.name}
                title={agent.displayName}
                description={view.kind !== "status" ? "The key status is unavailable. Reload this page to try again." : view.status.own ? `Uses its own key, set on ${view.status.setAt ? when(view.status.setAt) : "an earlier date"}.` : "Uses the installation's key."}
                control={<Link href={`/settings/personality/${agent.name}`}>Open {agent.displayName}</Link>}
              />
            ))}
          </Rows>
        )}
      </Card>
      <Card>
        <CardContent className="lares-stack">
          <CardTitle role="heading" aria-level={2}>Limits</CardTitle>
          {limit ? <AgentLimitControl capacity={limit} /> : <Notice error>The agent limit could not be loaded. Reload this page to try again.</Notice>}
        </CardContent>
      </Card>
    </Page>
  );
}
