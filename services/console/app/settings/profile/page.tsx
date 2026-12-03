import { Page, PageHeader, Row, Rows } from "@lares/ui/patterns";
import { Card } from "@lares/ui/primitives/card";
import { requirePage } from "../../../lib/auth";
export const dynamic = "force-dynamic";
const NOT_YET = <span className="lares-field-hint">Not available yet</span>;
export default async function ProfilePage() {
  await requirePage("admin");
  return (
    <Page className="lares-stack">
      <PageHeader title="Profile" description="Who you are to your agent, and who your agent is to you." />
      <Card>
        <Rows label="Profile">
          <Row title="Your name" description="How you appear to the people you work with." control={NOT_YET} />
          <Row title="What the agent calls you" description="The name or nickname your agent uses for you." control={NOT_YET} />
          <Row title="The agent's name" description="What you call your agent." control={NOT_YET} />
          <Row title="The agent's picture" description="The picture shown next to your agent." control={NOT_YET} />
        </Rows>
      </Card>
    </Page>
  );
}
