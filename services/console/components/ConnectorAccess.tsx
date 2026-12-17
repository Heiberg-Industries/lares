"use client";
import { Choice, Field, FieldGroup, Notice, StatusBadge, ToolList, ToolRow } from "@lares/ui/patterns";
import { Button } from "@lares/ui/primitives/button";
import { Checkbox } from "@lares/ui/primitives/checkbox";
import { Input } from "@lares/ui/primitives/input";
import { Switch } from "@lares/ui/primitives/switch";
import { Select } from "@lares/ui/primitives/select";
import { SECRET_AS_NAME_MESSAGE, looksLikeSecret } from "@lares/agent-kit/secret-shaped";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { connectActivateCredential, connectApplyAgent, connectDeclare, connectLookUpTools, connectPutBack, connectReviewAndStage, connectSetLevels, connectSetTools,
  type ConnectIdentity, type ConnectStep, type ConnectTool } from "../app/actions/outside-connect";
import { removeFromAgent, switchConnectorToToken } from "../app/actions/outside-connectors";
import type { OutsidePendingApplyDto } from "../lib/outside-discovery-dto";
import { PENDING_TOOL, removedLine, reservedLine, toolNamesOf } from "../lib/outside-connect-words";
import { ASKS_UNTIL_OWNER_LINE, DANGER_BADGE, NON_OWNER_ACCEPT_LINE, NON_OWNER_CONNECT_INTRO, LEVELS, NO_TOKEN_LEVEL_LINE, UNMARKED_TOOL_WARNING, levelChangedLine, losesToolsLine, readOnlyChoiceWords, unchangedLine, whereToolsWork } from "../lib/outside-tools-words";
import type { AgentUse, ToolLevel } from "../lib/outside-connector-view";
import { badgeKind, missingShown, vanished, sameAsAccepted, splitForReplacement, toolsLost } from "../lib/outside-levels-plan";

type Agent = { name: string; displayName: string };
type Taken = { tool: string; level: "public-lookup" | "private-lookup"; shown: { name: string; description?: string; inputSchema?: unknown; readOnly?: boolean; openWorld?: boolean } };
type Before = Awaited<ReturnType<typeof connectSetLevels>> extends infer R ? R extends { ok: true; value: { before: infer B } } ? B : never : never;
/** What "Put back" needs for one agent. It lives above the agent's section, which disappears when its last tool is taken off. */
type Undo = { taken: Taken[]; before?: Before };
type Conn = { id: string; slug: string; url: string; description: string; authKind: "none" | "token" | "signin" };
type Plan = { label: string; run: () => Promise<ConnectStep<unknown>> }[];
type Row = { name: string; description?: string; inputSchema?: Record<string, unknown>; use: boolean; kind: "read" | "change"; seen: boolean; level: ToolLevel };
type Conflict = { agent: string; tools: string[]; confirming: boolean };

/** Runs a list of steps in order behind one working message. A failure stops there and names the reason; Try again continues at the step that failed. */
function useChain() {
  const plan = useRef<Plan>([]), at = useRef(0), after = useRef<() => void>(() => {});
  const [state, setState] = useState<"idle" | "working" | "failed" | "done">("idle"), [label, setLabel] = useState("");
  const [failure, setFailure] = useState<{ message: string; retryable: boolean } | null>(null);
  async function run(from: number) {
    setState("working"); setFailure(null);
    for (let i = from; i < plan.current.length; i++) {
      at.current = i; setLabel(plan.current[i]!.label);
      const r = await plan.current[i]!.run().catch(() => ({ ok: false as const, message: "That step did not return, so its result is not confirmed.", retryable: false }));
      if (!r.ok) { setFailure({ message: r.message, retryable: r.retryable }); setState("failed"); return; }
    }
    setState("done"); after.current();
  }
  return { state, label, failure, start(steps: Plan, then: () => void) { plan.current = steps; after.current = then; void run(0); },
    retry: () => void run(at.current), reset() { setState("idle"); setFailure(null); } };
}

function WorkNotice({ chain, onStartOver }: { chain: ReturnType<typeof useChain>; onStartOver: () => void }) {
  return <>
    {chain.state === "working" && <Notice tone="working">Working: {chain.label}. This can take a minute while the agent restarts.</Notice>}
    {chain.state === "failed" && chain.failure && <div className="lares-stack">
      <Notice tone="error">{chain.failure.message}</Notice>
      <div className="lares-actions">
        {chain.failure.retryable && <Button type="button" onClick={chain.retry}>Try again</Button>}
        <Button type="button" variant="outline" onClick={onStartOver}>Start over</Button>
      </div>
    </div>}
  </>;
}

