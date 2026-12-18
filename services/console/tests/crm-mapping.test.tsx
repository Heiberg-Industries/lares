// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CrmMapping } from '../components/CrmMapping';
import { mappingProblems, tidyMapping } from '../lib/crm-mapping';
import type { CrmField } from '../lib/connector-schema';
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const fields: CrmField[] = [
  { object: 'company', name: 'orgNumber', label: 'Org number', kind: 'TEXT' },
  { object: 'person', name: 'doNotContact', label: 'Do not contact', kind: 'BOOLEAN' },
  { object: 'person', name: 'commState', label: 'Comm state', kind: 'SELECT', options: [{ value: 'NEW', label: 'New' }, { value: 'SENT', label: 'Sent' }] },
  { object: 'deal', name: 'brand', label: 'Brand', kind: 'SELECT', options: [{ value: 'ALPHA', label: 'Alpha' }] },
  { object: 'deal', name: 'stage', label: 'Stage', kind: 'SELECT', options: [{ value: 'WON', label: 'Won' }, { value: 'LOST', label: 'Lost' }] },
];
const reply = (json: object, ok = true) => ({ ok, json: async () => json });

it('lists the CRM fields, saves a choice and says what is off', async () => {
  const post = vi.fn(async (_u: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    return body.operation === 'fields' ? reply({ ok: true, fields }) : reply({ ok: true, connectors: [{ id: 'crm', mapping: body.mapping }] });
  });
  vi.stubGlobal('fetch', post);
  const user = userEvent.setup();
  render(<CrmMapping connectorId="crm" saved={null} connected settling={false} />);
  await user.selectOptions(await screen.findByLabelText('Organisation number field (on companies)'), 'orgNumber');
  await user.selectOptions(screen.getByLabelText('Deal field that splits pipelines'), 'brand');
  await user.selectOptions(screen.getByLabelText('Won stage of Alpha'), 'WON');
  await user.click(screen.getByRole('button', { name: 'Save choices' }));
  await waitFor(() => expect(screen.getByText(/Saved\./)).toBeTruthy());
  const sent = JSON.parse(post.mock.calls.at(-1)![1].body);
  expect(sent).toMatchObject({ operation: 'mapping', id: 'crm', mapping: { orgNumber: 'orgNumber', pipelines: { field: 'brand', tracks: { ALPHA: { won: 'WON' } } } } });
  // The pipeline has no lost stage yet, and the page says so.
  expect(screen.getByText(/choose both its won stage and its lost stage/)).toBeTruthy();
});

it('shows the keeper refusal and the failure to read fields', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => reply({ ok: false, code: 'unavailable-before-send' }, false)));
  render(<CrmMapping connectorId="crm" saved={null} connected settling={false} />);
  expect(await screen.findByText(/fields could not be read/)).toBeTruthy();
});

it('reports a saved field that has gone, and drops empty choices', () => {
  expect(mappingProblems({ orgNumber: 'gone', outreachState: { field: 'commState', values: { SENT_X: 'x' } as never } }, fields)).toEqual([
    'Organisation number: the CRM no longer has a field called "gone". Choose another.',
    'Outreach state: "x" is no longer an option of "commState" (SENT_X). Choose it again.']);
  expect(mappingProblems(null, fields)).toEqual([]);
  expect(tidyMapping({ doNotContactReason: 'r', pipelines: { field: 'brand', tracks: { A: { purpose: ' ' } } } })).toEqual({ pipelines: { field: 'brand', tracks: { A: {} } } });
});
