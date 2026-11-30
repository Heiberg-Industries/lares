"use client";
/**
 *  — the owner's controls on `/settings/deadlines`: the reminders switch, per-row Done/Dismiss/Bring
 * back, the Add form, the statutory-year mint form, and a candidate's Add/Ignore.
 *
 * Shaped like `ProactivityControls.tsx`: every write reports `{ ok }|{ ok: false, message }` and a
 * refused save never leaves the row silently unchanged from what the owner sees — a checkbox or
 * input left in its optimistic state after a failed write is a lie about production.
 *
 * No `lib/deadlines.ts` import here: that module reaches the database (`pool`), and a client
 * component may not pull that in (the same reasoning `ProactivityControls.tsx`'s header states).
 * Every prop below is plain, JSON-serialisable data the server page has already computed — the one
 * exception is `lib/deadline-date.ts`'s `ruleDueDate`, which the mint form below needs to grey rules
 * already past; that module has no pool and nothing else in it, so it is safe for the client bundle.
 */
import { useState, useTransition } from "react";
import { Button } from "@lares/ui/primitives/button";
import { Input } from "@lares/ui/primitives/input";
import { Select } from "@lares/ui/primitives/select";
import { Checkbox } from "@lares/ui/primitives/checkbox";
import { Switch } from "@lares/ui/primitives/switch";
import { Card } from "@lares/ui/primitives/card";
import { Field, Notice, Row, Rows } from "@lares/ui/patterns";
import {
  addDeadline, addFromCandidate, dismiss, ignoreCandidate, markDone, mintStatutoryYear, resetRung,
  saveLadderEnabled,
} from "../app/actions/deadlines";
import { ruleDueDate } from "../lib/deadline-date";

function Msg({ msg }: { msg: { ok: boolean; text: string } | null }) {
  if (!msg) return null;
  return <Notice tone={msg.ok ? "success" : "error"}>{msg.text}</Notice>;
}

// ── Reminders ─────────────────────────────────────────────────────────────────────────────────────

export function LadderSwitch({ enabled }: { enabled: boolean }) {
  const [on, setOn] = useState(enabled);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();

  function toggle(next: boolean) {
    const prev = on;
    setOn(next);
    setMsg(null);
    start(async () => {
      const r = await saveLadderEnabled({ enabled: next }).catch((e) => ({ ok: false as const, message: String(e instanceof Error ? e.message : e) }));
      if (r.ok) setMsg({ ok: true, text: next ? "Reminders are on." : "Reminders are off." });
      else { setOn(prev); setMsg({ ok: false, text: r.message }); }
    });
  }

  return (
    <Card>
      <Rows>
        {/* Both states are STATED: a bare label beside a switch that is off reads as a value that
            failed to render, not as a setting that is off. */}
        <Row
          title={`Reminders — ${on ? "ON" : "OFF"}`}
          description={on
            ? "Reminders are on: a nudge the day before, a nudge on the due day for statutory deadlines, and a last one the day after."
            : "Reminders are off: the brief still lists deadlines; nothing is sent on its own."}
          control={<Switch checked={on} disabled={pending} onCheckedChange={toggle} aria-label="Send deadline reminders" />}
        >
          <Msg msg={msg} />
        </Row>
      </Rows>
    </Card>
  );
}

// ── Open table row ─────────────────────────────────────────────────────────────────────────────

export interface OpenDeadlineRow {
  id: string;
  entity: string;
  title: string;
  dueDate: string;
  days: number;
  colorToken: "bad" | "warn" | null;
  source: string;
  rung: number;
  consequence: string | null;
  /**  — who is paid and how much. */
  vendor: string | null;
  amount: number | null;
  currency: string | null;
}

/** `"Registrar A, 199 NOK"` / `"Registrar A"` / `"199 NOK"` / `"—"` — same composition rule as the
 *  brief's `vendorAmountClause` (`services/chief-of-staff/lib/brief-content.ts`), restated here
 *  rather than shared: this is a client component and that file is not client-safe. */
function vendorAmountLabel(row: OpenDeadlineRow): string {
  const parts: string[] = [];
  if (row.vendor) parts.push(row.vendor);
  if (row.amount !== null) parts.push(row.currency ? `${row.amount} ${row.currency}` : String(row.amount));
  else if (row.currency) parts.push(row.currency);
  return parts.length > 0 ? parts.join(", ") : "—";
}