/** One agent's tools on this connector: which it may use, what each does, what each one asks for. */
function AgentTools({ use, universe, slug, canWiden, read, onTaken }: { onTaken: (agent: string, undo: Undo) => void; use: AgentUse; universe: { name: string; kind: "read" | "change" }[]; slug: string; canWiden: boolean; read: Set<string> }) {
  const router = useRouter();
  const [rows, setRows] = useState(() => universe.map(u => { const mine = use.tools.find(t => t.name === u.name); return { name: u.name, allowed: !!mine, kind: mine?.kind ?? u.kind }; }));
  const [busy, setBusy] = useState(false), [note, setNote] = useState<{ tone: "success" | "needs-you" | "error" | "info"; text: string } | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [removing, setRemoving] = useState(false);
  // Levels the owner has picked and not saved yet: any number of them, then ONE Save. A tool not listed here is as saved.
  const [pending, setPending] = useState<Record<string, ToolLevel>>({});
  const [confirming, setConfirming] = useState(false);
  const savedLevel = (name: string): ToolLevel => use.tools.find(t => t.name === name)?.level?.level ?? "changes-something";
  const shownLevel = (name: string): ToolLevel => pending[name] ?? savedLevel(name);
  const changedLevels = Object.entries(pending).filter(([tool, level]) => level !== savedLevel(tool));
  const lost = toolsLost(use, Object.fromEntries(changedLevels));
  const unmarkedPicked = changedLevels.filter(([tool, level]) => level !== "changes-something" && !use.tools.find(t => t.name === tool)?.marked);

  async function save(widen = false) {
    setBusy(true); setNote(null); setConflict(null);
    const r = await connectSetTools({ agent: use.agent, name: slug, tools: rows.map(({ name, allowed }) => ({ name, allowed })), ...(widen ? { widen: true } : {}) }).catch(() => ({ ok: false as const, message: "Lares could not confirm the save. Reload the page to see what is saved.", retryable: false }));
    setBusy(false);
    if (!r.ok) { setNote({ tone: "error", text: r.message }); return; }
    if (r.value.conflicts.length && !widen) setConflict({ agent: use.agent, tools: r.value.conflicts, confirming: false });
    setNote({ tone: "success", text: r.value.removed.length ? `Saved. ${removedLine(r.value.removed)}` : "Saved." });
    router.refresh();
  }
  function pick(tool: string, level: ToolLevel) { setConfirming(false); setPending(p => ({ ...p, [tool]: level })); }
  function pickAll(level: ToolLevel) { setConfirming(false); setPending(Object.fromEntries(use.tools.filter(t => rows.find(r => r.name === t.name)?.allowed).map(t => [t.name, level]))); }
  /** All the picked levels in one save. A tool the server does not mark read-only is only accepted as a lookup after the owner has read the warning. */
  async function saveLevels(accepted = false) {
    if (changedLevels.length === 0) return;
    if (unmarkedPicked.length > 0 && !accepted) { setConfirming(true); return; }
    setConfirming(false); setBusy(true); setNote(null);
    const r = await connectSetLevels({ agent: use.agent, name: slug, levels: changedLevels.map(([tool, level]) => ({ tool, level })) }).catch(() => ({ ok: false as const, message: "Lares could not confirm the change. Reload the page to see what is saved.", retryable: false }));
    setBusy(false);
    if (!r.ok) { setNote({ tone: "error", text: r.message }); return; }
    const gone = new Set(r.value.removed);
    const taken = use.tools.filter(t => gone.has(t.name) && t.level && t.level.level !== "changes-something" && t.accepted).map(t => ({ tool: t.name, level: t.level!.level as "public-lookup" | "private-lookup", shown: { name: t.name, ...t.accepted! } }));
    if (taken.length > 0) onTaken(use.agent, { taken, before: r.value.before });
    setPending({});
    setNote({ tone: "success", text: r.value.removed.length ? `Saved. ${removedLine(r.value.removed)}` : "Saved." });
    router.refresh();
  }
  async function takeOff() {
    setBusy(true); setNote({ tone: "info", text: "Taking it off. This can take a minute while the agent restarts." });
    const r = await removeFromAgent({ agent: use.agent, slug }).catch(() => ({ ok: false as const, message: "Lares could not confirm that. Reload the page." }));
    setBusy(false);
    if (!r.ok) { setNote({ tone: "error", text: r.message }); return; }
    router.refresh();
  }

  const set = (i: number, patch: Partial<(typeof rows)[number]>) => setRows(list => list.map((r, k) => k === i ? { ...r, ...patch } : r));
  return <section className="lares-stack" aria-label={`${use.displayName} access`}>
    <h3 className="lares-section-title">{use.displayName}</h3>
    <p className="lares-muted">{use.tools.length} of {universe.length} tools. {whereToolsWork(use.tools.length, use.tools.filter(t => t.danger === "on").length)}</p>
    <ToolList label={`Tools for ${use.displayName}`}>{rows.map((row, i) => <ToolRow key={row.name} name={row.name} kind={use.tools.some(t => t.name === row.name) ? badgeKind(shownLevel(row.name)) : row.kind}
      control={<Switch aria-label={`${use.displayName} may use ${row.name}`} checked={row.allowed} disabled={!read.has(row.name)} onCheckedChange={on => set(i, { allowed: on })} />}>
      {!read.has(row.name) && <span className="lares-muted">{use.displayName} has not read this tool&apos;s description. Give access again to review and add it.</span>}
      {row.allowed && use.tools.some(t => t.name === row.name) && (() => {
        const mine = use.tools.find(t => t.name === row.name)!;
        const current = shownLevel(row.name);
        const chosen = LEVELS.find(l => l.level === current)!;
        const changed = levelChangedLine(mine.level);
        return <>
          {mine.danger === "on" && <StatusBadge tone="error">{DANGER_BADGE}</StatusBadge>}
          {canWiden
            ? <label className="lares-stack">
                <span className="lares-muted">What this tool does</span>
                <Select aria-label={`Level of ${row.name}`} value={current} disabled={busy} onChange={e => pick(row.name, e.target.value as ToolLevel)}>
                  {LEVELS.map(l => <option key={l.level} value={l.level}>{l.label}</option>)}
                </Select>
              </label>
            : <span>{chosen.label}</span>}
          <span className="lares-muted">{chosen.line}</span>
          {changed && <span className="lares-muted">{changed}</span>}
        </>;
      })()}
    </ToolRow>)}</ToolList>
    {conflict && <div className="lares-stack">
      <Notice tone="needs-you">{readOnlyChoiceWords(use.displayName, conflict.tools)}</Notice>
      <div className="lares-actions">
        {!conflict.confirming && <>
          <Button type="button" variant="outline" onClick={() => setConflict(null)}>Leave it out</Button>
          {canWiden ? <Button type="button" onClick={() => setConflict({ ...conflict, confirming: true })}>Let {use.displayName} ask first</Button>
            : <p className="lares-muted">Only the owner can allow this, by widening the agent&apos;s outside access.</p>}
        </>}
        {conflict.confirming && <>
          <p>This widens {use.displayName}&apos;s outside access so it may use tools that change something, always after asking you. It applies to every outside tool of this agent.</p>
          <Button type="button" onClick={() => void save(true)}>Yes, let it ask first</Button>
          <Button type="button" variant="outline" onClick={() => setConflict({ ...conflict, confirming: false })}>Back</Button>
        </>}
      </div>
    </div>}
    {lost.length > 0 && <Notice tone="needs-you">{losesToolsLine(use.displayName, lost)}</Notice>}
    {confirming && <div className="lares-stack">
      <Notice tone="needs-you">{UNMARKED_TOOL_WARNING} This applies to {unmarkedPicked.map(([tool]) => tool).join(", ")}.</Notice>
      <div className="lares-actions">
        <Button type="button" disabled={busy} onClick={() => void saveLevels(true)}>Accept and save the levels</Button>
        <Button type="button" variant="outline" onClick={() => setConfirming(false)}>Cancel</Button>
      </div>
    </div>}
    {note && <Notice tone={note.tone}>{note.text}</Notice>}
    {canWiden && <div className="lares-actions">
      <label className="lares-stack">
        <span className="lares-muted">Set all to</span>
        <Select aria-label="Set all tools to" value="" disabled={busy} onChange={e => { if (e.target.value) pickAll(e.target.value as ToolLevel); }}>
          <option value="">Choose a level</option>
          {LEVELS.map(l => <option key={l.level} value={l.level}>{l.label}</option>)}
        </Select>
      </label>
      <Button type="button" disabled={busy || changedLevels.length === 0} onClick={() => void saveLevels()}>Save levels{changedLevels.length ? ` (${changedLevels.length})` : ""}</Button>
    </div>}
    <div className="lares-actions">
      <Button type="button" disabled={busy} onClick={() => void save()}>Save tools</Button>
      {!removing ? <Button type="button" variant="outline" disabled={busy} onClick={() => setRemoving(true)}>Take off {use.displayName}</Button>
        : <><Button type="button" disabled={busy} onClick={() => void takeOff()}>Yes, take it off {use.displayName}</Button><Button type="button" variant="outline" onClick={() => setRemoving(false)}>Cancel</Button></>}
    </div>
    {removing && <p className="lares-muted">This agent restarts, which ends its open conversations, and the token Lares holds for it is erased.</p>}
  </section>;
}

