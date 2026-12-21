// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CrmMapping } from '../components/CrmMapping';
import { mappingProblems, tidyMapping } from '../lib/crm-mapping';
import type { ConnectorStatus, CrmField, FieldMapping } from '../lib/connector-schema';
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const fields: CrmField[] = [
  { object: 'company', name: 'orgNumber', label: 'Org number', kind: 'TEXT' },
  { object: 'person', name: 'doNotContact', label: 'Do not contact', kind: 'BOOLEAN' },
  { object: 'person', name: 'commState', label: 'Comm state', kind: 'SELECT', options: [{ value: 'NEW', label: 'New' }, { value: 'SENT', label: 'Sent' }] },
  { object: 'deal', name: 'brand', label: 'Brand', kind: 'SELECT', options: [{ value: 'ALPHA', label: 'Alpha' }] },
  { object: 'deal', name: 'stage', label: 'Stage', kind: 'SELECT', options: [{ value: 'WON', label: 'Won' }, { value: 'LOST', label: 'Lost' }] },
];
const status = (state: ConnectorStatus['state'], mapping: FieldMapping | null = null): ConnectorStatus => ({ id: 'crm', label: 'CRM', state, address: 'https://crm.example', addressKind: 'public', hasKey: true, keyOnly: false, disconnectable: true, changedAt: null, changedBy: null, choice: 'twenty', choices: [], mapping });
function Host({ initial }: { initial: ConnectorStatus }) {
  const [s, setS] = React.useState(initial);
  return <CrmMapping connectorId="crm" connector={s} onStatus={setS} />;
}
const reply = (json: object, ok = true) => ({ ok, json: async () => json });

it('lists the CRM fields, saves a choice and says what is off', async () => {
  const post = vi.fn(async (_u: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    return body.operation === 'fields' ? reply({ ok: true, fields }) : reply({ ok: true, connectors: [status('connected', body.mapping)] });
  });
  vi.stubGlobal('fetch', post);
  const user = userEvent.setup();
  render(<Host initial={status('connected')} />);
  await user.selectOptions(await screen.findByLabelText('Organisation number field (on companies)'), 'orgNumber');
  await user.selectOptions(screen.getByLabelText('Deal field that splits pipelines'), 'brand');
  await user.selectOptions(screen.getByLabelText('Won stage of Alpha'), 'WON');
  await user.click(screen.getByRole('button', { name: 'Save choices' }));
  await waitFor(() => expect(screen.getByText(/Accepted\./)).toBeTruthy());
  const sent = JSON.parse(post.mock.calls.at(-1)![1].body);
  expect(sent).toMatchObject({ operation: 'mapping', id: 'crm', mapping: { orgNumber: 'orgNumber', pipelines: { field: 'brand', tracks: { ALPHA: { won: 'WON' } } } } });
  // The pipeline has no lost stage yet, and the page says so.
  expect(screen.getByText(/choose both its won stage and its lost stage/)).toBeTruthy();
});

it('shows the keeper refusal and the failure to read fields', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => reply({ ok: false, code: 'unavailable-before-send' }, false)));
  render(<Host initial={status('connected')} />);
  expect(await screen.findByText(/fields could not be read/)).toBeTruthy();
});

it('reports a saved field that has gone, and drops empty choices', () => {
  expect(mappingProblems({ orgNumber: 'gone', outreachState: { field: 'commState', values: { SENT_X: 'x' } as never } }, fields)).toEqual([
    'Organisation number: the CRM no longer has a field called "gone". Choose another.',
    'Outreach state: "x" is no longer an option of "commState" (SENT_X). Choose it again.']);
  expect(mappingProblems(null, fields)).toEqual([]);
  expect(tidyMapping({ doNotContactReason: 'r', pipelines: { field: 'brand', tracks: { A: { purpose: ' ' } } } })).toEqual({ pipelines: { field: 'brand', tracks: { A: {} } } });
});

it('keeps the buttons off while the agents restart, then shows the mapping the keeper kept after a roll-back', async () => {
  const kept: FieldMapping = { orgNumber: 'orgNumber' };
  const post = vi.fn(async (_u: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    if (body.operation === 'fields') return reply({ ok: true, fields });
    if (body.operation === 'mapping') return reply({ ok: true, connectors: [status('restarting', kept)] });
    return reply({ ok: true, connectors: [{ ...status('put-back', {}), note: 'The change did not work, so the previous setting was put back.' }] });
  });
  vi.stubGlobal('fetch', post);
  const user = userEvent.setup();
  render(<Host initial={status('connected')} />);
  await user.selectOptions(await screen.findByLabelText('Organisation number field (on companies)'), 'orgNumber');
  await user.click(screen.getByRole('button', { name: 'Save choices' }));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Save choices' }) as HTMLButtonElement).disabled).toBe(true));
  await waitFor(() => expect(screen.getByText(/put back/)).toBeTruthy(), { timeout: 6000 });
  await waitFor(() => expect((screen.getByLabelText('Organisation number field (on companies)') as HTMLSelectElement).value).toBe(''));
  expect((screen.getByRole('button', { name: 'Save choices' }) as HTMLButtonElement).disabled).toBe(false);
}, 10000);

