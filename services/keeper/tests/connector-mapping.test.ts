import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ConnectorField } from '../lib/connectors.js';
import { ConnectorSettings, type ConnectorDeps } from '../lib/connector-settings.js';
import { mappingProblem } from '../lib/field-mapping.js';

const FIELDS: ConnectorField[] = [
  { object: 'company', name: 'orgNumber', label: 'Org', kind: 'TEXT' },
  { object: 'company', name: 'registry', label: 'Registry', kind: 'TEXT' },
  { object: 'person', name: 'doNotContact', label: 'DNC', kind: 'BOOLEAN' },
  { object: 'person', name: 'doNotContactReason', label: 'Why', kind: 'TEXT' },
  { object: 'deal', name: 'segment', label: 'Segment', kind: 'SELECT', options: [{ value: 'ONE', label: 'One' }, { value: 'TWO', label: 'Two' }] },
  { object: 'deal', name: 'stage', label: 'Stage', kind: 'SELECT', options: [{ value: 'NEW', label: 'New' }, { value: 'WON', label: 'Won' }, { value: 'LOST', label: 'Lost' }] },
  { object: 'person', name: 'stage', label: 'Stage', kind: 'SELECT', options: [{ value: 'Mailed', label: 'Mailed' }, { value: 'Warm', label: 'Warm' }] },
];
const CHOSEN = { orgNumber: 'registry', doNotContact: 'doNotContact', outreachState: { field: 'stage', values: { EMAIL_SENT: 'Mailed' } } };

let dir: string, stateDir: string, secrets: string, calls: string[], failRestart: boolean;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'conn-map-')); stateDir = join(dir, 'state'); secrets = join(dir, 'secrets'); calls = []; failRestart = false;
  mkdirSync(stateDir, { recursive: true }); mkdirSync(secrets, { recursive: true }); writeFileSync(join(secrets, 'crm-key'), 'good\n'); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function make(over: Partial<ConnectorDeps> = {}) {
  return new ConnectorSettings({
    stateDir, secretsDir: secrets, startingAddress: () => 'https://crm.example.com', resolve: async () => '192.168.1.20',
    newKeyFile: { uid: process.getuid!(), gid: process.getgid!(), mode: 0o600 },
    withCheckRoute: async (_t, run) => run(), reseal: async () => { calls.push('reseal'); },
    restartConsumers: async () => { calls.push('restart'); const failed = failRestart ? ['agent'] : []; failRestart = false; return { failed }; },
    check: async () => 'ok', listFields: async () => FIELDS, log: () => undefined, ...over });
}

