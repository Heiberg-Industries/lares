"use client";
import { useRef, useState } from "react";
import type { OutsideToolDeclaration } from "@lares/agent-kit/definition";
import { Notice, RunStatus, StatusBadge, ToolList, ToolRow } from "@lares/ui/patterns";
import { Select } from "@lares/ui/primitives/select";
import { connectSetLevels } from "../app/actions/outside-connect";
import { connectorReach, reachTone, reachWords, type ConnectionApplication } from "../lib/outside-connector-words";
import { removedLine } from "../lib/outside-connect-words";
import { Button } from "@lares/ui/primitives/button";
import { acceptOutsideDescriptions } from "../app/actions/definition";
import type { DescribedTool, OutsideToolEvidence, OutsideToolLock } from "../lib/outside-tools";
import { DANGER_BADGE, canonicalText, LEVELS, UNMARKED_TOOL_WARNING, keyLine } from "../lib/outside-tools-words";
import type { ToolLevel } from "../lib/outside-connector-view";

/** A declaration plus its display host, worked out on the server (the address check uses node-only code). */
export type OutsideToolView = OutsideToolDeclaration & { host?: string };

const short = (hash: string) => hash.slice(0, 12);
const schemaText = (schema: unknown) => JSON.stringify(schema ?? null, null, 2);
const same = (a: DescribedTool, b: DescribedTool) =>
  a.description === b.description && canonicalText(a.inputSchema ?? null) === canonicalText(b.inputSchema ?? null) && a.readOnly === b.readOnly && a.openWorld === b.openWorld;

/** The server's own claims about a tool, in plain words. A claim grants nothing; the owner's confirmed level decides. */
export function marksWords(t: DescribedTool): string {
  const looks = t.readOnly === true ? "The server says it only looks things up." : "The server does not say it only looks things up.";
  const reach = t.openWorld === true ? " It says the tool reaches things outside its own data." : t.openWorld === false ? " It says the tool stays within its own data." : "";
  return looks + reach;
}

function Described({ label, tool }: { label: string; tool: DescribedTool }) {
  return (
    <div>
      <p>{label}: {tool.description || "(no description)"}</p>
      <p className="lares-muted">{marksWords(tool)}</p>
      <details>
        <summary>Input schema</summary>
        <pre className="mono">{schemaText(tool.inputSchema)}</pre>
      </details>
    </div>
  );
}

/** The new descriptions, next to the ones the fingerprint was taken from when those were kept. */
function DescriptionsReview({ lock }: { lock: OutsideToolLock }) {
  if (lock.seenTools === null) {
    return (
      <p className="lares-muted">
        This server's tool list is too large to review here, so it cannot be accepted here. The tools stay paused and keep asking.
      </p>
    );
  }
  const before = lock.pinTools;
  const names = [...new Set([...(before ?? []).map((t) => t.name), ...lock.seenTools.map((t) => t.name)])].sort();
  return (
    <>
      {before === null && (
        <p className="lares-muted">The earlier descriptions were not kept, so only the new ones are shown.</p>
      )}
      <ul className="lares-data-list" aria-label="New tool descriptions">
        {names.map((name) => {
          const old = before?.find((t) => t.name === name);
          const now = lock.seenTools!.find((t) => t.name === name);
          const status = before === null ? null : !old ? "new" : !now ? "no longer offered" : same(old, now) ? "unchanged" : "changed";
          return (
            <li key={name}>
              <strong>{name}</strong>
              {status && <span className="lares-muted"> · {status}</span>}
              {old && status !== "unchanged" && <Described label="Before" tool={old} />}
              {now && <Described label="Now" tool={now} />}
            </li>
          );
        })}
      </ul>
    </>
  );
}