function toneFor(token: "bad" | "warn" | null): string {
  if (token === "bad") return "lares-status-error";
  if (token === "warn") return "lares-status-warning";
  return "";
}

export function OpenRow({ row }: { row: OpenDeadlineRow }) {
  const [gone, setGone] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const [showDismiss, setShowDismiss] = useState(false);
  const [evidence, setEvidence] = useState("");
  const [reason, setReason] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();

  if (gone) return null;
  const tone = toneFor(row.colorToken);

  function submitDone() {
    setMsg(null);
    start(async () => {
      const r = await markDone({ id: row.id, evidence }).catch((e) => ({ ok: false as const, message: String(e instanceof Error ? e.message : e) }));
      if (r.ok) setGone(true);
      else setMsg({ ok: false, text: r.message });
    });
  }

  function submitDismiss() {
    setMsg(null);
    start(async () => {
      const r = await dismiss({ id: row.id, reason }).catch((e) => ({ ok: false as const, message: String(e instanceof Error ? e.message : e) }));
      if (r.ok) setGone(true);
      else setMsg({ ok: false, text: r.message });
    });
  }

  function bringBack() {
    setMsg(null);
    start(async () => {
      const r = await resetRung({ id: row.id }).catch((e) => ({ ok: false as const, message: String(e instanceof Error ? e.message : e) }));
      setMsg(r.ok ? { ok: true, text: "Reminders start again for this deadline." } : { ok: false, text: r.message });
    });
  }

  return (
    <tr>
      <td className="mono lares-small">{row.entity}</td>
      <td className="lares-small">{row.title}</td>
      <td className={`mono lares-small ${tone}`}>{row.dueDate}</td>
      <td className={`mono lares-small ${tone}`}>{row.days}</td>
      <td className="mono lares-small lares-status-muted">{row.source}</td>
      <td className="mono lares-small">{row.rung}</td>
      <td className="lares-small lares-status-muted">{row.consequence ?? "—"}</td>
      <td className="mono lares-small lares-status-muted">{vendorAmountLabel(row)}</td>
      <td>
        <div className="lares-row-controls">
          <div className="lares-actions">
            <Button variant="outline" disabled={pending} onClick={() => { setShowDone((v) => !v); setShowDismiss(false); }}>Done</Button>
            <Button variant="outline" disabled={pending} onClick={() => { setShowDismiss((v) => !v); setShowDone(false); }}>Dismiss</Button>
            {row.rung > 0 && <Button variant="outline" disabled={pending} onClick={bringBack}>Bring back</Button>}
          </div>
          {showDone && (
            <div className="lares-actions">
              <Input placeholder="Evidence (required)" value={evidence} onChange={(e) => setEvidence(e.target.value)} aria-label={`Evidence for ${row.title}`} />
              <Button disabled={pending} onClick={submitDone}>Confirm done</Button>
            </div>
          )}
          {showDismiss && (
            <div className="lares-actions">
              <Input placeholder="Reason (required)" value={reason} onChange={(e) => setReason(e.target.value)} aria-label={`Dismiss reason for ${row.title}`} />
              <Button disabled={pending} onClick={submitDismiss}>Confirm dismiss</Button>
            </div>
          )}
          <Msg msg={msg} />
        </div>
      </td>
    </tr>
  );
}

// ── Add ────────────────────────────────────────────────────────────────────────────────────────

const SOURCES = ["statutory", "accounting", "contract", "subscription", "manual", "renewal"] as const;
const RECURRENCES = ["none", "yearly", "bimonthly", "monthly"] as const;