describe('the owner\'s CRM field choices', () => {
  it('returns the connected CRM\'s real fields, with select options, by the Check route', async () => {
    const opened: string[] = [];
    const s = make({ withCheckRoute: async (t, run) => { opened.push(t.host); return run(); } });
    const fields = await s.fields('crm');
    expect(fields.find(f => f.object === 'person' && f.name === 'stage')?.options).toHaveLength(2);
    expect(opened).toEqual(['crm.example.com']);
  });
  it('refuses to read fields it cannot read, with a plain message', async () => {
    const s = make({ listFields: async () => null });
    await expect(s.fields('crm')).rejects.toThrow(/Could not read the fields/);
  });
  it('saves a choice, restarts the agents, and keeps it with the entry; status shows it', async () => {
    const s = make();
    expect(s.status().find(r => r.id === 'crm')?.mapping).toBeNull();
    await s.setMapping('crm', CHOSEN, 'Ada');
    expect(await s.settled('crm')).toBe('ok');
    expect(s.saved('crm')?.mapping).toEqual(CHOSEN);
    expect(s.saved('crm')?.address?.address).toBe('https://crm.example.com');
    expect(calls).toEqual(['reseal', 'restart']);
    expect(s.status().find(r => r.id === 'crm')?.mapping).toEqual(CHOSEN);
  });
  it('refuses a field the CRM does not have, and an option it does not offer, changing nothing', async () => {
    const s = make();
    await expect(s.setMapping('crm', { orgNumber: 'nope' }, 'Ada')).rejects.toThrow(/no field called "nope"/);
    await expect(s.setMapping('crm', { outreachState: { field: 'stage', values: { BOUNCED: 'Gone' } } }, 'Ada')).rejects.toThrow(/not one of the options/);
    expect(s.saved('crm')).toBeUndefined();
    expect(calls).toEqual([]);
  });
  it('saves the pipeline field with a purpose, won and lost stage, and checks each against the live pipelines and stages', async () => {
    const s = make();
    const pipelines = { field: 'segment', tracks: { ONE: { purpose: 'New customers', won: 'WON', lost: 'LOST' }, TWO: {} } };
    await s.setMapping('crm', { pipelines }, 'Ada');
    expect(await s.settled('crm')).toBe('ok');
    expect(s.saved('crm')?.mapping).toEqual({ pipelines });
    const bad = (p: object) => s.setMapping('crm', { pipelines: p as never }, 'Ada');
    await expect(bad({ field: 'nope', tracks: {} })).rejects.toThrow(/no field called "nope" on deals/);
    await expect(bad({ field: 'segment', tracks: { THREE: {} } })).rejects.toThrow(/"THREE" is not one of the options/);
    await expect(bad({ field: 'segment', tracks: { ONE: { won: 'GONE' } } })).rejects.toThrow(/"GONE" \(won, for "ONE"\) is not a stage/);
    await expect(bad({ field: 'segment', tracks: { ONE: { won: 'WON', lost: 'WON' } } })).rejects.toThrow(/same stage/);
    await expect(bad({ field: 'stage', tracks: { NEW: {} } })).rejects.toThrow(/stage cannot also split pipelines/);
    expect(s.saved('crm')?.mapping).toEqual({ pipelines });
  });
  it('returns the live pipelines and stages the owner picks from (the deal fields with their options)', async () => {
    const fields = await make().fields('crm');
    expect(fields.find(f => f.object === 'deal' && f.name === 'segment')?.options?.map(o => o.value)).toEqual(['ONE', 'TWO']);
    expect(fields.find(f => f.object === 'deal' && f.name === 'stage')?.options?.map(o => o.value)).toEqual(['NEW', 'WON', 'LOST']);
  });
  it('puts the previous choice back when the agents do not come up', async () => {
    const s = make();
    await s.setMapping('crm', CHOSEN, 'Ada'); await s.settled('crm');
    failRestart = true;
    await s.setMapping('crm', { orgNumber: 'orgNumber' }, 'Ada');
    expect(await s.settled('crm')).toBe('put-back');
    expect(s.saved('crm')?.mapping).toEqual(CHOSEN);
  });
  it('keeps the choices when only the key changes, and clears them on a successful switch of address', async () => {
    const s = make();
    await s.setMapping('crm', CHOSEN, 'Ada'); await s.settled('crm');
    await s.save('crm', { address: 'https://crm.example.com/', key: 'good', choice: 'twenty' }, 'Ada'); await s.settled('crm');
    expect(s.saved('crm')?.mapping).toEqual(CHOSEN);
    await s.save('crm', { address: 'https://other.example.com', choice: 'twenty' }, 'Ada');
    expect(await s.settled('crm')).toBe('ok');
    expect(s.saved('crm')?.mapping).toEqual({});
  });
  it('keeps the choices when a switch fails', async () => {
    const s = make();
    await s.setMapping('crm', CHOSEN, 'Ada'); await s.settled('crm');
    failRestart = true;
    await s.save('crm', { address: 'https://other.example.com', choice: 'twenty' }, 'Ada');
    expect(await s.settled('crm')).toBe('put-back');
    expect(s.saved('crm')?.mapping).toEqual(CHOSEN);
    expect(s.saved('crm')?.address?.address).toBe('https://crm.example.com');
  });
  it('a first save with the starting address leaves the starting values in force (no choice stored)', async () => {
    const s = make();
    await s.save('crm', { address: 'https://crm.example.com', key: 'good', choice: 'twenty' }, 'Ada'); await s.settled('crm');
    expect(s.saved('crm')?.mapping).toBeUndefined();
  });
  it('a service with no fields to choose refuses', async () => {
    await expect(make().setMapping('readability', {}, 'Ada')).rejects.toThrow(/no fields/);
  });
  it('names each problem in plain words', () => {
    expect(mappingProblem({ doNotContactReason: 'doNotContactReason' }, FIELDS)).toMatch(/choose the do-not-contact field too/);
    expect(mappingProblem({ orgNumber: 'orgNumber' }, FIELDS)).toBeUndefined();
    expect(mappingProblem({ doNotContact: 'orgNumber' }, FIELDS)).toMatch(/no field called/);
    expect(mappingProblem({ doNotContact: 'doNotContactReason' }, FIELDS)).toMatch(/must be a yes\/no field/);
    expect(mappingProblem({ orgNumber: 'orgNumber', outreachState: { field: 'doNotContactReason', values: {} } }, FIELDS)).toMatch(/must be a choice-list field/);
    expect(mappingProblem({ outreachState: { field: 'stage', values: { EMAIL_SENT: 'Nope' } } }, FIELDS)).toMatch(/not one of the options/);
    expect(mappingProblem({ outreachState: { field: 'stage', values: { EMAIL_SENT: 'Mailed', REPLIED_POSITIVE: 'Mailed' } } }, [{ object: 'person', name: 'stage', label: 'S', kind: 'SELECT', options: [{ value: 'Mailed', label: 'Mailed' }] }])).toMatch(/for both/);
    expect(mappingProblem({ outreachState: { field: 'stage', values: { EMAIL_SENT: 'Mailed' } } }, [{ object: 'person', name: 'stage', label: 'S', kind: 'SELECT' }])).toMatch(/not one of the options/);
  });
});
