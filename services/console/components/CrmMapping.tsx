'use client';
import { useEffect, useState } from 'react';
import { Field, FieldGroup, Notice } from '@lares/ui/patterns';
import { Button } from '@lares/ui/primitives/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lares/ui/primitives/card';
import { Input } from '@lares/ui/primitives/input';
import { Select } from '@lares/ui/primitives/select';
import { connectorStatusSchema, crmFieldSchema, type ConnectorStatus, type CrmField, type FieldMapping } from '../lib/connector-schema';
import { OUTREACH_STATES, mappingProblems, tidyMapping } from '../lib/crm-mapping';

const messages: Record<string, string> = {
  'sign-in-required': 'Sign in again before changing this.',
  'owner-required': 'Only the owner can change this.',
  'origin-refused': 'This request was refused. Open the console at its configured address.',
  'unavailable-before-send': 'The server could not be reached. Nothing was changed. Try again.',
  'outcome-unknown': 'The result is not certain. The page is checking what was kept; the buttons stay off until it knows.',
  'request-refused': 'The change was refused.',
};
const NONE = '';

/** What the agents use while nothing has been saved: the names an installation had before the owner could choose.
 *  Shown as the starting point, only where the CRM really has that field, so saving one choice keeps the rest. */
function startingChoices(fields: readonly CrmField[]): FieldMapping {
  const find = (object: CrmField['object'], name: string) => fields.find(f => f.object === object && f.name === name);
  const out: FieldMapping = {};
  if (find('company', 'orgNumber')) out.orgNumber = 'orgNumber';
  if (find('person', 'doNotContact')) { out.doNotContact = 'doNotContact'; if (find('person', 'doNotContactReason')) out.doNotContactReason = 'doNotContactReason'; }
  const state = find('person', 'commState');
  if (state) out.outreachState = { field: 'commState', values: Object.fromEntries(OUTREACH_STATES.filter(([k]) => (state.options ?? []).some(o => o.value === k)).map(([k]) => [k, k])) };
  if (find('deal', 'brand')) out.pipelines = { field: 'brand', tracks: {} };
  return out;
}

function Pick({ label, value, options, onChange, disabled, hint }: { label: string; value: string | undefined; options: { value: string; label: string }[]; onChange(v: string): void; disabled: boolean; hint?: string }) {
  // A saved value the CRM no longer offers stays visible, so the owner sees what is off.
  const known = !value || options.some(o => o.value === value);
  return <Field label={label} {...(hint ? { hint } : {})}>
    <Select aria-label={label} value={value ?? NONE} disabled={disabled} onChange={e => onChange(e.target.value)}>
      <option value={NONE}>Not used</option>
      {!known && <option value={value}>{value} (gone from the CRM)</option>}
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </Select>
  </Field>;
}

/** The owner's CRM field choices: which CRM field holds what, how outreach states map, and how pipelines work.
 *  Fields are read live from the CRM. Saving restarts the agents that use the CRM; the keeper checks every choice again. */
