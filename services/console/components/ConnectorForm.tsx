'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Field, Notice } from '@lares/ui/patterns';
import { Button } from '@lares/ui/primitives/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lares/ui/primitives/card';
import { Input } from '@lares/ui/primitives/input';
import { Select } from '@lares/ui/primitives/select';
import { checkAnswer, connectorStatusSchema, type ConnectorStatus } from '../lib/connector-schema';

const messages: Record<string, string> = {
  'sign-in-required': 'Sign in again before changing this.',
  'owner-required': 'Only the owner can change a connection.',
  'origin-refused': 'This request was refused. Open the console at its configured address.',
  'invalid-request': 'That was not accepted. Check the address and the key.',
  'unavailable-before-send': 'The server could not be reached. Nothing was changed. Try again.',
  'outcome-unknown': 'The result is not certain. Reload this page to see the current setting.',
  'request-refused': 'The change was refused.',
};
const STATE_TEXT: Record<ConnectorStatus['state'], string> = {
  connected: 'Connected.', 'not-connected': 'Not connected.', restarting: 'Restarting…',
  'put-back': 'The change did not work, so the previous setting was put back.',
  'not-working': 'Not working. The previous setting could not be put back.',
};
const ENTER_KEY = 'Enter the new key.';
const when = (iso: string) => iso.slice(0, 10);

/** One form for every connector: Address, Key, Check, Save. Save stays greyed until Check passes with exactly what is in the
 *  form. A saved key is never shown again; there is only Replace and Disconnect. Only the owner is shown this form. */
