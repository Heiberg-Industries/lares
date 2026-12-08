"use client";
import { Notice } from "@lares/ui/patterns";
import { Switch } from "@lares/ui/primitives/switch";
import { useState } from "react";
import { setOthersMayAsk } from "../app/actions/outside-rooms";
import type { ChannelRow } from "../lib/outside-rooms-view";

const day = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

/** The channels the agent was mentioned in, with one switch each: may others there ask it anything. Owner only; the page does not render this for anyone else. */
export function SlackChannels({ agents, rows }: { agents: Record<string, string>; rows: ChannelRow[] | null }) {
  const [list, setList] = useState(rows ?? []);
  const [error, setError] = useState(""), [busy, setBusy] = useState("");
  async function change(r: ChannelRow, on: boolean) {
    setError(""); setBusy(`${r.agent}/${r.room}`);
    const done = await setOthersMayAsk({ agent: r.agent, room: r.room, othersMayAsk: on }).catch(() => undefined);
    setBusy("");
    if (!done || !done.ok) { setError(done?.message ?? "The switch could not be changed."); return; }
    setList(l => l.map(x => x.agent === r.agent && x.room === r.room ? { ...x, othersMayAsk: on } : x));
  }
  return <section className="lares-stack" aria-label="Channels">
    <h2 className="lares-section-title">Channels</h2>
    <p className="lares-muted">The channels where you have mentioned an agent. With Others may ask here on, other people there can ask a chief of staff by mentioning it, and you pay. Switch it off and other people get no answer in that channel. A creative agent never answers other people.</p>
    {rows === null && <Notice tone="needs-you">The channels could not be read. Reload the page to try again.</Notice>}
    {rows !== null && list.length === 0 && <p className="lares-muted">The agent has not been mentioned in a channel yet.</p>}
    {error && <Notice tone="error">{error}</Notice>}
    <ul className="lares-data-list" aria-label="Channels the agent was mentioned in">
      {list.map(r => <li key={`${r.agent}/${r.room}`}>
        <strong>{r.name ?? r.room}</strong> <span className="lares-muted">· {agents[r.agent] ?? r.agent} · last used {day(r.lastUsed)}</span>{" "}
        <a href={r.openInSlack} rel="noreferrer" target="_blank">Open in Slack</a>
        <label className="lares-stack"><span>Others may ask here</span>
          <Switch aria-label={`Others may ask here in ${r.name ?? r.room}`} checked={r.othersMayAsk} disabled={busy === `${r.agent}/${r.room}`} onCheckedChange={on => void change(r, on)} /></label>
      </li>)}
    </ul>
  </section>;
}
