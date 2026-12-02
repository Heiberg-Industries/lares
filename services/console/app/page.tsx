import { actingAddress, requirePage } from "../lib/auth";
import Link from "next/link";
import { Col, Notice, Page, PageHeader, Row, Rows } from "@lares/ui/patterns";
import { Badge } from "@lares/ui/primitives/badge";
import { Button } from "@lares/ui/primitives/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@lares/ui/primitives/card";
import { getFleetSnapshot } from "../lib/console-overview";
import { listAgents, listPrivateChatAgents } from "../lib/agents";
import { listWaiting } from "../lib/waiting";
import { waitingDeps } from "../lib/waiting-deps";
import { unreadableGroups } from "../lib/waiting-groups";
import { agentLine } from "../lib/home-line";
import { HomeAsk } from "../components/HomeAsk";
import { ComingSoonTiles } from "../components/ComingSoonTiles";
export const dynamic = "force-dynamic";

export default async function HomePage() {
  const person = await requirePage("admin");
  const member = await actingAddress("admin");
  const [snapshot, chatAgents, registry, waiting] = await Promise.all([
    getFleetSnapshot(),
    listPrivateChatAgents(person).catch(() => null),
    listAgents().catch(() => []),
    (member ? listWaiting(member, waitingDeps) : Promise.reject(new Error("no address"))).catch(() => null),
  ]);
  const failures = snapshot.workflows.available
    ? snapshot.workflows.value.filter((r) => r.status === "failed" && r.n > 0)
    : [];
  const agent = chatAgents?.[0];
  const doors = agent ? registry.find((a) => a.name === agent.name)?.doors.filter((d) => d.enabled).map((d) => d.kind) ?? [] : [];
  const items = waiting?.items ?? [];
  const shown = items.slice(0, 5);
  const unreadable = unreadableGroups(waiting?.unreadable ?? []);
  return (
    <Page>
      <PageHeader title="Home" description="Your agent, what is waiting for you, and what needs a look." />
      {agent ? (
        <HomeAsk
          name={agent.name}
          displayName={agent.displayName}
          role={agent.role}
          line={agentLine(agent.role, doors)}
          memberId={person.id}
          {...(agent.avatarVersion ? { avatarVersion: agent.avatarVersion } : {})}
        />
      ) : (
        chatAgents === null ? (
          <Notice error>Your agent could not be loaded. Reload this page to try again.</Notice>
        ) : (
          <Notice>No agent is available to chat with yet.</Notice>
        )
      )}
      <Col span={6}>
        <Card>
          <CardHeader>
            <CardTitle role="heading" aria-level={2}>Waiting for you</CardTitle>
            <CardDescription>What your agent has asked you to decide.</CardDescription>
            <CardAction>
              <Button variant="ghost" size="sm" asChild>
                <Link href="/reviews">All reviews →</Link>
              </Button>
            </CardAction>
          </CardHeader>
          {waiting === null ? (
            <CardContent className="lares-stack">
              <Notice error>Reviews could not be loaded. Reload this page to try again.</Notice>
            </CardContent>
          ) : shown.length ? (
            <Rows label="Waiting for you">
              {shown.map((item) => (
                <Row
                  key={item.id}
                  title={item.title}
                  control={
                    <Button variant="outline" size="sm" asChild>
                      <Link href={`/reviews?request=${encodeURIComponent(item.ref)}`}>Review</Link>
                    </Button>
                  }
                />
              ))}
            </Rows>
          ) : (
            unreadable.length === 0 ? <CardContent className="lares-muted">Nothing is waiting for you.</CardContent> : null
          )}
          {unreadable.map((group) => (
            <CardContent key={group.reason} className="lares-stack">
              <Notice error>
                Could not read what {group.agents.join(", ")} {group.agents.length === 1 ? "is" : "are"} waiting on: {group.agents.length === 1 ? "it" : "they"}{" "}
                {group.reason}. This list may be incomplete. Reload this page to try again.
              </Notice>
            </CardContent>
          ))}
          {items.length > shown.length && (
            <CardContent className="lares-muted">And {items.length - shown.length} more in Reviews.</CardContent>
          )}
        </Card>
      </Col>
      <Col span={6}>
        <Card>
          <CardHeader>
            <CardTitle role="heading" aria-level={2}>Alerts</CardTitle>
            <CardDescription>Work that failed and needs a look.</CardDescription>
            <CardAction>
              <Button variant="ghost" size="sm" asChild>
                <Link href="/activity/alerts">All alerts →</Link>
              </Button>
            </CardAction>
          </CardHeader>
          {!snapshot.workflows.available ? (
            <CardContent className="lares-stack">
              <Notice error>Workflow status could not be loaded. Reload this page to try again.</Notice>
            </CardContent>
          ) : failures.length ? (
            <Rows label="Failed work">
              {failures.map((r) => (
                <Row
                  key={r.agent}
                  title={<Link href="/activity/alerts">{r.agent}</Link>}
                  control={
                    <Badge variant="error">
                      {r.n} failed {r.n === 1 ? "workflow" : "workflows"}
                    </Badge>
                  }
                />
              ))}
            </Rows>
          ) : (
            <CardContent className="lares-muted">No failed work.</CardContent>
          )}
        </Card>
      </Col>
      <ComingSoonTiles />
    </Page>
  );
}
