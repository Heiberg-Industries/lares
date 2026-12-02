import { redirect } from "next/navigation";
import { Page } from "@lares/ui/patterns";
import { mayUse, requirePage } from "../../../lib/auth";
import { AgentsList } from "../../../components/AgentsList";
import { getFleetSnapshot } from "../../../lib/console-overview";
export const dynamic = "force-dynamic";
/** An installation has one chief of staff by default: Personality opens that agent's page. With more than one, the list; `?list=1` always shows the list, which is where Create agent lives. */
export default async function PersonalityPage({ searchParams }: { searchParams?: Promise<{ list?: string }> }) {
  const member = await requirePage("admin");
  const showList = (await searchParams)?.list === "1";
  const snapshot = await getFleetSnapshot();
  const agents = snapshot.agents.available ? snapshot.agents.value : [];
  if (agents.length === 1 && !showList) {
    const name = encodeURIComponent(agents[0]!.name);
    redirect(mayUse(member, "owner") ? `/settings/personality/${name}/edit` : `/settings/personality/${name}`);
  }
  return <Page><AgentsList snapshot={snapshot} /></Page>;
}
