import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetActions, runAction } from '../lib/actions.js';
import { registerConnectorActions } from '../lib/connector-actions.js';

const token = 'A'.repeat(43);
const audit = async () => undefined;
function setup(member: { id: string; display_name: string; org_role: string } | undefined, outcome: string | undefined = 'ok') {
  resetActions();
  const settings = { statusChecked: vi.fn(async () => []), check: vi.fn(async () => ({ result: 'ok', message: 'The check passed.' })),
    save: vi.fn(async () => ({ state: 'restarting', private: false })), disconnect: vi.fn(async () => ({ state: 'restarting' })),
    settled: vi.fn(async () => outcome) };
  const pool = { query: vi.fn(async () => ({ rows: member ? [member] : [] })) };
  registerConnectorActions({ pool: pool as never, settings: settings as never, designatedOwnerId: 'owner-1' });
  return settings;
}
const ctx = { actor: 'console', audit };
beforeEach(() => resetActions());

describe('connector actions', () => {
  it('lets only the designated owner check, save or disconnect', async () => {
    const settings = setup({ id: 'admin-1', display_name: 'Admin', org_role: 'member' });
    await expect(runAction('connector.save', { sessionToken: token, id: 'readability', address: 'https://r.example.com', key: 'k' }, ctx)).rejects.toThrow(/owner/);
    await expect(runAction('connector.check', { sessionToken: token, id: 'readability', address: 'https://r.example.com' }, ctx)).rejects.toThrow(/owner/);
    await expect(runAction('connector.disconnect', { sessionToken: token, id: 'readability' }, ctx)).rejects.toThrow(/owner/);
    expect(settings.save).not.toHaveBeenCalled();
  });
  it('lets any signed-in person read the status', async () => {
    setup({ id: 'admin-1', display_name: 'Admin', org_role: 'member' });
    await expect(runAction('connector.status', { sessionToken: token }, ctx)).resolves.toMatchObject({ connectors: [] });
  });
  it('refuses the status when nobody is signed in', async () => {
    setup(undefined);
    await expect(runAction('connector.status', { sessionToken: token }, ctx)).rejects.toThrow();
  });
  it('saves as the owner, naming the owner and never the key in the audit', async () => {
    const settings = setup({ id: 'owner-1', display_name: 'Ada', org_role: 'owner' });
    const records: unknown[] = [];
    await runAction('connector.save', { sessionToken: token, id: 'readability', address: 'https://r.example.com', key: 'super-secret' }, { actor: 'console', audit: async r => { records.push(r); } });
    expect(settings.save).toHaveBeenCalledWith('readability', { address: 'https://r.example.com', key: 'super-secret' }, 'Ada');
    expect(JSON.stringify(records)).not.toContain('super-secret');
    expect(JSON.stringify(records)).not.toContain(token);
  });
  for (const [outcome, said] of [['put-back', /did not work; the previous setting was put back/], ['not-working', /could not be put back; the connector is not working/]] as const) {
    it(`writes a ${outcome} result to the action trail, naming the accepted save, and never says it was saved`, async () => {
      setup({ id: 'owner-1', display_name: 'Ada', org_role: 'owner' }, outcome);
      const records: Array<{ operationId?: string; action: string; outcome: string; detail?: string; input: unknown }> = [];
      await runAction('connector.save', { sessionToken: token, id: 'readability', address: 'https://r.example.com', key: 'super-secret' }, { actor: 'console', audit: async r => { records.push(r as never); } });
      await vi.waitFor(() => expect(records.some(r => r.action === 'connector.save.result')).toBe(true));
      const accepted = records.find(r => r.action === 'connector.save' && r.outcome === 'ok')!;
      expect(accepted.detail).toMatch(/accepted/);
      const result = records.find(r => r.action === 'connector.save.result')!;
      expect(result).toMatchObject({ outcome: 'failed', input: { id: 'readability', fields: 'address+key', accepted: accepted.operationId } });
      expect(result.detail).toMatch(said);
      expect(JSON.stringify(records)).not.toMatch(/connector saved/);
      expect(JSON.stringify(records)).not.toContain('super-secret');
    });
  }
  it('writes how a disconnect ended to the action trail', async () => {
    setup({ id: 'owner-1', display_name: 'Ada', org_role: 'owner' }, 'ok');
    const records: Array<{ action: string; outcome: string; detail?: string }> = [];
    await runAction('connector.disconnect', { sessionToken: token, id: 'readability' }, { actor: 'console', audit: async r => { records.push(r as never); } });
    await vi.waitFor(() => expect(records.find(r => r.action === 'connector.disconnect.result')).toMatchObject({ outcome: 'ok', detail: 'connector change held' }));
  });
});
