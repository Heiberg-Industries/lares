import { EmptyState, Page, PageHeader } from "@lares/ui/patterns";
import { requirePage } from "../../../lib/auth";
import { listPrivateChatAgents } from "../../../lib/agents";
import { requireConsoleAgentUse } from "@lares/agent-kit/console-turn-authority";
import { pool } from "../../../lib/db";
import { Chat } from "../../../components/Chat";
import { notFound } from "next/navigation";
import { creationNotices } from "../../../lib/first-conversation";
import { CreationNotices } from "../../../components/CreationNotices";
export const dynamic = "force-dynamic";
export default async function ChatAgentPage({ params, searchParams }: { params: Promise<{ name: string }>; searchParams?: Promise<{ created?: string; backup?: string }> }) {
  const member = await requirePage("member");
  const { name } = await params;
  const notices = creationNotices((await searchParams) ?? {});
  try { await requireConsoleAgentUse(name, member.id, pool); } catch { notFound(); }
  const agents = await listPrivateChatAgents(member);
  // Creating an agent lands here before anyone has started it: say what comes next, not "not found".
  if (!agents.some(agent => agent.name === name)) return <Page width="narrow">
    <PageHeader title="Chat" />
    <EmptyState title={`${name} is not started yet`}>
      Run <code>sudo lares agent start {name}</code> on the server, then reload this page.
    </EmptyState>
  </Page>;
  return <Page width="narrow" className="lares-stack">
    <CreationNotices ready={notices.ready} backup={notices.backup} />
    <Chat name={name} memberId={member.id} agents={agents} />
  </Page>;
}