export function AddForm() {
  const [entity, setEntity] = useState("");
  const [title, setTitle] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [source, setSource] = useState<(typeof SOURCES)[number]>("manual");
  const [recurrence, setRecurrence] = useState<(typeof RECURRENCES)[number]>("none");
  const [consequence, setConsequence] = useState("");
  //  — who is paid and how much. Kept as plain strings (not a number) the same way
  // `fiscalYear` below is not: `amount` is parsed to a number only at submit time, so an
  // in-progress "19" or "" never fights the input's own validity state.
  const [vendor, setVendor] = useState("");
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const isRenewal = source === "renewal";

  function submit() {
    setMsg(null);
    start(async () => {
      const r = await addDeadline({
        entity, title, dueDate, source, recurrence, consequence,
        vendor: vendor.trim() || undefined,
        amount: amount.trim() ? Number(amount) : undefined,
        currency: currency.trim() || undefined,
      }).catch((e) => ({ ok: false as const, message: String(e instanceof Error ? e.message : e) }));
      if (r.ok) {
        setEntity(""); setTitle(""); setDueDate(""); setConsequence("");
        setVendor(""); setAmount(""); setCurrency("");
        setMsg({ ok: true, text: "Added." });
      } else setMsg({ ok: false, text: r.message });
    });
  }

  return (
    <div className="lares-stack">
      <div className="lares-inline-form">
        <Field label="Entity"><Input placeholder="Company or person" value={entity} onChange={(e) => setEntity(e.target.value)} /></Field>
        <Field label="Title"><Input placeholder="What is due" value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
        <Field label="Due date"><Input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} /></Field>
        <Field label="Source"><Select value={source} onChange={(e) => setSource(e.target.value as (typeof SOURCES)[number])}>
          {SOURCES.map((s) => <option key={s} value={s}>{s}</option>)}
        </Select></Field>
        <Field label="Repeats"><Select value={recurrence} onChange={(e) => setRecurrence(e.target.value as (typeof RECURRENCES)[number])}>
          {RECURRENCES.map((r) => <option key={r} value={r}>{r}</option>)}
        </Select></Field>
        <Field label="Consequence (optional)"><Input placeholder="What happens if missed" value={consequence} onChange={(e) => setConsequence(e.target.value)} /></Field>
        {isRenewal && (
          <>
            <Field label="Vendor"><Input placeholder="Vendor" value={vendor} onChange={(e) => setVendor(e.target.value)} /></Field>
            <Field label="Amount"><Input type="number" step="0.01" min="0" placeholder="Amount" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
            <Field label="Currency"><Input placeholder="NOK" value={currency} onChange={(e) => setCurrency(e.target.value)} maxLength={3} /></Field>
          </>
        )}
      </div>
      <div className="lares-actions"><Button disabled={pending} onClick={submit}>{pending ? "Adding…" : "Add deadline"}</Button></div>
      <Msg msg={msg} />
    </div>
  );
}

// ── Add the year's legal deadlines ─────────────────────────────────────────────────────────────────────

export interface MintRule {
  key: string;
  title: string;
  standingDate: string;
  recurrence: string;
  consequence: string;
  /** The rule's calendar position, so the form can compute THIS year's date as the year field
   *  changes — `ruleDueDate` (`lib/deadline-date.ts`), the same formula `mintYearFromMirror` uses. */
  month: number;
  day: number;
  yearOffset: number;
}

