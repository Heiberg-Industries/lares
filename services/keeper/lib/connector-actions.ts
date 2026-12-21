import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { KeeperRefusedError, registerAction, type ActionContext } from './actions.js';
import { CONNECTORS, HELPER_CONNECTORS } from './connectors.js';
import type { VendorKeys } from './vendor-keys.js';
import { mappingSchema } from './field-mapping.js';
import { PRIVATE_NOTE, type ConnectorOutcome, type ConnectorSettings } from './connector-settings.js';

const RESULT: Record<ConnectorOutcome, string> = {
  ok: 'connector change held',
  'put-back': 'connector change did not work; the previous setting was put back',
  'not-working': 'connector change did not work and the previous setting could not be put back; the connector is not working',
  'repair-failed': 'repair of a not-working connector did not work; it stays not working and the agents that use it are stopped',
};

const sessionToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const id = z.enum([...CONNECTORS, ...HELPER_CONNECTORS].map(c => c.id) as [string, ...string[]]);
const isVendor = (value: string) => HELPER_CONNECTORS.some(c => c.id === value);
const address = z.string().min(1).max(200).optional();
const key = z.string().min(1).max(4096);
const choice = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** The signed-in person behind a console session token, or undefined. */
export async function sessionMember(pool: Pool, token: string): Promise<{ id: string; display_name: string; org_role: string } | undefined> {
  try {
    return (await pool.query(`SELECT u.id,u.display_name,u.org_role FROM member_sessions s JOIN users u ON u.id=s.member_id
      WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()`, [sha256(token)])).rows[0] as { id: string; display_name: string; org_role: string } | undefined;
  } catch { return undefined; }
}

/** The designated owner's display name for this session, or a refusal with `refusal` as its words. */
export async function requireDesignatedOwner(pool: Pool, designatedOwnerId: string | undefined, token: string, refusal: string): Promise<string> {
  const row = await sessionMember(pool, token);
  if (!designatedOwnerId || !row || row.id !== designatedOwnerId || row.org_role !== 'owner') throw new KeeperRefusedError(refusal);
  return row.display_name.slice(0, 200);
}

/** The console's way to set a connector's address and key. Owner only on every action that changes or tests
 * anything: the same check as the console's, repeated here. Anyone signed in may read the status. */
