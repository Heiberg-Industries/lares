"use client";
import Link from "next/link";
import { useState } from "react";
import { Notice, Row, Rows } from "@lares/ui/patterns";
import { Badge } from "@lares/ui/primitives/badge";
import { Button } from "@lares/ui/primitives/button";
import { Card } from "@lares/ui/primitives/card";
import { Input } from "@lares/ui/primitives/input";
import { STATUS_BADGE, STATUS_TEXT, type IntegrationCard } from "../lib/integrations-grid";
import { LogoTile } from "./LogoTile";

/** One list: a logo, the name (a link to the service's details), one plain line, and on the right
 *  Connect, "Connected" or a status word. The last row adds a custom (MCP) connection. Without JavaScript
 *  the search does nothing and every row shows. */
export function IntegrationsGrid({ cards }: { cards: IntegrationCard[] }) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const shown = q ? cards.filter(c => c.name.toLowerCase().includes(q)) : cards;
  return (
    <>
      <div className="lares-stack">
        <label htmlFor="connections-search" className="sr-only">Search connections</label>
        <Input id="connections-search" type="search" placeholder="Search: Notion, Slack, CRM…" value={query} onChange={e => setQuery(e.target.value)} />
      </div>
      {shown.length === 0 && <Notice>No connection matches “{query.trim()}”.</Notice>}
      <Card>
        <Rows label="Connections">
          {shown.map(c => (
            <Row key={c.id}
              title={<span className="lares-actions"><LogoTile logo={c.logo} label="" /><Link href={c.href}>{c.name}</Link></span>}
              description={c.note ? `${c.line} ${c.note}` : c.line}
              control={c.status === "available"
                ? <Button variant="outline" size="sm" asChild><Link href={c.href} aria-label={`Connect ${c.name}`}>Connect</Link></Button>
                : <Badge variant={STATUS_BADGE[c.status]}>{STATUS_TEXT[c.status]}</Badge>} />
          ))}
          <Row key="custom"
            title={<span className="lares-actions"><LogoTile logo={{ kind: "icon", name: "outside" }} label="" /><Link href="/settings/connections/outside-tools/new">Add a custom connection</Link> <small className="lares-muted">MCP</small></span>}
            description="Add a tool from a server outside Lares."
            control={<Button variant="outline" size="sm" asChild><Link href="/settings/connections/outside-tools/new" aria-label="Add a custom connection">Add</Link></Button>} />
        </Rows>
      </Card>
    </>
  );
}