/** Give more agents the connector. A token is typed once and sent to each chosen agent in this one action. */
function GiveAccess({ conn, agents, canWiden, preTicked = [], notStarted = 0 }: { conn: Conn; agents: Agent[]; canWiden: boolean; preTicked?: string[]; notStarted?: number }) {
  const router = useRouter();
  const chain = useChain();
  const [phase, setPhase] = useState<"form" | "pick" | "connecting" | "done">("form");
  const [token, setToken] = useState(""), [consent, setConsent] = useState(false), [toolText, setToolText] = useState("");
  const [ticked, setTicked] = useState<string[]>(preTicked.length ? preTicked : agents.length === 1 ? [agents[0]!.name] : []);
  const [rows, setRows] = useState<Row[]>([]), [serverName, setServerName] = useState("");
  const [error, setError] = useState(""), [busy, setBusy] = useState(false), [notes, setNotes] = useState<string[]>([]), [reserved, setReserved] = useState(false);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  /** What each agent ended up with, for the closing message: how many tools it got, and whether a connection it already had was taken away. */
  const [outcomes, setOutcomes] = useState<Record<string, { given: number; removedExisting: boolean }>>({});
  const firstHad = useRef<string[]>([]);
  const answer = useRef<(a: "leave" | "ask") => void>(() => {}), seen = useRef<ConnectTool[] | undefined>(undefined);
  const needsToken = conn.authKind === "token";
  const nameOf = (a: string) => agents.find(x => x.name === a)?.displayName ?? a;

  /** Back to the form. Whatever a failed run saved is shown again by a refresh of the page. */
  function startOver() { reset(); router.refresh(); }
  // An agent that has the connector now is no longer in the list after the refresh, so it must not stay ticked for the next round.
  function reset() { setReserved(false); setPhase("form"); setToken(""); setConsent(false); setRows([]); setError(""); setNotes([]); setConflict(null); setOutcomes({}); firstHad.current = []; chain.reset(); seen.current = undefined; setTicked(list => list.filter(n => agents.some(a => a.name === n))); }

  async function findTools() {
    setError("");
    if (ticked.length === 0) { setError("Choose at least one agent."); return; }
    if (!needsToken) {
      const names = toolNamesOf(toolText);
      setReserved(toolText.split(/[\s,]+/).includes(PENDING_TOOL));
      if (names.length === 0) { setError("This server needs no login, so Lares cannot ask it what it offers. Type the names of the tools you want the agents to use."); return; }
      if (names.some(looksLikeSecret)) { setError(SECRET_AS_NAME_MESSAGE); return; }
      setServerName(""); setRows(names.map(n => ({ name: n, use: true, kind: "change", seen: false, level: "changes-something" as ToolLevel }))); setPhase("pick"); return;
    }
    if (!token.trim()) { setError("Paste the token first."); return; }
    if (!consent) { setError("Tick the box to allow sending the token to this server."); return; }
    setBusy(true);
    const primary = ticked[0]!;
    const base = { name: conn.slug, url: conn.url, description: conn.description || `Tools from ${new URL(conn.url).hostname}`, token: true as const, allow: [] };
    const declared = await connectDeclare({ agent: primary, provisional: true, connection: base }).catch(() => undefined);
    if (!declared || !declared.ok) { setBusy(false); setError(declared?.message ?? "Lares could not save the connector on the first agent."); return; }
    const looked = await connectLookUpTools({ agent: primary, name: conn.slug, credential: token }).catch(() => undefined);
    if (!looked || !looked.ok) {
      // The look-up may already have stored a token revision: removeFromAgent erases it first, then takes the temporary declaration back.
      const gone = await removeFromAgent({ agent: primary, slug: conn.slug }).catch(() => undefined);
      const why = looked?.message ?? "Lares could not ask the server for its tools.";
      setError(gone && gone.ok ? why : `${why} The stored token and the temporary connection could not be erased either (${gone?.message ?? "Lares could not confirm it"}); reload the page and take the connector off ${nameOf(primary)} if it appears.`);
      if (looked && !looked.retryable) setToken("");
      setBusy(false); return;
    }
    setBusy(false);
    firstHad.current = declared.value.previousTools ?? [];
    seen.current = looked.value.tools; setReserved(looked.value.reservedLeftOut); setServerName(looked.value.serverName);
    setRows(looked.value.tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, use: true, kind: t.readOnly ? "read" : "change", seen: true, level: (canWiden && t.readOnly ? "private-lookup" : "changes-something") as ToolLevel })));
    setPhase("pick");
  }

  /** A token connector has a temporary declaration on the first agent while the owner reads the tool list; Cancel takes it back, as the old screen did. */
  async function cancel() {
    if (needsToken && ticked[0]) {
      setBusy(true);
      const gone = await removeFromAgent({ agent: ticked[0], slug: conn.slug }).catch(() => undefined);
      setBusy(false);
      if (!gone || !gone.ok) { setError(`The stored token and the temporary connection could not be erased: ${gone?.message ?? "Lares could not confirm it. Reload the page."}`); return; }
    }
    reset();
  }

  function ask(agent: string, tools: string[]): Promise<"leave" | "ask"> {
    return new Promise(resolve => { answer.current = a => { setConflict(null); resolve(a); }; setConflict({ agent, tools, confirming: false }); });
  }

  function connect() {
    const use = rows.filter(r => r.use);
    if (use.length === 0) { setError("Choose at least one tool."); return; }
    setError(""); setNotes([]);
    const connection = { name: conn.slug, url: conn.url, description: conn.description || `Tools from ${new URL(conn.url).hostname}`, token: needsToken,
      allow: use.map(r => r.name) };
    const steps: Plan = [];
    // Agents that got no tool at all because every tool they were offered changes something and they are read-only: their later steps do nothing.
    const gotNothing = new Set<string>();
    const results: Record<string, { given: number; removedExisting: boolean }> = {};
    // Pressing Give access is the owner's confirmation of the levels shown. They go to the keeper in the same save as the access (owner only), bound to the
    // description the owner saw, so a confirmed lookup is already a lookup when the agent's read-only check runs. With no login there is no description to bind to.
    const levels = !canWiden || !needsToken ? [] : use.filter(r => r.level !== "changes-something").map(r => {
      const t = seen.current?.find(x => x.name === r.name);
      return t ? { tool: r.name, level: r.level as "public-lookup" | "private-lookup", shown: t } : undefined;
    }).filter((l): l is NonNullable<typeof l> => !!l);
    for (const agent of ticked) {
      results[agent] = { given: use.length, removedExisting: false };
      const declare = async (applyNow: boolean): Promise<ConnectStep<unknown>> => {
        // A retry runs this whole step again and the owner may answer differently, so the earlier answer is forgotten. That an existing
        // connection was removed stays true: the first attempt already took it away.
        gotNothing.delete(agent); results[agent]!.given = use.length;
        let r = await connectDeclare({ agent, provisional: false, connection, ...(levels.length ? { levels } : {}), ...(applyNow ? {} : { applyNow: false }) });
        if (r.ok && r.value.conflicts.length) {
          const tools = r.value.conflicts;
          if (await ask(agent, tools) === "ask") { r = await connectDeclare({ agent, provisional: false, connection, ...(levels.length ? { levels } : {}), widen: true, ...(applyNow ? {} : { applyNow: false }) }); if (r.ok) setNotes(n => [...n, `${tools.length} tool${tools.length === 1 ? " may" : "s may"} be used by ${nameOf(agent)}, always after asking you first.`]); }
          else {
            results[agent]!.given = use.length - use.filter(u => tools.includes(u.name)).length;
            if (results[agent]!.given === 0) {
              // The keeper drops a connection left with no tool. Whatever the agent had before is gone with it; a token held for it is erased here,
              // after declaring the connection again so there is one to take off.
              gotNothing.add(agent);
              results[agent]!.removedExisting ||= (agent === ticked[0] && needsToken ? firstHad.current : r.ok ? r.value.previousTools ?? [] : []).length > 0;
              if (needsToken) {
                const again = await connectDeclare({ agent, provisional: true, connection: { ...connection, allow: [] } });
                if (!again.ok) return again;
                const gone = await removeFromAgent({ agent, slug: conn.slug });
                if (!gone.ok) return { ok: false, message: `The token held for ${nameOf(agent)} could not be erased: ${gone.message}`, retryable: false };
              }
            } else setNotes(n => [...n, `${tools.length} tool${tools.length === 1 ? "" : "s"} left out for ${nameOf(agent)}, whose outside access is read-only. A new tool stays off until you widen that agent and confirm its level.`]);
          }
        }
        return r;
      };
      const unlessNothing = (run: () => Promise<ConnectStep<unknown>>) => (): Promise<ConnectStep<unknown>> => gotNothing.has(agent) ? Promise.resolve({ ok: true, value: null }) : run();
      if (!needsToken) { steps.push({ label: nameOf(agent), run: () => declare(true) }); continue; }
      let identity: ConnectIdentity | undefined, staged: OutsidePendingApplyDto | undefined;
      steps.push(
        { label: `saving the tools on ${nameOf(agent)}`, run: () => declare(false) },
        { label: `checking ${nameOf(agent)} sees what you saw`, run: unlessNothing(async () => { const r = await connectLookUpTools({ agent, name: conn.slug, credential: token }); if (r.ok) { const gone = missingShown(seen.current ?? [], r.value.tools); if (gone.length) return vanished(gone); identity = r.value.identity; } return r; }) },
        { label: `recording the exact descriptions for ${nameOf(agent)}`, run: unlessNothing(async () => {
          if (!identity) return { ok: false as const, message: "The previous step has no result. Start over.", retryable: false };
          const r = await connectReviewAndStage({ identity, ...(seen.current ? { seen: seen.current } : {}) }); if (r.ok) staged = r.value; return r; }) },
        { label: `locking the token away for ${nameOf(agent)}`, run: unlessNothing(async () => {
          if (!staged) return { ok: false as const, message: "The previous step has no result. Start over.", retryable: false };
          return connectActivateCredential({ staged }); }) },
        { label: `applying to ${nameOf(agent)}`, run: unlessNothing(() => connectApplyAgent({ agent })) },
      );
    }
    setPhase("connecting");
    chain.start(steps, () => { setToken(""); setOutcomes({ ...results }); setPhase("done"); router.refresh(); });
  }

  // After a successful run the page refreshes and no agent is left to add; the result stays on screen until the owner moves on.
  if (agents.length === 0 && phase === "form") return <p className="lares-muted">{notStarted > 0
    ? "No agent can be given this connector yet. An agent appears here once it has started: start it with sudo lares agent start <name>."
    : "Every agent already has this connector."}</p>;
  const gotSomething = ticked.filter(a => (outcomes[a]?.given ?? 0) > 0), gotNone = ticked.filter(a => outcomes[a] && outcomes[a]!.given === 0);
  const countsGiven = [...new Set(gotSomething.map(a => outcomes[a]!.given))];
  const usedCount = Math.max(0, ...countsGiven);
  return <section className="lares-stack" aria-label="Give agents access">
    {phase === "form" && <div className="lares-stack">
      <FieldGroup legend="Give access to">
        {agents.map(a => <Choice key={a.name}><Checkbox checked={ticked.includes(a.name)} onChange={e => setTicked(l => e.target.checked ? [...l, a.name] : l.filter(n => n !== a.name))} /> {a.displayName}</Choice>)}
      </FieldGroup>
      {needsToken ? <>
        <Field label="Token" hint="Typed once. Lares locks it away for each agent you chose; the agents never see it."><Input type="password" autoComplete="off" maxLength={4096} value={token} onChange={e => setToken(e.target.value)} /></Field>
        <Choice><Checkbox checked={consent} onChange={e => setConsent(e.target.checked)} /> I allow Lares to send this token to the server above, once to read its tools and once for each agent.</Choice>
      </> : <Field label="Tools the agents may use" hint="With no login Lares cannot ask the server for its tool list. Type the tool names, separated by commas."><Input value={toolText} onChange={e => setToolText(e.target.value)} /></Field>}
      {busy && <Notice tone="working">Asking the server which tools it offers.</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      <div className="lares-actions"><Button type="button" disabled={busy} onClick={() => void findTools()}>{needsToken ? "Find tools" : "Continue"}</Button></div>
    </div>}
    {phase === "pick" && <div className="lares-stack">
      <h3 className="lares-section-title">{serverName ? `${serverName} offers ${rows.length} tool${rows.length === 1 ? "" : "s"}` : "Tools you chose"}</h3>
      {canWiden ? <p>Each tool shows what it does. A tool the server says only looks things up starts as a Private lookup; any other tool changes something and asks you first. Pressing Give access confirms what you see here. If the server later changes a tool&apos;s description, that tool stops until you review it again.</p>
        : <p>{NON_OWNER_CONNECT_INTRO}</p>}
      <ToolList label="Tools to connect">{rows.map((row, i) => <ToolRow key={row.name} name={row.name} kind={badgeKind(row.level)} description={row.description}
        control={<Switch aria-label={`Use ${row.name}`} checked={row.use} onCheckedChange={on => setRows(l => l.map((r, k) => k === i ? { ...r, use: on } : r))} />}>
        {row.inputSchema && <details><summary>What it asks for</summary><pre>{JSON.stringify(row.inputSchema, null, 2)}</pre></details>}
        {row.use && !row.seen && <span className="lares-muted">{NO_TOKEN_LEVEL_LINE}</span>}
        {row.use && row.seen && (canWiden
          ? <label className="lares-stack">
              <span className="lares-muted">What this tool does</span>
              <Select aria-label={`Level of ${row.name}`} value={row.level} onChange={e => { const level = e.target.value as ToolLevel; setRows(l => l.map((r, k) => k === i ? { ...r, level } : r)); }}>
                {LEVELS.map(l => <option key={l.level} value={l.level}>{l.label}</option>)}
              </Select>
            </label>
          : <span>{LEVELS.find(l => l.level === row.level)!.label}</span>)}
        {row.use && row.seen && <span className="lares-muted">{LEVELS.find(l => l.level === row.level)!.line}</span>}
        {row.use && row.seen && !canWiden && <span className="lares-muted">{ASKS_UNTIL_OWNER_LINE}</span>}
        {row.use && row.level !== "changes-something" && row.kind !== "read" && <Notice tone="needs-you">{UNMARKED_TOOL_WARNING}</Notice>}
      </ToolRow>)}</ToolList>
      {error && <Notice tone="error">{error}</Notice>}
      <div className="lares-actions"><Button type="button" onClick={connect}>Give access</Button><Button type="button" variant="outline" disabled={busy} onClick={() => void cancel()}>Cancel</Button></div>
    </div>}
    {phase === "connecting" && <div className="lares-stack">
      <WorkNotice chain={chain} onStartOver={startOver} />
      {conflict && <div className="lares-stack">
        <Notice tone="needs-you">{readOnlyChoiceWords(nameOf(conflict.agent), conflict.tools)}</Notice>
        <div className="lares-actions">
          {!conflict.confirming && <>
            <Button type="button" variant="outline" onClick={() => answer.current("leave")}>Leave it out</Button>
            {canWiden ? <Button type="button" onClick={() => setConflict({ ...conflict, confirming: true })}>Let {nameOf(conflict.agent)} ask first</Button>
              : <p className="lares-muted">Only the owner can allow this, by widening the agent&apos;s outside access.</p>}
          </>}
          {conflict.confirming && <>
            <p>This widens {nameOf(conflict.agent)}&apos;s outside access so it may use tools that change something, always after asking you. It applies to every outside tool of this agent.</p>
            <Button type="button" onClick={() => answer.current("ask")}>Yes, let it ask first</Button>
            <Button type="button" variant="outline" onClick={() => setConflict({ ...conflict, confirming: false })}>Back</Button>
          </>}
        </div>
      </div>}
    </div>}
    {phase === "done" && <div className="lares-stack">
      {gotSomething.length > 0 && <Notice tone="success">Done. {countsGiven.map(n => `${gotSomething.filter(a => outcomes[a]!.given === n).map(nameOf).join(", ")} can now use ${n} tool${n === 1 ? "" : "s"}.`).join(" ")} {whereToolsWork(usedCount)}</Notice>}
      {gotNone.map(a => <Notice key={a} tone="needs-you">{outcomes[a]!.removedExisting
        ? `${nameOf(a)} no longer has this connector: every tool you picked changes something, so its existing connection was removed.`
        : `Nothing was given to ${nameOf(a)}: every tool you picked changes something.`}</Notice>)}
      {reserved && <Notice tone="info">{reservedLine}</Notice>}
      {notes.map((n, i) => <Notice key={i} tone="info">{n}</Notice>)}
      <div className="lares-actions"><Button type="button" variant="outline" onClick={reset}>Give access to more</Button></div>
    </div>}
  </section>;
}