export function MintForm({
  rules,
  jurisdiction,
  defaultYear,
  today,
}: {
  rules: readonly MintRule[];
  /** The installation calendar's jurisdiction key, shown beside the year. */
  jurisdiction: string;
  defaultYear: number;
  /** The owner's day, `YYYY-MM-DD` — the line the greyed rows sit behind. */
  today: string;
}) {
  const [entity, setEntity] = useState("");
  const [fiscalYear, setFiscalYear] = useState(defaultYear);
  const [included, setIncluded] = useState<Record<string, boolean>>(() => Object.fromEntries(rules.map((r) => [r.key, true])));
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();

  function toggle(key: string) {
    setIncluded((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  function submit() {
    setMsg(null);
    const omit = rules.filter((r) => !included[r.key]).map((r) => r.key);
    start(async () => {
      const r = await mintStatutoryYear({ entity, fiscalYear, omit })
        .catch((e) => ({ ok: false as const, message: String(e instanceof Error ? e.message : e) }));
      if (r.ok) {
        const past = r.skippedPast.length > 0 ? `, ${r.skippedPast.length} already past (${r.skippedPast.join(", ")})` : "";
        setMsg({ ok: true, text: `Added ${r.inserted}. Skipped ${r.skipped} already there${past}.` });
      } else setMsg({ ok: false, text: r.message });
    });
  }

  return (
    <div className="lares-stack">
      <Notice tone="needs-you">
        Check each date with the authority before adding — these are the usual dates, not a live feed.
      </Notice>
      <div className="lares-inline-form">
        <Field label="Entity"><Input placeholder="Company or person" value={entity} onChange={(e) => setEntity(e.target.value)} /></Field>
        <Field label="Fiscal year"><Input className="lares-short-input" type="number" value={fiscalYear} onChange={(e) => setFiscalYear(Number(e.target.value))} /></Field>
      </div>
      <p className="lares-note">Jurisdiction: {jurisdiction}</p>
      <Card><div className="lares-table-scroll"><table>
        <thead><tr><th></th><th>Rule</th><th>Date</th><th>Recurrence</th><th>Consequence</th></tr></thead>
        <tbody>
          {rules.map((r) => {
            // Greyed, not hidden and not unchecked: the rule still belongs to the year, and an
            // owner who genuinely still owes a past term needs to see it named before adding it by
            // hand. The action skips it either way — the checkbox has no say in that.
            const past = ruleDueDate(r, fiscalYear) < today;
            return (
              <tr key={r.key} className={past ? "lares-dim-row" : undefined}>
                <td><Checkbox checked={included[r.key] ?? true} disabled={past} onChange={() => toggle(r.key)} aria-label={`Include ${r.title}`} /></td>
                <td className="lares-small">
                  {r.title}
                  {past && <span className="lares-status-muted"> — already past — add by hand if you still want it</span>}
                </td>
                <td className="mono lares-small">{r.standingDate}</td>
                <td className="mono lares-small lares-status-muted">{r.recurrence}</td>
                <td className="lares-small lares-status-muted">{r.consequence}</td>
              </tr>
            );
          })}
        </tbody>
      </table></div></Card>
      <div className="lares-actions">
        <Button disabled={pending} onClick={submit}>{pending ? "Adding…" : "Add this year's deadlines"}</Button>
      </div>
      <Msg msg={msg} />
    </div>
  );
}

// ── Candidates ─────────────────────────────────────────────────────────────────────────────────

export interface CandidateDTO {
  threadId: string;
  subject: string;
  sender: string;
  seenAtLabel: string;
  surfaced: boolean;
}

export function CandidateRow({ candidate }: { candidate: CandidateDTO }) {
  const [gone, setGone] = useState(false);
  const [adding, setAdding] = useState(false);
  const [entity, setEntity] = useState("");
  const [title, setTitle] = useState(candidate.subject);
  const [dueDate, setDueDate] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();

  if (gone) return null;

  function submitAdd() {
    setMsg(null);
    start(async () => {
      const r = await addFromCandidate({ threadId: candidate.threadId, entity, title, dueDate })
        .catch((e) => ({ ok: false as const, message: String(e instanceof Error ? e.message : e) }));
      if (r.ok) setGone(true);
      else setMsg({ ok: false, text: r.message });
    });
  }

  function submitIgnore() {
    setMsg(null);
    start(async () => {
      const r = await ignoreCandidate({ threadId: candidate.threadId, resolution: "ignored" })
        .catch((e) => ({ ok: false as const, message: String(e instanceof Error ? e.message : e) }));
      if (r.ok) setGone(true);
      else setMsg({ ok: false, text: r.message });
    });
  }

  return (
    <tr>
      <td className="lares-small">{candidate.subject}</td>
      <td className="mono lares-small lares-status-muted">{candidate.sender}</td>
      <td className="mono lares-small lares-status-muted">{candidate.seenAtLabel}</td>
      <td className={`mono lares-small ${candidate.surfaced ? "lares-status-muted" : "lares-status-warning"}`}>
        {candidate.surfaced ? "surfaced" : "not yet surfaced"}
      </td>
      <td>
        <div className="lares-row-controls">
          <div className="lares-actions">
            <Button variant="outline" disabled={pending} onClick={() => setAdding((v) => !v)}>Add</Button>
            <Button variant="outline" disabled={pending} onClick={submitIgnore}>Ignore</Button>
          </div>
          {adding && (
            <div className="lares-actions">
              <Input placeholder="Entity" value={entity} onChange={(e) => setEntity(e.target.value)} aria-label={`Entity for ${candidate.subject}`} />
              <Input placeholder="Title" value={title} onChange={(e) => setTitle(e.target.value)} aria-label={`Title for ${candidate.subject}`} />
              <Input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} aria-label={`Due date for ${candidate.subject}`} />
              <Button disabled={pending} onClick={submitAdd}>Confirm add</Button>
            </div>
          )}
          <Msg msg={msg} />
        </div>
      </td>
    </tr>
  );
}
