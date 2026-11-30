import { redirect } from "next/navigation";
import { Page } from "@lares/ui/patterns";
import { mayUse, requirePage } from "../../../lib/auth";
import { AgentsList } from "../../../components/AgentsList";
import { getFleetSnapshot } from "../../../lib/console-overview";
export const dynamic = "force-dynamic";
/** An installation has one chief of staff by default: Personality opens that agent's page. With more than one, the list. */
export default async function PersonalityPage() {
  const member = await requirePage("admin");
  const snapshot = await getFleetSnapshot();
  const agents = snapshot.agents.available ? snapshot.agents.value : [];
  if (agents.length === 1) {
    const name = encodeURIComponent(agents[0]!.name);
    redirect(mayUse(member, "owner") ? `/settings/personality/${name}/edit` : `/settings/personality/${name}`);
  }
  return <Page><AgentsList snapshot={snapshot} /></Page>;
}