/**
 * Replace the token for the agents that hold one. The new token reads the tool list once; the owner sees the exact descriptions and accepts
 * them in the same press that replaces the token, so a server that changed a description since it was last accepted is read, never waved through.
 * Each agent's step then checks the server still says what the owner was shown.
 */
function ReplaceToken({ conn, agents, uses, canWiden }: { conn: Conn; agents: Agent[]; uses: AgentUse[]; canWiden: boolean }) {
  const router = useRouter();
  const chain = useChain();
  const [phase, setPhase] = useState<"closed" | "form" | "review">("closed");
  const [token, setToken] = useState(""), [error, setError] = useState(""), [done, setDone] = useState(false), [busy, setBusy] = useState(false);
  const [ticked, setTicked] = useState<string[]>(agents.map(a => a.name)), [tools, setTools] = useState<ConnectTool[]>([]);
  // Each tool's level, filled in as on the connect screen: a tool the server marks read-only is a Private lookup, any other changes something.
  // A level the owner already confirmed for an unchanged description stays; the owner can change any of them before accepting.
  const [levels, setLevels] = useState<Record<string, ToolLevel>>({});
  const [edited, setEdited] = useState<string[]>([]);
  function close() { setPhase("closed"); setToken(""); setError(""); setTools([]); setLevels({}); setEdited([]); chain.reset(); }
  async function read() {
    setError(""); setDone(false);
    if (!token.trim()) { setError("Paste the new token first."); return; }
    if (ticked.length === 0) { setError("Choose at least one agent."); return; }
    setBusy(true);
    const r = await connectLookUpTools({ agent: ticked[0]!, name: conn.slug, credential: token }).catch(() => undefined);
    setBusy(false);
    if (!r || !r.ok) { setError(r?.message ?? "Lares could not ask the server for its tools."); if (r && !r.retryable) setToken(""); return; }
    setTools(r.value.tools);
    // An unchanged tool keeps the level the owner already confirmed (a routine token rotation never downgrades it); a new or changed tool is filled from the server mark.
    setEdited([]);
    // Only a tool unchanged for every selected agent inherits a level; one that changed for any of them starts from the server mark and is asked.
    const folded = splitForReplacement(ticked.map(a => uses.find(u => u.agent === a)?.tools ?? []), r.value.tools).unchanged;
    const confirmed = (t: ConnectTool): ToolLevel | undefined => {
      if (!folded.includes(t.name)) return undefined;
      return uses.find(u => ticked.includes(u.agent) && u.tools.some(x => x.name === t.name))?.tools.find(x => x.name === t.name)?.level?.level;
    };
    setLevels(Object.fromEntries(r.value.tools.map(t => [t.name, confirmed(t) ?? ((canWiden && t.readOnly ? "private-lookup" : "changes-something") as ToolLevel)])));
    setPhase("review");
  }
  // A level the owner did not touch stays what this agent already had when its description is unchanged; the shown level fills in the rest.
  const levelOf = (t: AgentUse["tools"][number]): ToolLevel => {
    const seenTool = tools.find(x => x.name === t.name);
    return !edited.includes(t.name) && seenTool && sameAsAccepted(t, seenTool) ? t.level!.level : levels[t.name] ?? "changes-something";
  };
  const befores = useRef<Record<string, Before>>({});
  const [putBackList, setPutBackList] = useState<{ agent: string; tools: { tool: string; level: "public-lookup" | "private-lookup"; shown: { name: string } }[] }[]>([]);
  const [putBackNote, setPutBackNote] = useState("");
  /** Per agent: tools the replacement takes off a read-only agent, because their level will be Changes something. Named before the owner accepts. */
  const losses = uses.filter(u => ticked.includes(u.agent) && u.readOnly).map(u => ({ agent: u.displayName, tools: u.tools.filter(t => t.level && levelOf(t) === "changes-something").map(t => t.name) })).filter(l => l.tools.length > 0);
  const split = splitForReplacement(ticked.map(a => uses.find(u => u.agent === a)?.tools ?? []), tools);
  /** Only a tool that was a lookup before can be put back, bound to the description that agent had accepted. Adds to what is already offered. */
  function publishCameOff(agent: string, removed: string[]) {
    const add = removed.flatMap(tool => {
      const t = uses.find(u => u.agent === agent)?.tools.find(x => x.name === tool);
      // The replacement has just recorded what the server says now, so Put back must be bound to that text, not to the older accepted one.
      const seen = tools.find(x => x.name === tool);
      const bound = seen ? { ...(typeof seen.description === "string" ? { description: seen.description } : {}), inputSchema: seen.inputSchema,
        ...(seen.readOnly === true ? { readOnly: true } : {}), ...(typeof seen.openWorld === "boolean" ? { openWorld: seen.openWorld } : {}) } : t?.accepted;
      return t?.level && t.level.level !== "changes-something" && bound ? [{ tool, level: t.level.level, shown: { name: tool, ...bound } }] : [];
    });
    if (add.length === 0) return;
    setPutBackList(list => {
      const mine = list.find(g => g.agent === agent)?.tools ?? [];
      const merged = [...mine, ...add.filter(x => !mine.some(m => m.tool === x.tool))];
      return list.some(g => g.agent === agent) ? list.map(g => g.agent === agent ? { agent, tools: merged } : g) : [...list, { agent, tools: merged }];
    });
  }
  async function putBackAll() {
    setBusy(true); setPutBackNote("");
    const results = await Promise.all(putBackList.map(g => connectPutBack({ agent: g.agent, name: conn.slug, tools: g.tools, ...(befores.current[g.agent] ? { before: befores.current[g.agent] } : {}) }).catch(() => ({ ok: false as const, message: "Lares could not confirm that. Reload the page." }))));
    setBusy(false);
    const failed = results.find(r => !r.ok);
    setPutBackNote(failed && !failed.ok ? failed.message : "Put back.");
    if (!failed) setPutBackList([]);
    router.refresh();
  }
  function replace() {
    befores.current = {}; setPutBackList([]); setPutBackNote("");
    const steps: Plan = [];
    for (const agent of ticked) {
      let identity: ConnectIdentity | undefined, staged: OutsidePendingApplyDto | undefined;
      steps.push(
        { label: `reading the tools for ${agent}`, run: async () => { const r = await connectLookUpTools({ agent, name: conn.slug, credential: token }); if (r.ok) { const gone = missingShown(tools, r.value.tools); if (gone.length) return vanished(gone); identity = r.value.identity; } return r; } },
        // `seen`: the descriptions the owner read. If the server now says something else, nothing is accepted.
        { label: `recording the descriptions for ${agent}`, run: async () => { if (!identity) return { ok: false as const, message: "The previous step has no result. Start over.", retryable: false }; const r = await connectReviewAndStage({ identity, seen: tools }); if (r.ok) staged = r.value; return r; } },
      );
      // Accepting the descriptions is also the owner's confirmation of the levels shown. Only tools this agent uses, and only the owner's session, may write them.
      const mine = uses.find(u => u.agent === agent)?.tools ?? [];
      const levelFor = (t: (typeof mine)[number]) => levelOf(t);
      const toWrite = mine.filter(t => levelFor(t) !== "changes-something" || t.level);
      if (canWiden && toWrite.length > 0) steps.push({ label: `confirming what each tool does for ${agent}`, run: async (): Promise<ConnectStep<unknown>> => {
        const done = await connectSetLevels({ agent, name: conn.slug, levels: toWrite.map(t => ({ tool: t.name, level: levelFor(t) })) });
        // Published as soon as the save lands, so a later failure in the chain still leaves "Put back" on screen.
        if (done.ok) { if (done.value.before) befores.current[agent] = done.value.before; publishCameOff(agent, done.value.removed); }
        return done;
      } });
      // The token goes live LAST. If the levels above could not be saved, nothing was activated: no accepted description is in use and the
      // token is not replaced, so a read-only agent's read list can never admit a tool whose level was not confirmed.
      steps.push(
        { label: `locking the new token away for ${agent}`, run: async () => { if (!staged) return { ok: false as const, message: "The previous step has no result. Start over.", retryable: false }; return connectActivateCredential({ staged }); } }
      );
    }
    chain.start(steps, () => {
      setToken(""); setDone(true); setPhase("closed"); setTools([]); router.refresh();
    });
  }
  if (agents.length === 0) return null;
  return <div className="lares-stack">
    {phase === "closed" && <div className="lares-actions"><Button type="button" variant="outline" onClick={() => { setPhase("form"); chain.reset(); }}>Replace token</Button></div>}
    {phase === "form" && <div className="lares-stack">
      <FieldGroup legend="Replace the token for">{agents.map(a => <Choice key={a.name}><Checkbox checked={ticked.includes(a.name)} onChange={e => setTicked(l => e.target.checked ? [...l, a.name] : l.filter(n => n !== a.name))} /> {a.displayName}</Choice>)}</FieldGroup>
      <Field label="New token" hint="Typed once. Lares reads the server's tools with it so you can see their descriptions before anything is replaced."><Input type="password" autoComplete="off" maxLength={4096} value={token} onChange={e => setToken(e.target.value)} /></Field>
      {busy && <Notice tone="working">Asking the server which tools it offers.</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      <div className="lares-actions"><Button type="button" disabled={busy} onClick={() => void read()}>Read the tools</Button><Button type="button" variant="outline" onClick={close}>Cancel</Button></div>
    </div>}
    {phase === "review" && <div className="lares-stack">
      <h3 className="lares-section-title">Read these descriptions before the token is replaced</h3>
      <p>If the server changed a description since you last accepted it, this is where you see it. Accepting records exactly this text.</p>
      {split.unchanged.length > 0 && <details><summary>{unchangedLine(split.unchanged.length)}</summary><p className="lares-muted">{split.unchanged.join(", ")} say the same as before and keep their level.</p></details>}
      {split.asks.length === 0 && <p className="lares-muted">No tool is new or changed, so there is nothing to decide.</p>}
      <ToolList label="Descriptions the server gives now">{tools.filter(t => split.asks.includes(t.name)).map(t => <ToolRow key={t.name} name={t.name} kind={badgeKind(levels[t.name])} description={t.description}>
        {t.inputSchema && <details><summary>What it asks for</summary><pre>{JSON.stringify(t.inputSchema, null, 2)}</pre></details>}
        {canWiden
          ? <label className="lares-stack">
              <span className="lares-muted">What this tool does</span>
              <Select aria-label={`Level of ${t.name}`} value={levels[t.name] ?? "changes-something"} onChange={e => { const level = e.target.value as ToolLevel; setLevels(l => ({ ...l, [t.name]: level })); setEdited(l => [...l, t.name]); }}>
                {LEVELS.map(l => <option key={l.level} value={l.level}>{l.label}</option>)}
              </Select>
            </label>
          : <span>{LEVELS.find(l => l.level === (levels[t.name] ?? "changes-something"))!.label}</span>}
        <span className="lares-muted">{LEVELS.find(l => l.level === (levels[t.name] ?? "changes-something"))!.line}</span>
        {!canWiden && <span className="lares-muted">{ASKS_UNTIL_OWNER_LINE}</span>}
        {(levels[t.name] ?? "changes-something") !== "changes-something" && !t.readOnly && <Notice tone="needs-you">{UNMARKED_TOOL_WARNING}</Notice>}
      </ToolRow>)}</ToolList>
      {losses.map(l => <Notice key={l.agent} tone="needs-you">{losesToolsLine(l.agent, l.tools)}</Notice>)}
      <p>{canWiden ? "Accepting also confirms the levels shown above." : NON_OWNER_ACCEPT_LINE}</p>
      <WorkNotice chain={chain} onStartOver={close} />
      <div className="lares-actions"><Button type="button" disabled={chain.state === "working"} onClick={replace}>Accept these descriptions and replace the token</Button><Button type="button" variant="outline" onClick={close}>Cancel</Button></div>
    </div>}
    {done && <Notice tone="success">The new token is locked away.{putBackList.length > 0 ? ` ${removedLine(putBackList.flatMap(g => g.tools.map(t => t.tool)))}` : ""}</Notice>}
    {putBackList.length > 0 && <div className="lares-actions"><Button type="button" variant="outline" disabled={busy} onClick={() => void putBackAll()}>Put back {putBackList.flatMap(g => g.tools.map(t => t.tool)).join(", ")}</Button></div>}
    {putBackNote && <Notice tone="info">{putBackNote}</Notice>}
  </div>;
}

/** Everything on the connector page that changes who can use it. */
/** A server that offers a sign-in page. Sign-in is not built yet, but many such servers also take a token (an API key):
 *  the owner can say so here and carry on with the token steps, without removing the connector. */
function SignInOrToken({ id }: { id: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  async function switchToToken() {
    setBusy(true); setError("");
    const r = await switchConnectorToToken(id).catch(() => ({ ok: false as const, message: "Lares could not confirm that. Try again." }));
    setBusy(false);
    if (!r.ok) { setError(r.message); return; }
    router.refresh();
  }
  return <div className="lares-stack">
    <Notice tone="needs-you">This server uses a sign-in page. Sign-in comes in a later release. If the server also takes a token (an API key from its maker), use that instead.</Notice>
    <div className="lares-actions"><Button type="button" disabled={busy} onClick={() => void switchToToken()}>Use a token instead</Button></div>
    {busy && <Notice tone="working">Saving.</Notice>}
    {error && <Notice tone="error">{error}</Notice>}
  </div>;
}

export function ConnectorAccess({ conn, uses, allAgents, canWiden, keyLines, known = {}, notStarted = 0 }: { conn: Conn; uses: AgentUse[]; allAgents: Agent[]; canWiden: boolean; keyLines: Record<string, string>; known?: Record<string, string[]>; notStarted?: number }) {
  const universe = (() => {
    const seenNames = new Map<string, "read" | "change">();
    for (const u of uses) for (const t of u.tools) if (!seenNames.has(t.name) || t.kind === "change") seenNames.set(t.name, t.kind);
    // A tool the agents have read from the server but none may use now stays listed (always asks), so it can be switched on again.
    for (const list of Object.values(known)) for (const name of list) if (!seenNames.has(name)) seenNames.set(name, "change");
    return [...seenNames].map(([name, kind]) => ({ name, kind }));
  })();
  // A connector that a check found to need a token, while some agent still has it declared without one: those agents get the token setup
  // here too (the same steps as giving access), or they would keep failing for want of a token with nothing on the page to fix it.
  const needToken = conn.authKind === "token" ? uses.filter(u => !u.needsKey).map(u => u.agent) : [];
  const without = allAgents.filter(a => !uses.some(u => u.agent === a.name) || needToken.includes(a.name));
  const router = useRouter();
  const [undo, setUndo] = useState<Record<string, Undo>>({});
  const [undoNote, setUndoNote] = useState<{ tone: "success" | "needs-you" | "error"; text: string } | null>(null), [undoBusy, setUndoBusy] = useState(false);
  const nameOf = (a: string) => allAgents.find(x => x.name === a)?.displayName ?? uses.find(u => u.agent === a)?.displayName ?? a;
  async function putBack(agent: string) {
    const item = undo[agent]; if (!item) return;
    setUndoBusy(true); setUndoNote(null);
    const r = await connectPutBack({ agent, name: conn.slug, tools: item.taken, ...(item.before ? { before: item.before } : {}) }).catch(() => ({ ok: false as const, message: "Lares could not confirm that. Reload the page to see what is saved.", retryable: false }));
    setUndoBusy(false);
    if (!r.ok) { setUndoNote({ tone: "error", text: r.message }); return; }
    const missing = item.taken.filter(t => !r.value.restored.includes(t.tool)).map(t => t.tool);
    setUndo(({ [agent]: _gone, ...rest }) => rest);
    setUndoNote(missing.length ? { tone: "needs-you", text: `Put back ${r.value.restored.join(", ") || "nothing"}. ${missing.join(", ")} could not be put back.` } : { tone: "success", text: `Put back ${r.value.restored.join(", ")}.` });
    router.refresh();
  }
  if (conn.authKind === "signin") return <SignInOrToken id={conn.id} />;
  return <div className="lares-stack">
    <h2 className="lares-section-title">Who can use it</h2>
    {uses.length === 0 && <p className="lares-muted">No agent uses this connector yet.</p>}
    {Object.entries(undo).map(([agent, item]) => <div key={`undo-${agent}`} className="lares-actions">
      <Button type="button" variant="outline" disabled={undoBusy} onClick={() => void putBack(agent)}>Put back {item.taken.map(t => t.tool).join(", ")} for {nameOf(agent)}</Button>
    </div>)}
    {undoNote && <Notice tone={undoNote.tone}>{undoNote.text}</Notice>}
    {uses.map(u => <div key={u.agent} className="lares-stack">
      <AgentTools onTaken={(agent, item) => { setUndoNote(null); setUndo(m => { const had = m[agent]; return { ...m, [agent]: had ? { taken: [...had.taken, ...item.taken.filter(x => !had.taken.some(h => h.tool === x.tool))], before: had.before ?? item.before } : item }; }); }} use={u} universe={universe} slug={conn.slug} canWiden={canWiden} read={new Set([...u.tools.map(t => t.name), ...(known[u.agent] ?? [])])} />
      {u.needsKey && keyLines[u.agent] && <p className="lares-muted">{keyLines[u.agent]}</p>}
    </div>)}
    {conn.authKind === "token" && <ReplaceToken conn={conn} uses={uses} canWiden={canWiden} agents={allAgents.filter(a => uses.some(u => u.agent === a.name && u.needsKey))} />}
    <h2 className="lares-section-title">{needToken.length ? "Set up the token" : uses.length ? "Give another agent access" : "Give an agent access"}</h2>
    {needToken.length > 0 && <Notice tone="needs-you">This connector needs a token, and {needToken.map(a => allAgents.find(x => x.name === a)?.displayName ?? a).join(", ")} {needToken.length === 1 ? "uses" : "use"} it without one. Add the token below to finish.</Notice>}
    <GiveAccess key={needToken.join(",")} conn={conn} agents={without} canWiden={canWiden} preTicked={needToken} notStarted={notStarted} />
  </div>;
}
