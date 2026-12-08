/**
 * WHERE AN OUTSIDE REQUEST IS ASKED, once, for the runtime and Keeper (ADR-0037 section 4).
 *
 * Every request the role makes to Keeper about an outside tool (`outside.tools`, the run without a card,
 * `outside.approve`, `outside.execute`) carries exactly one place. The agent NAMES the place; it never names
 * the member (Keeper takes the member from its own configuration) and never says what is allowed there
 * (Keeper checks the place against the tool's level and the owner's switch for the room).
 *
 *  - `web-chat`: the console's verified session (the request also carries the session's own binding);
 *  - `private-door-chat`: the claimed person in a private chat on a door;
 *  - `room-claimed`: the claimed person in a shared room;
 *  - `room-other`: someone else in a shared room; `workspace` and `speaker` are the platform's workspace id and their platform id, for the audit only.
 *
 * Door-neutral: which authenticators are doors, who their sender is and which attribute names a room is the
 * door table (`door-kinds.ts`); whether a chat is private is `chatKindOf` (`shared-room.ts`).
 */
import { isKnownDoor, doorRowOf, type DoorAuth } from './door-kinds.js';
import { chatKindOf } from './shared-room.js';
import { doorVaultRoute } from './door-vault-turn.js';
import { managedIdentity } from './door-authority.js';
import { DOOR_CLAIM_REVISION, DOOR_PRINCIPAL } from './door-claim.js';
import type { OutsidePlace } from './outside-tools.js';

const ROOM_ID = /^[^\s,;\x00-\x1f\x7f]{1,256}$/;
const SPEAKER_ID = /^[^\s,;\x00-\x1f\x7f]{1,256}$/;

export type OutsideWirePlace =
  | Readonly<{ kind: 'web-chat' }>
  | Readonly<{ kind: 'private-door-chat'; door: string; principal: string; claimRevision: string }>
  | Readonly<{ kind: 'room-claimed'; door: string; room: string; principal: string; claimRevision: string }>
  | Readonly<{ kind: 'room-other'; door: string; workspace: string; room: string; speaker: string }>;

/** The placement rule's name for a wire place. */
export function placeKind(place: OutsideWirePlace): OutsidePlace {
  return place.kind === 'web-chat' ? 'web-chat' : place.kind === 'private-door-chat' ? 'private-door-chat' : place.kind === 'room-claimed' ? 'room-claimed' : 'room-other';
}

/** Whether the place is a shared room (the claimed person or not). */
export function isRoomPlace(place: OutsideWirePlace): place is Extract<OutsideWirePlace, { kind: 'room-claimed' | 'room-other' }> {
  return place.kind === 'room-claimed' || place.kind === 'room-other';
}

const KEYS: Readonly<Record<OutsideWirePlace['kind'], string>> = {
  'web-chat': 'kind', 'private-door-chat': 'claimRevision,door,kind,principal', 'room-claimed': 'claimRevision,door,kind,principal,room',
  'room-other': 'door,kind,room,speaker,workspace',
};

/** Keeper's side: the one shape a request may carry, or nothing. Strict: an extra or a missing key is no place. */
export function parseOutsideWirePlace(value: unknown): OutsideWirePlace | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const p = value as Record<string, unknown>;
  const kind = p.kind;
  if (typeof kind !== 'string' || !Object.hasOwn(KEYS, kind) || Object.keys(p).sort().join(',') !== KEYS[kind as OutsideWirePlace['kind']]) return undefined;
  if (kind === 'web-chat') return Object.freeze({ kind });
  if (!isKnownDoor(p.door)) return undefined;
  const door = p.door as string;
  if (kind === 'room-other') {
    return typeof p.room === 'string' && ROOM_ID.test(p.room) && typeof p.speaker === 'string' && SPEAKER_ID.test(p.speaker) &&
      typeof p.workspace === 'string' && SPEAKER_ID.test(p.workspace)
      ? Object.freeze({ kind, door, workspace: p.workspace, room: p.room, speaker: p.speaker }) : undefined;
  }
  if (typeof p.principal !== 'string' || !DOOR_PRINCIPAL.test(p.principal) || typeof p.claimRevision !== 'string' || !DOOR_CLAIM_REVISION.test(p.claimRevision)) return undefined;
  if (kind === 'private-door-chat') return Object.freeze({ kind, door, principal: p.principal, claimRevision: p.claimRevision });
  return typeof p.room === 'string' && ROOM_ID.test(p.room) ? Object.freeze({ kind: 'room-claimed' as const, door, room: p.room, principal: p.principal, claimRevision: p.claimRevision }) : undefined;
}

type Ctx = { session?: { auth?: { current?: unknown } | null } };

/** The room place of this conversation's CURRENT speaker on a door, or nothing (not a door, a private chat, no room id,
 *  an unmanaged runtime). The claimed person is the one whose verified sender is this runtime's applied claim. Never throws. */
export function roomPlaceOf(ctx: unknown): OutsideWirePlace | undefined {
  try {
    if (!managedIdentity(process.env)) return undefined;
    const current = (ctx as Ctx | undefined)?.session?.auth?.current as DoorAuth | null | undefined;
    const row = doorRowOf(current);
    if (!row || chatKindOf(current as never) !== 'shared-room') return undefined;
    const room = row.room(current as DoorAuth), speaker = row.speaker(current as DoorAuth);
    if (typeof room !== 'string' || !ROOM_ID.test(room) || typeof speaker !== 'string' || !SPEAKER_ID.test(speaker)) return undefined;
    const kind = row.door.toUpperCase(), principal = process.env[`LARES_${kind}_PRINCIPAL`], revision = process.env[`LARES_${kind}_CLAIM_REVISION`];
    if (principal && revision && principal === speaker && DOOR_PRINCIPAL.test(principal) && DOOR_CLAIM_REVISION.test(revision)) {
      return Object.freeze({ kind: 'room-claimed' as const, door: row.door, room, principal, claimRevision: revision });
    }
    const workspace = row.workspace(current as DoorAuth);
    if (typeof workspace !== 'string' || !SPEAKER_ID.test(workspace)) return undefined; // no verified workspace: no place, fail closed
    return Object.freeze({ kind: 'room-other' as const, door: row.door, workspace, room, speaker });
  } catch { return undefined; }
}

/** The door place of this conversation for outside tools: a private chat of the claimed person, or a shared room. */
export function doorPlaceOf(ctx: unknown): OutsideWirePlace | undefined {
  const route = doorVaultRoute(ctx);
  if (route) return Object.freeze({ kind: 'private-door-chat' as const, door: route.door, principal: route.principal, claimRevision: route.claimRevision });
  return roomPlaceOf(ctx);
}