export function registerConnectorActions(options: { pool: Pool; settings: ConnectorSettings; vendors?: VendorKeys; designatedOwnerId?: string }): void {
  const { pool, settings, vendors, designatedOwnerId } = options;
  const vendorRows = () => vendors?.status() ?? [];
  const needVendors = (value: string) => { if (!vendors) throw new KeeperRefusedError('Changing this key from the console is not set up on this server.'); return vendors; };
  const needAddress = (value: string | undefined): string => { if (!value) throw new KeeperRefusedError('Enter the address.'); return value; };
  const member = (token: string) => sessionMember(pool, token);
  const requireOwner = (token: string) => requireDesignatedOwner(pool, designatedOwnerId, token, 'Only the designated owner can change a connection.');
  /** A save or disconnect is accepted at once and applied in the background (ADR-0033 item 17), so the action's
   * own audit row only says it was accepted. How it ended is written to the owner's action trail when it settles,
   * naming the accepted attempt: the trail never says a change held when it was put back or left not working. */
  function recordResult(ctx: ActionContext, action: string, id: string, fields: string) {
    void settings.settled(id)
      .then(outcome => outcome && ctx.audit({ action: `${action}.result`, actor: ctx.actor,
        input: { id, fields, ...(ctx.operationId ? { accepted: ctx.operationId } : {}) },
        outcome: outcome === 'ok' ? 'ok' : 'failed', detail: RESULT[outcome] }))
      .catch(() => console.error(`keeper: how the connector ${id} change ended could not be written to the action trail; the keeper log has it`));
  }
  registerAction({
    name: 'connector.status', input: z.strictObject({ sessionToken }), secretFields: ['sessionToken'],
    run: async ({ sessionToken: token }) => {
      if (!(await member(token))) throw new KeeperRefusedError('Sign in again.');
      return { connectors: [...await settings.statusChecked(), ...vendorRows()], privateNote: PRIVATE_NOTE };
    },
    successDetail: () => 'connector status read',
  });
  registerAction({
    name: 'connector.check', input: z.strictObject({ sessionToken, id, address, key: key.optional(), choice: choice.optional() }), secretFields: ['sessionToken', 'key'],
    run: async input => {
      await requireOwner(input.sessionToken);
      if (isVendor(input.id)) return needVendors(input.id).check(input.id, input.key ?? '');
      return settings.check(input.id, { address: needAddress(input.address), ...(input.key ? { key: input.key } : {}), ...(input.choice ? { choice: input.choice } : {}) });
    },
    successDetail: () => 'connector checked',
  });
  registerAction({
    name: 'connector.save', input: z.strictObject({ sessionToken, id, address, key: key.optional(), choice: choice.optional() }), secretFields: ['sessionToken', 'key'],
    run: async (input, ctx) => {
      const who = await requireOwner(input.sessionToken);
      if (isVendor(input.id)) {
        const accepted = needVendors(input.id).save(input.id, input.key ?? '', who);
        void vendors!.settled(input.id).then(outcome => outcome && ctx.audit({ action: 'connector.save.result', actor: ctx.actor,
          input: { id: input.id, fields: 'key', ...(ctx.operationId ? { accepted: ctx.operationId } : {}) },
          outcome: outcome.state === 'done' ? 'ok' : 'failed', detail: outcome.state === 'done' ? RESULT.ok : outcome.state === 'refused' ? 'connector change refused; nothing was changed' : RESULT['put-back'] }))
          .catch(() => console.error(`keeper: how the connector ${input.id} change ended could not be written to the action trail; the keeper log has it`));
        return accepted;
      }
      const accepted = await settings.save(input.id, { address: needAddress(input.address), ...(input.key ? { key: input.key } : {}), ...(input.choice ? { choice: input.choice } : {}) }, who);
      // Which fields changed, never a value.
      recordResult(ctx, 'connector.save', input.id, input.key ? 'address+key' : 'address');
      return accepted;
    },
    successDetail: () => 'connector change accepted from the console; how it ended follows as connector.save.result',
  });
  registerAction({
    name: 'connector.fields', input: z.strictObject({ sessionToken, id }), secretFields: ['sessionToken'],
    run: async input => { await requireOwner(input.sessionToken); return { fields: await settings.fields(input.id) }; },
    successDetail: () => 'connector fields read',
  });
  registerAction({
    name: 'connector.mapping.save', input: z.strictObject({ sessionToken, id, mapping: mappingSchema }), secretFields: ['sessionToken'],
    run: async (input, ctx) => {
      const who = await requireOwner(input.sessionToken);
      const accepted = await settings.setMapping(input.id, input.mapping, who);
      // Which choices were made, never a value.
      recordResult(ctx, 'connector.mapping.save', input.id, Object.keys(input.mapping).sort().join('+') || 'none');
      return accepted;
    },
    successDetail: () => 'connector field choices accepted from the console; how it ended follows as connector.mapping.save.result',
  });
  registerAction({
    name: 'connector.disconnect', input: z.strictObject({ sessionToken, id }), secretFields: ['sessionToken'],
    run: async (input, ctx) => {
      const who = await requireOwner(input.sessionToken);
      if (isVendor(input.id)) {
        const accepted = needVendors(input.id).remove(input.id, who);
        void vendors!.settled(input.id).then(outcome => outcome && ctx.audit({ action: 'connector.disconnect.result', actor: ctx.actor,
          input: { id: input.id, fields: 'disconnect', ...(ctx.operationId ? { accepted: ctx.operationId } : {}) },
          outcome: outcome.state === 'done' ? 'ok' : 'failed', detail: outcome.state === 'done' ? RESULT.ok : outcome.state === 'refused' ? 'connector removal refused; nothing was changed' : RESULT['not-working'] }))
          .catch(() => console.error(`keeper: how the connector ${input.id} change ended could not be written to the action trail; the keeper log has it`));
        return accepted;
      }
      const accepted = await settings.disconnect(input.id, who);
      recordResult(ctx, 'connector.disconnect', input.id, 'disconnect');
      return accepted;
    },
    successDetail: () => 'connector disconnect accepted from the console; how it ended follows as connector.disconnect.result',
  });
}