function AcceptDescriptions({ agent, connection, tool, lock, allowed, confirmed, canSetLevels }: { agent: string; connection: string; tool: string; lock: OutsideToolLock;
  allowed: string[]; confirmed: Record<string, ToolLevel>; canSetLevels: boolean }) {
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  const [error, setError] = useState("");
  const [removed, setRemoved] = useState<string[]>([]);
  const inFlight = useRef(false);
  // The tools this agent may use that the server describes now. Each gets a level, filled in as on the connect screen: a tool whose description
  // is unchanged keeps the level already confirmed; a new or changed tool starts from the server's read-only mark. Accepting confirms what is shown.
  const shown = canSetLevels && lock.seenTools ? lock.seenTools.filter(t => allowed.includes(t.name)) : [];
  const initial = (t: DescribedTool): ToolLevel => {
    const old = lock.pinTools?.find(o => o.name === t.name);
    if (old && same(old, t) && confirmed[t.name]) return confirmed[t.name]!;
    return t.readOnly === true ? "private-lookup" : "changes-something";
  };
  const [levels, setLevels] = useState<Record<string, ToolLevel>>(() => Object.fromEntries(shown.map(t => [t.name, initial(t)])));
  async function accept() {
    // Fail closed: a change too large to keep is never accepted (it would move the fingerprint without re-confirming levels).
    if (lock.seenTools === null || inFlight.current) return;
    inFlight.current = true;
    setState("busy");
    setError("");
    try {
      // With levels shown, accepting the descriptions and saving every shown level is ONE keeper action: all of it is saved or none of it, so a
      // failed level save never leaves a changed tool accepted. Every shown tool is sent, Changes something included: the keeper rebuilds the
      // agent's read list from the levels, and a read-only agent loses a tool that no longer has a lookup level.
      const gone: string[] = [];
      // An owner who sees no tool to review (the server stopped offering every tool the agent may use) accepts the removal through the same
      // one save, with no levels. The keeper checks that nothing the agent may use is still offered.
      if (shown.length > 0 || canSetLevels) {
        const done = await connectSetLevels({ agent, name: connection, acceptDescriptions: lock.seenHash,
          levels: shown.map(t => ({ tool: t.name, level: levels[t.name] ?? "changes-something" })) });
        if (!done.ok) {
          setState("idle");
          setError(`Nothing was accepted: ${done.message}`);
          return;
        }
        gone.push(...done.value.removed);
      } else {
        const r = await acceptOutsideDescriptions({ name: agent, tool, expectedHash: lock.seenHash });
        if (!r.ok) {
          setState("idle");
          setError(r.error.outcomeMayBeUnknown
            ? `${r.error.message} Reload to check whether it was accepted before trying again.`
            : r.error.message);
          return;
        }
      }
      setRemoved(gone);
      setState("done");
    } catch {
      setState("idle");
      setError("Could not confirm the change. Reload to check whether it was accepted before trying again.");
    } finally {
      inFlight.current = false;
    }
  }
  if (lock.seenTools === null) return null;
  if (state === "done") {
    return <Notice tone="success">Accepted. The agent uses this tool again from its next conversation.{removed.length > 0 && ` ${removedLine(removed)}`}</Notice>;
  }
  return (
    <div className="lares-stack">
      {shown.length > 0 && <div className="lares-stack">
        {shown.map(t => {
          const level = levels[t.name] ?? "changes-something";
          return <div key={t.name} className="lares-stack">
            <label className="lares-stack">
              <span className="lares-muted">What {t.name} does</span>
              <Select aria-label={`Level of ${t.name}`} value={level} disabled={state === "busy"} onChange={e => { const next = e.target.value as ToolLevel; setLevels(l => ({ ...l, [t.name]: next })); }}>
                {LEVELS.map(l => <option key={l.level} value={l.level}>{l.label}</option>)}
              </Select>
            </label>
            <span className="lares-muted">{LEVELS.find(l => l.level === level)!.line}</span>
            {level !== "changes-something" && t.readOnly !== true && <Notice tone="needs-you">{UNMARKED_TOOL_WARNING}</Notice>}
          </div>;
        })}
        <p className="lares-muted">Accepting also confirms the levels shown above.</p>
      </div>}
      <div className="lares-actions">
        <Button type="button" variant="outline" size="sm" disabled={state === "busy"} onClick={accept}>
          Accept new tool descriptions
        </Button>
      </div>
      {error && <Notice tone="error">{error}</Notice>}
    </div>
  );
}

/** The agent's outside tool servers, read from its saved definition, with what the keeper and the
 *  descriptions check can add. Entries are changed in the definition, not here; the one change made
 *  here is accepting new tool descriptions after review. Hidden when the definition declares none. */
