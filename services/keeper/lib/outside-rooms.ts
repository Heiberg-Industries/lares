/**
 * ROOMS AS PLACES FOR OUTSIDE TOOLS (ADR-0037 sections 2 and 3).
 *
 * Keeper keeps one row per agent, door and room in `outside_rooms`: the platform's own room id, a display name
 * when known, first and last seen, and the owner's switch "Others may ask here" (on by default). This file holds
 * the three things that touch it, and nothing else does:
 *  - {@link requireOutsidePlace}: the one check beside `requireDoorClaim` that every outside request passes;
 *  - {@link recordRoomSeen}: Keeper's own "seen" write, once the claimed person is confirmed in the room;
 *  - the console actions `outside.room.list` and `outside.room.set`: only the installation's designated owner,
 *    from a signed-in console session, can write the switch; each change is an audit record of the action trail.
 *
 * Anything Keeper cannot confirm is a refusal. The agent names the place; the member is Keeper's own configuration.
 */
import type { Pool } from 'pg';
import { z } from 'zod';
import { requireDoorClaim } from '@lares/agent-kit/door-claim';
import type { SourceDatabase } from '@lares/agent-kit/console-source-transaction';
import { currentSession } from '@lares/agent-kit/member-store';
import { outsidePlacement, type OutsideLevel } from '@lares/agent-kit/outside-tools';
import { isRoomPlace, placeKind, type OutsideWirePlace } from '@lares/agent-kit/outside-place';
import { KeeperRefusedError, registerAction } from './actions.js';

type Db = { query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> };

/** The payer is still an active owner of an organisation (the owner rule a demoted owner fails). */
async function requireActiveOwner(db: Db, ownerId: string): Promise<void> {
  const row = await db.query("SELECT 1 FROM users WHERE id=$1 AND status='active' AND org_role='owner' AND org_id IS NOT NULL", [ownerId]);
  if (row.rows.length !== 1) throw new Error('outside');
}

/** Keeper's own "seen": creates the row on first contact (others may ask: on) and ages `last_seen_at`. The switch is never touched here. */
export async function recordRoomSeen(db: Db, agent: string, door: string, room: string): Promise<void> {
  await db.query(`INSERT INTO outside_rooms(agent,door,room_id) VALUES($1,$2,$3)
    ON CONFLICT (agent,door,room_id) DO UPDATE SET last_seen_at=clock_timestamp()`, [agent, door, room]);
}

/**
 * Where this request is asked, checked. Throws 'outside' for anything it cannot confirm:
 *  - web chat: nothing here (the caller checks the console session's own binding);
 *  - private door chat: the door claim (applied, and its payer is still an active owner);
 *  - room + claimed person: the door claim and the room's row (`seen` writes the row first, on a listing call only);
 *  - room + someone else: the room's row with "Others may ask" on, and the payer still an active owner.
 * `ownerId` is Keeper's own designated owner, never anything the agent said.
 */
export async function requireOutsidePlace(db: Db, p: { agent: string; place: OutsideWirePlace; ownerId: string; env: NodeJS.ProcessEnv; seen?: boolean }): Promise<void> {
  const { place } = p;
  if (place.kind === 'web-chat') return;
  if (place.kind === 'private-door-chat') { await requireDoorClaim(db as unknown as SourceDatabase, { door: place.door, principal: place.principal, claimRevision: place.claimRevision, memberId: p.ownerId }, p.env); return; }
  if (place.kind === 'room-claimed') {
    await requireDoorClaim(db as unknown as SourceDatabase, { door: place.door, principal: place.principal, claimRevision: place.claimRevision, memberId: p.ownerId }, p.env);
    if (p.seen) await recordRoomSeen(db, p.agent, place.door, place.room);
  } else {
    await requireActiveOwner(db, p.ownerId);
  }
  const row = await db.query('SELECT others_may_ask FROM outside_rooms WHERE agent=$1 AND door=$2 AND room_id=$3 FOR SHARE', [p.agent, place.door, place.room]);
  if (row.rows.length !== 1) throw new Error('outside');
  if (place.kind === 'room-other' && row.rows[0]!.others_may_ask !== true) throw new Error('outside');
}

/** The kit's one placement rule on the tool's level NOW. Throws 'trust' when the tool does not run there without a card
 *  (a Private lookup in any room, a tool that changes something, and the danger zone are all refused in a room). */
export function requirePlacementRuns(place: OutsideWirePlace, level: OutsideLevel, inDangerZone: boolean): void {
  if (outsidePlacement(placeKind(place), level, inDangerZone) !== 'runs') throw new Error('trust');
}
export { isRoomPlace };

function refused(message: string): never { throw new KeeperRefusedError(message); }
const NAME = /^[a-z][a-z0-9-]{1,30}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** `outside.room.list` and `outside.room.set`: the designated owner's console, nobody else. */
export function registerOutsideRoomActions(o: { pool: Pool; designatedOwnerId?: string }): void {
  async function ownerOf(token: string): Promise<string> {
    const member = await currentSession(o.pool, token);
    if (!member) refused('Sign in again to manage rooms.');
    const row = o.designatedOwnerId === member.id
      ? (await o.pool.query<{ status: string; org_role: string }>('SELECT status,org_role FROM users WHERE id=$1', [member.id])).rows[0] : undefined;
    if (!row || row.status !== 'active' || row.org_role !== 'owner') refused("Only the installation's owner can manage rooms.");
    return member.id;
  }
  registerAction({ name: 'outside.room.list', input: z.strictObject({ sessionToken: z.string().regex(TOKEN), name: z.string().regex(NAME) }), secretFields: ['sessionToken'],
    run: async (input) => {
      await ownerOf(input.sessionToken);
      const rows = await o.pool.query(`SELECT door,room_id,display_name,first_seen_at,last_seen_at,others_may_ask,others_set_by,others_set_at
        FROM outside_rooms WHERE agent=$1 ORDER BY last_seen_at DESC,door,room_id LIMIT 500`, [input.name]);
      return { name: input.name, rooms: rows.rows };
    } });
  registerAction({ name: 'outside.room.set', secretFields: ['sessionToken'],
    input: z.strictObject({ sessionToken: z.string().regex(TOKEN), name: z.string().regex(NAME), door: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
      room: z.string().regex(/^[^\s,;\x00-\x1f\x7f]{1,256}$/), othersMayAsk: z.boolean() }),
    successDetail: (result: { door: string; room: string; othersMayAsk: boolean; before: boolean }) => JSON.stringify({ door: result.door, room: result.room, before: result.before, othersMayAsk: result.othersMayAsk }),
    run: async (input) => {
      const owner = await ownerOf(input.sessionToken);
      const done = await o.pool.query(`UPDATE outside_rooms n SET others_may_ask=$4,others_set_by=$5,others_set_at=clock_timestamp()
        FROM (SELECT others_may_ask FROM outside_rooms WHERE agent=$1 AND door=$2 AND room_id=$3 FOR UPDATE) b
        WHERE n.agent=$1 AND n.door=$2 AND n.room_id=$3 RETURNING b.others_may_ask AS before`, [input.name, input.door, input.room, input.othersMayAsk, owner]);
      if (done.rows.length !== 1) refused('That room is not on the list for this agent.');
      return { door: input.door, room: input.room, othersMayAsk: input.othersMayAsk, before: done.rows[0]!.before as boolean };
    } });
}
