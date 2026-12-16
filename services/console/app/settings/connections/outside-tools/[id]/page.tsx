import Link from "next/link";
import { notFound } from "next/navigation";
import { Notice, Page, PageHeader, RunStatus, StatusBadge } from "@lares/ui/patterns";
import { mayUse, requirePage } from "../../../../../lib/auth";
import { listConnectors } from "../../../../actions/outside-connectors";
import { listAgents, listSavedAgentsNotStarted } from "../../../../../lib/agents";
import { getOutsideToolEvidence } from "../../../../../lib/outside-tools";
import { agentUsesByConnector, knownToolNames } from "../../../../../lib/outside-connector-view";
import { dangerCount, keyLine } from "../../../../../lib/outside-tools-words";
import { authWords, connectorReach, foundSentence, stateTone, stateWords } from "../../../../../lib/outside-connector-words";
import { connectApplicationStates } from "../../../../actions/outside-connect";
import { ConnectorAccess } from "../../../../../components/ConnectorAccess";
import { ConnectorActions } from "../../../../../components/ConnectorActions";
import { DangerZone } from "../../../../../components/DangerZone";

export const dynamic = "force-dynamic";

export default async function ConnectorPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ found?: string | string[] }> }) {
  const member = await requirePage("admin");
  const [{ id }, { found }] = await Promise.all([params, searchParams]);
  const [result, uses, agents, notStarted] = await Promise.all([listConnectors(), agentUsesByConnector(), listAgents(), listSavedAgentsNotStarted()]);
  if (!result.ok) return <Page width="narrow" className="lares-stack">
    <Link href="/settings/connections">← Connections</Link>
    <Notice tone="error">{result.message}</Notice>
  </Page>;
  const c = result.value.find(x => x.id === id);
  if (!c) notFound();
  const mine = uses?.[c.slug] ?? [];
  const keyLines: Record<string, string> = {};
  await Promise.all(mine.filter(u => u.needsKey).map(async u => { keyLines[u.agent] = keyLine(true, (await getOutsideToolEvidence(u.agent)).keys, c.slug); }));
  const known = await knownToolNames(mine.map(u => u.agent), c.slug);
  const foundKind = (Array.isArray(found) ? found[0] : found) as "none" | "token" | "signin" | undefined;
  const tools = new Set(mine.flatMap(u => u.tools.map(t => t.name))).size;
  // Connected means the change reached the agent (the keeper's own read), not that an agent has it saved.
  const applied = mine.length ? await connectApplicationStates({ agents: mine.map(u => u.agent) }) : { ok: true as const, value: {} };
  const reach = connectorReach(c.slug, mine, applied.ok ? applied.value : null);
  return <Page width="narrow" className="lares-stack">
    <Link href="/settings/connections">← Connections</Link>
    <PageHeader title={c.displayName} description={<><span className="mono">{c.url}</span></>}
      actions={<StatusBadge tone={stateTone(c.state, c.authKind, mine.length, reach)}>{stateWords(c.state, c.authKind, mine.length, reach)}</StatusBadge>} />
    {c.authKind !== "signin" && mine.length > 0 && (reach.state === "waiting" || reach.state === "failed") &&
      <RunStatus label="Whether it reached the agents" state={reach.state} why={reach.why} />}
    {c.authKind !== "signin" && mine.length > 0 && reach.state === "unknown" && reach.why && <p className="lares-muted">{reach.why}</p>}
    {foundKind && ["none", "token", "signin"].includes(foundKind) && <Notice tone={foundKind === "signin" ? "needs-you" : "success"}>{foundSentence(foundKind)}</Notice>}
    {uses === null && <Notice tone="needs-you">Could not read which agents use this connector, so changes are switched off here. Reload the page to try again.</Notice>}
    <p className="lares-muted">{authWords(c.authKind)} · {tools} tool{tools === 1 ? "" : "s"} · {mine.length} agent{mine.length === 1 ? "" : "s"}{dangerCount(mine) > 0 && <> · <StatusBadge tone="error">{dangerCount(mine)} run{dangerCount(mine) === 1 ? "s" : ""} without asking and change{dangerCount(mine) === 1 ? "s" : ""} something</StatusBadge></>}</p>
    {uses !== null && <ConnectorAccess known={known} conn={{ id: c.id, slug: c.slug, url: c.url, description: c.description, authKind: c.authKind }} uses={mine}
      allAgents={agents.map(a => ({ name: a.name, displayName: a.displayName }))} canWiden={mayUse(member, "owner")} keyLines={keyLines} notStarted={notStarted.length} />}
    <ConnectorActions id={c.id} displayName={c.displayName} authKind={c.authKind} canRemove={mayUse(member, "owner")} />
    {uses !== null && <DangerZone slug={c.slug} uses={mine} isOwner={mayUse(member, "owner")} />}
  </Page>;
}