export function OutsideToolsSection({
  agent,
  tools,
  inEffect,
  evidence,
  dangerLive,
  applied,
  canSetLevels = false,
}: {
  agent: string;
  tools: OutsideToolView[];
  /** False when the agent has no outside access grant (or it is set to never), so the entries do nothing. */
  inEffect: boolean;
  /** Absent when it was not asked for; each half can be unavailable on its own. */
  evidence?: OutsideToolEvidence;
  /** Per connection, the danger-zone tools whose fingerprint still matches the stored description. Absent: none shown as live. */
  dangerLive?: Record<string, string[]>;
  /** Per connection, whether it reached this agent (the keeper's read). Absent: not read, so no badge is shown;
   *  null: it could not be read. */
  applied?: Record<string, ConnectionApplication> | null;
  /** The owner's own session: only then does the review offer the level choice (the keeper still decides). */
  canSetLevels?: boolean;
}) {
  if (tools.length === 0) return null;
  const reachOf = (name: string) => connectorReach(name, [{ agent, displayName: "this agent" }], applied ? { [agent]: applied } : null);
  const locks = evidence?.locks;
  return (
    <section className="lares-surface" aria-label="Outside tools">
      <h2 className="lares-section-title">Outside tools</h2>
      <p className="lares-muted">
        Servers this agent can reach for extra tools. Read-only here; change them in the saved definition.
      </p>
      {!inEffect && (
        <p className="lares-muted">
          Switched off for now: this agent has no outside access, or it is set to never.
        </p>
      )}
      {locks && !locks.available && (
        <Notice tone="needs-you">
          Description checks unavailable. The record of what each server said about its tools could not be read.
        </Notice>
      )}
      <ul className="lares-data-list">
        {tools.map((t) => {
          const lock = locks?.available ? locks.value[t.name] : undefined;
          return (
            <li key={t.name}>
              <strong>{t.name}</strong>
              {applied !== undefined && (() => {
                const reach = reachOf(t.name);
                return <>
                  {" "}<StatusBadge tone={reachTone(reach)}>{reachWords(reach)}</StatusBadge>
                  {(reach.state === "waiting" || reach.state === "failed") && <RunStatus label={`Whether ${t.name} reached this agent`} state={reach.state} why={reach.why} />}
                </>;
              })()}
              <p className="lares-muted">{t.description}</p>
              <p>Address: <span className="mono">{t.host ?? t.url}</span></p>
              <p>
                Every tool asks you first until it is confirmed as a lookup, also one the server marks as read-only.{(dangerLive?.[t.name] ?? []).length > 0 && ` ${(dangerLive?.[t.name] ?? []).length === 1 ? "One tool that changes something is marked in red and runs without asking" : `${(dangerLive?.[t.name] ?? []).length} tools that change something are marked in red and run without asking`}.`}
              </p>
              <p>{keyLine(t.token, evidence?.keys, t.name)}</p>
              {t.tools.allow.length > 0 ? (
                <ToolList label={`Tools ${t.name} may use`}>
                  {t.tools.allow.map(a => <ToolRow key={a} name={a} kind={t.tools.read.includes(a) ? "read" : "change"}
                    control={(dangerLive?.[t.name] ?? []).includes(a) ? <StatusBadge tone="error">{DANGER_BADGE}</StatusBadge> : undefined} />)}
                </ToolList>
              ) : <p className="lares-muted">No tools allowed.</p>}
              {lock && (
                <div role="group" aria-label={`${t.name} locked`}>
                  <p>
                    <strong>Locked: its tool descriptions changed.</strong> The agent does not use this tool
                    until you accept the new descriptions.
                  </p>
                  <p className="lares-muted">
                    Fingerprint accepted: <span className="mono">{short(lock.pinHash)}</span>. Server now sends:{" "}
                    <span className="mono">{short(lock.seenHash)}</span>, first seen{" "}
                    <time dateTime={lock.seenAt}>{lock.seenAt.replace("T", " ").slice(0, 16)} UTC</time>.
                  </p>
                  <DescriptionsReview lock={lock} />
                  <AcceptDescriptions agent={agent} connection={t.name} tool={t.name} lock={lock} allowed={t.tools.allow} canSetLevels={canSetLevels}
                    confirmed={Object.fromEntries((t.tools.levels ?? []).map(g => [g.tool, g.level as ToolLevel]))} />
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
