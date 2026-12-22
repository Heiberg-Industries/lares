"use client";
import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import { Choice, FieldGroup, Notice } from "@lares/ui/patterns";
import { Button } from "@lares/ui/primitives/button";
import { Checkbox } from "@lares/ui/primitives/checkbox";
import { Input } from "@lares/ui/primitives/input";
import { Select } from "@lares/ui/primitives/select";
import { changeModels, modelChangeStatus } from "../app/actions/models";
import {
  CHANGEABLE_JOBS, PRICE_FIELDS, PRICE_PAGE, VENDOR_NAME, changeEnd, jobsNeedingPrices, optionsFor, pricesValid,
  type ChangeableJob, type Prices, type VendorList,
} from "../lib/model-picker";

const LABEL: Record<ChangeableJob, string> = { writer: "Writer", utility: "Utility", gate: "Gate" };
const NOT_TESTED = "Not tested by Lares for this job; if replies break, switch back.";
const POLL_MS = 5_000;
const GIVE_UP_MS = 15 * 60_000;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export interface ModelPickerProps {
  /** `provider/model` each job runs now, or null when the gateway does not say. */
  current: Record<ChangeableJob, string | null>;
  recommended: Record<ChangeableJob, string[]>;
  /** Null when the vendors' lists could not be read at all. */
  vendors: VendorList | null;
  pollMs?: number;
}

type Phase = { kind: "idle" } | { kind: "saving" } | { kind: "restarting" } | { kind: "done" } | { kind: "problem"; text: string };

/** One row per changeable job. The server's helper holds every rule (prices, Not counted, which jobs); this form only
 * collects the choice, shows the helper's own refusal, and follows the change until it ends. */
