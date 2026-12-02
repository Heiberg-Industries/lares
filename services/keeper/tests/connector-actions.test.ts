import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetActions, runAction } from '../lib/actions.js';
import { registerConnectorActions } from '../lib/connector-actions.js';

const token = 'A'.repeat(43);
const audit = async () => undefined;
function setup(member: { id: string; display_name: string; org_role: string } | undefined) {
  resetActions();
  const settings = { status: vi.fn(() => []), check: vi.fn(async () => ({ result: 'ok', message: 'The check passed.' })),
    save: vi.fn(async () => ({ state: 'restarting', private: false })), disconnect: vi.fn(async () => ({ state: 'restarting' })) };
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
});