export function CrmMapping({ connectorId, connector, onStatus }: { connectorId: string; connector: ConnectorStatus; onStatus(next: ConnectorStatus): void }) {
  const saved = connector.mapping, settling = connector.state === 'restarting';
  // A restart that was put back still has a working connection (the previous setting), so the fields stay readable.
  const connected = connector.state === 'connected' || connector.state === 'put-back' || settling;
  const [fields, setFields] = useState<CrmField[] | null>(null);
  const [edited, setDraft] = useState<FieldMapping | null>(null);
  const [unsure, setUnsure] = useState(false);
  const [current, setCurrent] = useState<FieldMapping | null | undefined>(saved);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [failed, setFailed] = useState(false), [loadError, setLoadError] = useState(false);

  async function post(body: object) {
    const result = await fetch('/api/connectors', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { ok: result.ok, json: await result.json().catch(() => ({})) } as { ok: boolean; json: { ok?: boolean; code?: string; message?: string; fields?: unknown[]; connectors?: unknown[] } };
  }
  async function load() {
    setLoadError(false);
    try {
      const { ok, json } = await post({ operation: 'fields', id: connectorId });
      const parsed = (json.fields ?? []).map(f => crmFieldSchema.safeParse(f));
      if (!ok || json.ok !== true || parsed.some(p => !p.success)) { setLoadError(true); setMessage(json.message ?? ''); return; }
      setFields(parsed.flatMap(p => p.success ? [p.data] : []));
    } catch { setLoadError(true); }
  }
  // Once a restart settles (including a roll-back), show what the keeper actually kept, not the choices that were sent.
  useEffect(() => { if (!settling) { setCurrent(saved); setDraft(null); } /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [settling, JSON.stringify(saved ?? null)]);
  // While the keeper restarts the agents, look again until it settles; the buttons stay off until then.
  useEffect(() => {
    if (!settling) return;
    const timer = setInterval(() => { void post({ operation: 'status' }).then(({ json }) => {
      const mine = (json.connectors ?? []).map(c => connectorStatusSchema.safeParse(c)).find(c => c.success && c.data.id === connector.id);
      if (mine?.success) { onStatus(mine.data); if (mine.data.state !== 'restarting') { setFailed(mine.data.state === 'put-back' || mine.data.state === 'not-working'); setMessage(mine.data.note ?? (mine.data.state === 'connected' ? 'Saved. The agents are running with these choices.' : '')); } }
    }).catch(() => undefined); }, 3000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settling]);
  // After a save whose result is not certain, read the keeper's state before allowing another write.
  useEffect(() => {
    if (!unsure) return;
    let stopped = false;
    const check = () => void post({ operation: 'status' }).then(({ json }) => {
      const mine = (json.connectors ?? []).map(c => connectorStatusSchema.safeParse(c)).find(c => c.success && c.data.id === connector.id);
      if (stopped || !mine?.success) return;
      onStatus(mine.data); setUnsure(false); setFailed(false);
      setMessage(mine.data.state === 'restarting' ? 'The agents that use the CRM are restarting; this page shows the result when they are back.' : 'Checked: the choices shown are what the keeper has.');
    }).catch(() => undefined);
    check();
    const timer = setInterval(check, 3000);
    return () => { stopped = true; clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unsure]);
  useEffect(() => { if (connected && !settling) void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [connected, settling]);

  async function send(next: FieldMapping, done: string) {
    if (busy) return; setBusy(true); setMessage('');
    try {
      const { ok, json } = await post({ operation: 'mapping', id: connectorId, mapping: next });
      if (!ok || json.ok !== true) {
        setFailed(true); setMessage(json.message ?? messages[json.code ?? ''] ?? messages['outcome-unknown']!);
        if (!json.code || json.code === 'outcome-unknown') setUnsure(true);
        return;
      }
      const mine = (json.connectors ?? []).map(c => connectorStatusSchema.safeParse(c)).find(c => c.success && c.data.id === connector.id);
      // The save is accepted, but the keeper applies it in the background. Wait for the final state before showing it as kept.
      onStatus(mine?.success ? mine.data : { ...connector, state: 'restarting' });
      setFailed(false); setMessage(done);
    } catch { setFailed(true); setMessage(messages['outcome-unknown']!); setUnsure(true); }
    finally { setBusy(false); }
  }

  if (!connected) return <Notice tone="info">Connect the CRM above, then choose which of its fields Lares uses.</Notice>;
  if (loadError) return <Notice tone="needs-you">The CRM's fields could not be read. Check that it is reachable, then <Button type="button" variant="outline" onClick={() => void load()}>try again</Button>.</Notice>;
  if (!fields) return <p className="lares-muted">Reading the CRM's fields…</p>;

  const opts = (object: CrmField['object'], kind: string) => fields.filter(f => f.object === object && f.kind.toUpperCase() === kind).map(f => ({ value: f.name, label: f.label || f.name }));
  const disabled = busy || settling || unsure;
  const draft = edited ?? saved ?? startingChoices(fields);
  const set = (patch: Partial<FieldMapping>) => setDraft({ ...draft, ...patch });
  const problems = mappingProblems(current, fields);
  const out = draft.outreachState, pipes = draft.pipelines;
  const outOptions = (fields.find(f => f.object === 'person' && f.name === out?.field)?.options ?? []);
  const splitOptions = (fields.find(f => f.object === 'deal' && f.name === pipes?.field)?.options ?? []);
  const stages = (fields.find(f => f.object === 'deal' && f.name === 'stage')?.options ?? []);
  const choicesFor = (self: string) => (value: string) => outOptions.filter(o => o.value === value || !Object.entries(out?.values ?? {}).some(([k, v]) => k !== self && v === o.value));
  return <Card role="region" aria-labelledby="crm-fields">
    <CardHeader>
      <CardTitle id="crm-fields" role="heading" aria-level={2}>Fields and pipelines</CardTitle>
      <CardDescription>Which of the CRM's fields Lares reads and writes. Saving restarts the agents that use the CRM. A field left as Not used switches that feature off. Only the owner can change this.</CardDescription>
    </CardHeader>
    <CardContent className="lares-stack">
      {!saved && <Notice tone="info">No choices are saved yet. The agents use their starting choices, shown below where the CRM has those fields. Saving replaces them with exactly what is shown.</Notice>}
      {problems.length > 0 && <Notice tone="needs-you"><ul>{problems.map(p => <li key={p}>{p}</li>)}</ul></Notice>}
      <Pick label="Organisation number field (on companies)" value={draft.orgNumber} options={opts('company', 'TEXT')} disabled={disabled} onChange={v => set({ orgNumber: v || undefined })} />
      <Pick label="Do not contact field (on people)" value={draft.doNotContact} options={opts('person', 'BOOLEAN')} disabled={disabled} onChange={v => set({ doNotContact: v || undefined, ...(v ? {} : { doNotContactReason: undefined }) })} />
      {draft.doNotContact && <Pick label="Reason field (optional)" value={draft.doNotContactReason} options={opts('person', 'TEXT')} disabled={disabled} onChange={v => set({ doNotContactReason: v || undefined })} />}
      <Pick label="Outreach state field (on people)" value={out?.field} options={opts('person', 'SELECT')} disabled={disabled}
        onChange={v => set({ outreachState: v ? { field: v, values: v === out?.field ? out.values : {} } : undefined })} />
      {out && <FieldGroup legend="Which CRM value means each state" disabled={disabled}>
        {OUTREACH_STATES.map(([state, words]) => <Pick key={state} label={words} value={out.values[state]} disabled={disabled}
          options={choicesFor(state)(out.values[state] ?? '').map(o => ({ value: o.value, label: o.label || o.value }))}
          onChange={v => set({ outreachState: { field: out.field, values: Object.fromEntries([...Object.entries(out.values).filter(([k]) => k !== state), ...(v ? [[state, v]] : [])]) } })} />)}
      </FieldGroup>}
      {connectorId === 'crm' && <>
        <Pick label="Deal field that splits pipelines" value={pipes?.field} options={opts('deal', 'SELECT').filter(o => o.value !== 'stage')} disabled={disabled}
          hint="Each option of this field is one pipeline."
          onChange={v => set({ pipelines: v ? { field: v, tracks: v === pipes?.field ? pipes.tracks : {} } : undefined })} />
        {pipes && splitOptions.map(o => {
          const t = pipes.tracks[o.value] ?? {};
          const edit = (patch: Partial<typeof t>) => set({ pipelines: { field: pipes.field, tracks: { ...pipes.tracks, [o.value]: { ...t, ...patch } } } });
          return <FieldGroup key={o.value} legend={`Pipeline ${o.label || o.value}`} disabled={disabled}>
            <Field label={`What ${o.label || o.value} is for`} hint="One line that explains this pipeline to the agent.">
              <Input type="text" autoComplete="off" maxLength={300} value={t.purpose ?? ''} onChange={e => edit({ purpose: e.target.value })} />
            </Field>
            <Pick label={`Won stage of ${o.label || o.value}`} value={t.won} options={stages.map(s => ({ value: s.value, label: s.label || s.value }))} disabled={disabled} onChange={v => edit({ won: v || undefined })} />
            <Pick label={`Lost stage of ${o.label || o.value}`} value={t.lost} options={stages.map(s => ({ value: s.value, label: s.label || s.value }))} disabled={disabled} onChange={v => edit({ lost: v || undefined })} />
          </FieldGroup>;
        })}
        {pipes && Object.keys(pipes.tracks).filter(k => !splitOptions.some(o => o.value === k)).map(k =>
          <FieldGroup key={k} legend={`Pipeline ${k} (gone from the CRM)`} disabled={disabled}>
            <Button type="button" variant="outline" disabled={disabled} onClick={() => set({ pipelines: { field: pipes.field, tracks: Object.fromEntries(Object.entries(pipes.tracks).filter(([name]) => name !== k)) } })}>{`Remove pipeline ${k}`}</Button>
          </FieldGroup>)}
      </>}
      <div className="lares-actions">
        <Button type="button" disabled={disabled} onClick={() => void send(tidyMapping(draft), 'Accepted. The agents that use the CRM are restarting; this page shows the result when they are back.')}>Save choices</Button>
        <Button type="button" variant="outline" disabled={disabled || (current ? Object.keys(current).length === 0 : Object.keys(startingChoices(fields)).length === 0)} onClick={() => void send({}, 'Cleared: every feature that needs a field is off. The agents that use the CRM are restarting; this page shows the result when they are back.')}>Clear all choices</Button>
      </div>
      {message && <Notice tone={failed ? 'error' : 'success'}>{message}</Notice>}
    </CardContent>
  </Card>;
}
