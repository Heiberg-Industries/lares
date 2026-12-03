import { requirePage } from "../../../lib/auth";
import { Notice, PageHeader, Page, Row, Rows } from "@lares/ui/patterns";
import { Card, CardContent, CardHeader, CardTitle } from "@lares/ui/primitives/card";
import { AgentSettingsSections } from "../../../components/AgentSettingsControl";
import { BUSINESS_DATA_SECTIONS, getAgentSettingsView } from "../../../lib/agent-settings";
import { getProactivityView } from "../../../lib/proactivity";
export const dynamic = "force-dynamic";
const NOT_YET = <span className="lares-field-hint">Not available yet</span>;
export default async function GeneralPage() {
  await requirePage("owner");
  const [view, agentSettings] = await Promise.all([getProactivityView().catch(() => null), getAgentSettingsView()]);
  // The business-data and CRM settings live on their own page under Advanced; what is left here is shown as before.
  const rest = agentSettings?.settings.filter(s => !BUSINESS_DATA_SECTIONS.includes(s.section)) ?? [];
  return (
    <Page>
      <PageHeader title="General" description="Your business, as the agents know it." />
      <Card>
        <Rows label="Your business">
          <Row title="Business name" description="What the agents call your business." control={NOT_YET} />
          <Row title="Logo" description="Shown in the console." control={NOT_YET} />
          <Row
            title="Time zone"
            description="Used for schedules and your daily brief."
            control={<span className="mono">{view?.clock.tz ?? "Unavailable"}</span>}
          />
          <Row title="Language" description="The language the agent writes in." control={NOT_YET} />
        </Rows>
      </Card>
      {agentSettings ? <AgentSettingsSections settings={rest} canChange={agentSettings.canChange} /> : (
        <Card>
          <CardHeader>
            <CardTitle role="heading" aria-level={2}>Agent settings</CardTitle>
          </CardHeader>
          <CardContent className="lares-stack">
            <Notice error>The agent settings could not be loaded. Reload this page to try again.</Notice>
          </CardContent>
        </Card>
      )}
    </Page>
  );
}
