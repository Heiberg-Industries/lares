import { Notice, Page, PageHeader } from "@lares/ui/patterns";
import { Card, CardContent, CardHeader, CardTitle } from "@lares/ui/primitives/card";
import { AgentSettingsSections } from "../../../components/AgentSettingsControl";
import { getAgentSettingsView } from "../../../lib/agent-settings";
import { requirePage } from "../../../lib/auth";
import { BUSINESS_DATA_SECTIONS } from "../../../lib/agent-settings";
/** The CRM's field choices are made on the CRM's own connection page, not here. */
const CHOSEN_ON_CRM_PAGE = ["TWENTY_ORG_NUMBER_FIELD", "CRM_TRACKS"];
export const dynamic = "force-dynamic";

export default async function BusinessDataAndCrmPage() {
  await requirePage("owner");
  const view = await getAgentSettingsView();
  const settings = view?.settings.filter(s => BUSINESS_DATA_SECTIONS.includes(s.section) && !CHOSEN_ON_CRM_PAGE.includes(s.key)) ?? [];
  return (
    <Page className="lares-stack">
      <PageHeader title="Business data and CRM" description="Where your customer and business records come from, and how the agent reads them. Which CRM fields Lares uses is chosen on the CRM's connection page." />
      {view ? <AgentSettingsSections settings={settings} canChange={view.canChange} /> : (
        <Card>
          <CardHeader><CardTitle role="heading" aria-level={2}>Business data and CRM</CardTitle></CardHeader>
          <CardContent className="lares-stack">
            <Notice error>These settings could not be loaded. Reload this page to try again.</Notice>
          </CardContent>
        </Card>
      )}
    </Page>
  );
}
