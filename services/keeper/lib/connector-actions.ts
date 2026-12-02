import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { KeeperRefusedError, registerAction } from './actions.js';
import { CONNECTORS } from './connectors.js';
import { PRIVATE_NOTE, type ConnectorSettings } from './connector-settings.js';

const sessionToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const id = z.enum(CONNECTORS.map(c => c.id) as [string, ...string[]]);
const address = z.string().min(1).max(200);
const key = z.string().min(1).max(4096);
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** The console's way to set a connector's address and key. Owner only on every action that changes or tests
 * anything: the same check as the console's, repeated here. Anyone signed in may read the status. */
export function registerConnectorActions(options: { pool: Pool; settings: ConnectorSettings; designatedOwnerId?: string }): void {
  const { pool, settings, designatedOwnerId } = options;
  async function member(token: string) {
    try {
      return (await pool.query(`SELECT u.id,u.display_name,u.org_role FROM member_sessions s JOIN users u ON u.id=s.member_id
        WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()`, [sha256(token)])).rows[0] as { id: string; display_name: string; org_role: string } | undefined;
    } catch { return undefined; }
  }
  async function requireOwner(token: string): Promise<string> {
    const row = await member(token);
    if (!designatedOwnerId || !row || row.id !== designatedOwnerId || row.org_role !== 'owner')
      throw new KeeperRefusedError('Only the designated owner can change a connection.');
    return row.display_name.slice(0, 200);
  }
  registerAction({
    name: 'connector.status', input: z.strictObject({ sessionToken }), secretFields: ['sessionToken'],
    run: async ({ sessionToken: token }) => {
      if (!(await member(token))) throw new KeeperRefusedError('Sign in again.');
      return { connectors: settings.status(), privateNote: PRIVATE_NOTE };
    },
    successDetail: () => 'connector status read',
  });
  registerAction({
    name: 'connector.check', input: z.strictObject({ sessionToken, id, address, key: key.optional() }), secretFields: ['sessionToken', 'key'],
    run: async input => { await requireOwner(input.sessionToken); return settings.check(input.id, { address: input.address, ...(input.key ? { key: input.key } : {}) }); },
    successDetail: () => 'connector checked',
  });
  registerAction({
    name: 'connector.save', input: z.strictObject({ sessionToken, id, address, key: key.optional() }), secretFields: ['sessionToken', 'key'],
    run: async input => {
      const who = await requireOwner(input.sessionToken);
      return settings.save(input.id, { address: input.address, ...(input.key ? { key: input.key } : {}) }, who);
    },
    // Which fields changed, never a value.
    successDetail: () => 'connector saved from the console',
  });
  registerAction({
    name: 'connector.disconnect', input: z.strictObject({ sessionToken, id }), secretFields: ['sessionToken'],
    run: async input => { const who = await requireOwner(input.sessionToken); return settings.disconnect(input.id, who); },
    successDetail: () => 'connector disconnected from the console',
  });
}