export function ModelPicker({ current, recommended, vendors, pollMs = POLL_MS }: ModelPickerProps) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [choice, setChoice] = useState<Record<ChangeableJob, string>>({ writer: current.writer ?? "", utility: current.utility ?? "", gate: current.gate ?? "" });
  const [prices, setPrices] = useState<Partial<Record<ChangeableJob, Partial<Prices>>>>({});
  const [needPrices, setNeedPrices] = useState<ChangeableJob[]>([]);
  const [notCounted, setNotCounted] = useState<Partial<Record<ChangeableJob, boolean>>>({});
  const [countedAsNot, setCountedAsNot] = useState<ChangeableJob[]>([]);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const busy = phase.kind === "saving" || phase.kind === "restarting";
  const submitting = useRef(false);

  const moved = CHANGEABLE_JOBS.filter(j => choice[j] !== "" && choice[j] !== current[j]);
  const priceReady = needPrices.every(j => !moved.includes(j) || notCounted[j] || pricesValid(prices[j]));
  const canSave = moved.length > 0 && !busy && priceReady;

  // Typed prices and "Not counted" belong to the model they were given for, so they never outlive that pick.
  function forgetPricing(job: ChangeableJob) {
    setPrices(p => ({ ...p, [job]: undefined }));
    setNeedPrices(prev => prev.filter(j => j !== job));
    setNotCounted(n => ({ ...n, [job]: false }));
  }

  async function save() {
    if (submitting.current) return;
    submitting.current = true;
    try {
      setPhase({ kind: "saving" });
      const models: Record<string, string> = {}; const typed: Record<string, Record<string, string>> = {}; const not: ChangeableJob[] = [];
      for (const j of moved) {
        models[j] = choice[j];
        if (notCounted[j]) not.push(j);
        else if (pricesValid(prices[j])) typed[j] = Object.fromEntries(PRICE_FIELDS.map(([k]) => [k, (prices[j]![k] ?? "").trim()]));
      }
      const started = await changeModels({ models, prices: typed, notCounted: not });
      if (!started.ok) {
        const need = jobsNeedingPrices(started.message);
        if (need.length > 0) setNeedPrices(prev => [...new Set([...prev, ...need])]);
        setPhase({ kind: "problem", text: started.unknown ? `${started.message} Nothing is sent again; check this page in a minute.` : changeEnd("refused", started.message).text });
        return;
      }
      setPhase({ kind: "restarting" });
      const deadline = Date.now() + GIVE_UP_MS;
      while (Date.now() < deadline) {
        await wait(pollMs);
        // The keeper restarts during a change, so a failed ask is "not yet", never an answer.
        const status = await modelChangeStatus(started.request);
        if (!status.ok || status.state === "running" || status.state === "unknown") continue;
        if (status.state === "done") { CHANGEABLE_JOBS.forEach(forgetPricing); setCountedAsNot(not); setPhase({ kind: "done" }); startTransition(() => router.refresh()); return; }
        // A model outside the price table is refused inside the helper's background work, so its request for prices
        // arrives here, in the polled result, not in the first answer.
        const need = jobsNeedingPrices(status.message);
        if (need.length > 0) setNeedPrices(prev => [...new Set([...prev, ...need])]);
        setPhase({ kind: "problem", text: changeEnd(status.state, status.message).text });
        startTransition(() => router.refresh());
        return;
      }
      setPhase({ kind: "problem", text: "The change is taking longer than expected. Reload this page in a few minutes to see which model each job uses." });
    } finally { submitting.current = false; }
  }

  return (
    <form className="lares-stack" onSubmit={e => { e.preventDefault(); if (canSave) void save(); }}>
      {CHANGEABLE_JOBS.map(job => {
        const { options, notes } = optionsFor(current[job], recommended[job], vendors);
        const picked = options.find(o => o.id === choice[job]);
        const tested = picked?.recommended ?? false;
        const asking = needPrices.includes(job) && moved.includes(job);
        const vendor = choice[job].split("/", 1)[0] ?? "";
        return (
          <div key={job} className="lares-setting-row" data-job={job}>
            <div>
              <label htmlFor={`model-${job}`}>{LABEL[job]}</label>
              {countedAsNot.includes(job) && <> <span className="lares-muted">Not counted</span></>}
              <Select id={`model-${job}`} value={choice[job]} disabled={busy} onChange={e => { setChoice(c => ({ ...c, [job]: e.target.value })); forgetPricing(job); setPhase({ kind: "idle" }); }}>
                {options.length === 0 && <option value="">No model to choose from</option>}
                {options.map(o => <option key={o.id} value={o.id}>{o.recommended ? "★ Recommended: " : ""}{o.label}</option>)}
              </Select>
              {moved.includes(job) && !tested && <p className="lares-muted">{NOT_TESTED}</p>}
              {notes.map(n => <p key={n} className="lares-muted">{n}</p>)}
              {asking && (
                <FieldGroup disabled={busy || !!notCounted[job]} legend={<>Lares has no price for {choice[job]}. Enter its price in US dollars per million tokens, the highest rate the vendor charges for it (<a href={PRICE_PAGE[vendor] ?? PRICE_PAGE["anthropic"]} target="_blank" rel="noreferrer">{VENDOR_NAME[vendor] ?? "the vendor"}'s price page</a>).</>}>
                  {PRICE_FIELDS.map(([k, name]) => (
                    <label key={k}>{name}
                      <Input inputMode="decimal" aria-label={`${LABEL[job]} ${name} price`} value={prices[job]?.[k] ?? ""}
                        onChange={e => setPrices(p => ({ ...p, [job]: { ...p[job], [k]: e.target.value } }))} />
                    </label>
                  ))}
                </FieldGroup>
              )}
              {asking && (
                <Choice>
                  <Checkbox checked={!!notCounted[job]} disabled={busy} onChange={e => setNotCounted(n => ({ ...n, [job]: e.target.checked }))} />
                  Don't count spending for this job
                </Choice>
              )}
              {asking && notCounted[job] && <Notice tone="needs-you">This job can then spend without any limit. Its calls are not held or charged against the spending limits, and reports show it as "not counted", never as zero.</Notice>}
            </div>
          </div>
        );
      })}
      <p className="lares-muted">Your agents pause for about a minute while this changes.</p>
      <div className="lares-inline-form"><Button type="submit" disabled={!canSave}>{phase.kind === "saving" ? "Saving…" : "Save"}</Button></div>
      {phase.kind === "restarting" && <Notice tone="info">Restarting…</Notice>}
      {phase.kind === "done" && <Notice tone="success">Saved. Each job now uses the model you chose.</Notice>}
      {phase.kind === "problem" && <Notice error>{phase.text}</Notice>}
    </form>
  );
}