export function ConnectorForm({ connector, initial, privateNote, onStatus, live }: { connector: ConnectorStatus; initial: ConnectorStatus; privateNote: string; onStatus?: (next: ConnectorStatus) => void; live?: ConnectorStatus }) {
  const [status, setStatus] = useState(initial);
  // A state shared with a sibling card (the CRM page) flows back in, so a restart that card starts holds this form too.
  useEffect(() => { if (live) setStatus(live); }, [live]);
  const [address, setAddress] = useState(initial.address ?? '');
  // The service on offer (the CRM row: which CRM). Only the choices the engine has an adapter for are listed.
  const [choice, setChoice] = useState(initial.choice ?? initial.choices[0]?.id ?? '');
  const [checked, setChecked] = useState<string | null>(null);
  const [isPrivate, setIsPrivate] = useState(initial.addressKind === 'private');
  const [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [failed, setFailed] = useState(false);
  const [replacing, setReplacing] = useState(!initial.hasKey);
  const field = useRef<HTMLInputElement>(null);
  // In replace mode with a key already saved, an empty field is not a replacement: say so rather than quietly keeping the old key.
  const needsNewKey = (key: string) => status.hasKey && replacing && !key;
  const keyOnly = status.keyOnly;
  const stamp = (key: string) => JSON.stringify([address.trim(), key, choice]);

  async function post(body: object) {
    const result = await fetch('/api/connectors', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { ok: result.ok, json: await result.json().catch(() => ({})) } as { ok: boolean; json: { ok?: boolean; code?: string; message?: string; check?: unknown; connectors?: unknown[] } };
  }
  function refresh(json: { connectors?: unknown[] }) {
    const mine = (json.connectors ?? []).map(c => connectorStatusSchema.safeParse(c)).find(c => c.success && c.data.id === connector.id);
    if (mine?.success) { setStatus(mine.data); onStatus?.(mine.data); return mine.data; }
    return null;
  }
  // While the keeper restarts the agents the row reads "Restarting…"; look again until it settles.
  useEffect(() => {
    if (status.state !== 'restarting') return;
    const timer = setInterval(() => { void post({ operation: 'status' }).then(({ json }) => { const next = refresh(json); if (next && next.state !== 'restarting') { setFailed(next.state !== 'connected' && next.state !== 'not-connected'); setMessage(next.note ?? ''); } }).catch(() => undefined); }, 3000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.state]);

  async function check() {
    if (busy) return; setBusy(true); setMessage(''); setChecked(null);
    try {
      const key = field.current?.value ?? '';
      if (needsNewKey(key)) { setFailed(true); setMessage(ENTER_KEY); return; }
      const { ok, json } = await post({ operation: 'check', id: connector.id, ...(keyOnly ? {} : { address: address.trim() }), ...(key ? { key } : {}), ...(choice ? { choice } : {}) });
      const answer = checkAnswer.safeParse(json.check);
      if (!ok || !answer.success) { setFailed(true); setMessage(json.message ?? messages[json.code ?? ''] ?? messages['outcome-unknown']!); return; }
      setIsPrivate(answer.data.private === true); setFailed(answer.data.result !== 'ok'); setMessage(answer.data.message);
      if (answer.data.result === 'ok') setChecked(stamp(key));
    } catch { setFailed(true); setMessage(messages['outcome-unknown']!); }
    finally { setBusy(false); }
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    const key = field.current?.value ?? '';
    if (busy) return;
    if (needsNewKey(key)) { setFailed(true); setMessage(ENTER_KEY); return; }
    if (checked !== stamp(key)) return; setBusy(true); setMessage('');
    try {
      const { ok, json } = await post({ operation: 'save', id: connector.id, ...(keyOnly ? {} : { address: address.trim() }), ...(key ? { key } : {}), ...(choice ? { choice } : {}) });
      if (!ok || json.ok !== true) { setFailed(true); setMessage(json.message ?? messages[json.code ?? ''] ?? messages['outcome-unknown']!); return; }
      if (field.current) field.current.value = '';
      setChecked(null); setReplacing(false); setFailed(false); setMessage('');
      if (!refresh(json)) { const next = { ...status, state: 'restarting' as const }; setStatus(next); onStatus?.(next); }
    } catch { setFailed(true); setMessage(messages['outcome-unknown']!); }
    finally { setBusy(false); }
  }
  async function disconnect() {
    if (busy) return; setBusy(true); setMessage('');
    try {
      const { ok, json } = await post({ operation: 'disconnect', id: connector.id });
      if (!ok || json.ok !== true) { setFailed(true); setMessage(json.message ?? messages[json.code ?? ''] ?? messages['outcome-unknown']!); return; }
      setAddress(''); setChecked(null); setReplacing(true); setFailed(false); refresh(json);
    } catch { setFailed(true); setMessage(messages['outcome-unknown']!); }
    finally { setBusy(false); }
  }
  const restarting = status.state === 'restarting';
  return <Card role="region" aria-labelledby={`connector-${connector.id}`}>
    <CardHeader>
      <CardTitle id={`connector-${connector.id}`} role="heading" aria-level={2}>Connection</CardTitle>
      <CardDescription>{keyOnly ? `The ${connector.label} key. Check tests it with ${connector.label}'s list of models; no data of yours is sent.` : `The address and key of the ${connector.label} service. Check tests them with one harmless call.`} Save is available once the check passes. Only the owner can change this.</CardDescription>
    </CardHeader>
    <CardContent className="lares-stack">
      <p>{STATE_TEXT[status.state]}{status.changedAt && status.changedBy ? ` Last changed ${when(status.changedAt)} by ${status.changedBy}.` : ''}</p>
      <form onSubmit={save} className="lares-stack" autoComplete="off">
        {status.choices.length > 0 && <Field label="Which one">
          <Select value={choice} onChange={e => { setChoice(e.target.value); setChecked(null); }} disabled={busy || restarting}>
            {status.choices.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}
          </Select>
        </Field>}
        {!keyOnly && <Field label="Address">
          <Input value={address} onChange={e => { setAddress(e.target.value); setChecked(null); }} disabled={busy || restarting} maxLength={200} inputMode="url" />
        </Field>}
        {isPrivate && <Notice tone="info">{privateNote}</Notice>}
        {status.hasKey && !replacing
          ? <p>A key is saved and is never shown again. <Button type="button" variant="outline" disabled={busy || restarting} onClick={() => { setReplacing(true); setChecked(null); }}>Replace key</Button></p>
          : <Field label={status.hasKey ? 'New key' : 'Key'}>
              <Input ref={field} type="password" autoComplete="new-password" maxLength={4096} disabled={busy || restarting} onChange={() => setChecked(null)} />
            </Field>}
        {status.hasKey && replacing && <p><Button type="button" variant="outline" disabled={busy || restarting} onClick={() => { setReplacing(false); setChecked(null); setMessage(''); setFailed(false); }}>Keep saved key</Button></p>}
        <div className="lares-actions">
          <Button type="button" variant="outline" disabled={busy || restarting || (!keyOnly && !address.trim()) || (keyOnly && status.hasKey && !replacing)} onClick={() => void check()}>Check</Button>
          <Button type="submit" disabled={busy || restarting || checked !== stamp(field.current?.value ?? '')}>Save</Button>
          {(keyOnly ? status.hasKey : status.address) && status.disconnectable && <Button type="button" variant="destructive" disabled={busy || restarting} onClick={() => void disconnect()}>{keyOnly ? 'Remove key' : 'Disconnect'}</Button>}
        </div>
      </form>
      {message && <Notice tone={failed ? 'error' : 'success'}>{message}</Notice>}
      {!message && status.note && <Notice tone="error">{status.note}</Notice>}
    </CardContent>
  </Card>;
}