it('starts from the effective starting choices when nothing is saved', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => reply({ ok: true, fields })));
  render(<Host initial={status('connected')} />);
  expect(((await screen.findByLabelText('Organisation number field (on companies)')) as HTMLSelectElement).value).toBe('orgNumber');
  expect((screen.getByLabelText('Do not contact field (on people)') as HTMLSelectElement).value).toBe('doNotContact');
  expect((screen.getByLabelText('Outreach state field (on people)') as HTMLSelectElement).value).toBe('commState');
});

it('reads the keeper state after an uncertain save before allowing another write', async () => {
  let reads = 0;
  vi.stubGlobal('fetch', vi.fn(async (_u: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    if (body.operation === 'fields') return reply({ ok: true, fields });
    if (body.operation === 'mapping') return reply({ ok: false, code: 'outcome-unknown' }, false);
    reads++; return reply({ ok: true, connectors: [status('connected', { orgNumber: 'orgNumber' })] });
  }));
  const user = userEvent.setup();
  render(<Host initial={status('connected', {})} />);
  await user.selectOptions(await screen.findByLabelText('Organisation number field (on companies)'), 'orgNumber');
  await user.click(screen.getByRole('button', { name: 'Save choices' }));
  await waitFor(() => expect(reads).toBeGreaterThan(0));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Save choices' }) as HTMLButtonElement).disabled).toBe(false));
  expect(screen.getByText(/Checked:/)).toBeTruthy();
});

it('lets the owner remove a pipeline whose CRM option is gone', async () => {
  vi.stubGlobal('fetch', vi.fn(async (_u: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    return body.operation === 'fields' ? reply({ ok: true, fields }) : reply({ ok: true, connectors: [status('connected', body.mapping)] });
  }));
  const user = userEvent.setup();
  render(<Host initial={status('connected', { pipelines: { field: 'brand', tracks: { ALPHA: { won: 'WON', lost: 'LOST' }, OLD: {} } } })} />);
  await user.click(await screen.findByRole('button', { name: 'Remove pipeline OLD' }));
  expect(screen.queryByRole('button', { name: 'Remove pipeline OLD' })).toBeNull();
  expect((screen.getByLabelText('Won stage of Alpha') as HTMLSelectElement).value).toBe('WON');
});

it('holds the connection form too while a mapping save restarts the agents', async () => {
  const { CrmConnection } = await import('../components/CrmConnection');
  vi.stubGlobal('fetch', vi.fn(async (_u: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    if (body.operation === 'fields') return reply({ ok: true, fields });
    return reply({ ok: true, connectors: [status('restarting', { orgNumber: 'orgNumber' })] });
  }));
  const user = userEvent.setup();
  render(<CrmConnection connector={status('connected')} privateNote="" connectorId="crm" />);
  expect(screen.queryByText('Restarting…')).toBeNull();
  await user.selectOptions(await screen.findByLabelText('Organisation number field (on companies)'), 'orgNumber');
  await user.click(screen.getByRole('button', { name: 'Save choices' }));
  await waitFor(() => expect(screen.getAllByText(/Restarting…/).length).toBeGreaterThan(0));
  expect(screen.queryByText('Connected.')).toBeNull();
});

it('lets the owner clear the starting choices before anything has been saved', async () => {
  const post = vi.fn(async (_u: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    return body.operation === 'fields' ? reply({ ok: true, fields }) : reply({ ok: true, connectors: [status('restarting', {})] });
  });
  vi.stubGlobal('fetch', post);
  const user = userEvent.setup();
  render(<Host initial={status('connected')} />);
  await screen.findByLabelText('Organisation number field (on companies)');
  const clear = screen.getByRole('button', { name: 'Clear all choices' }) as HTMLButtonElement;
  expect(clear.disabled).toBe(false);
  await user.click(clear);
  await waitFor(() => expect(JSON.parse(post.mock.calls.at(-1)![1].body)).toMatchObject({ operation: 'mapping', mapping: {} }));
});
