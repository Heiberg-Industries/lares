/**
 * THE DOOR TABLE: the one place that knows a chat door by name. No imports on purpose.
 *
 * Keyed by the authenticator eve stamps once it has checked the platform's signature or secret.
 * Each row gives the door's kind and its verified sender (ADR-0025 rule 5, item 1): the platform's
 * own user id, exactly as the door claim stored it, never eve's `principalId`. Whether a chat is
 * private is the other per-door row, in `shared-room.ts` (`chatKindOf`). A new door adds a row in
 * each and nothing else; a door with no row here is refused everywhere (fail closed).
 */
export type DoorKind = string;
export type DoorAuth = { authenticator?: unknown; principalType?: unknown; attributes?: Record<string, unknown> | null };

/** `workspace` is the platform's own id of the workspace the room is in (the same user id can exist in two Slack workspaces), or nothing.
 *  `room` is the platform's own id of the shared room the message came from, or nothing when this door does not
 *  say (then no room can be named and nothing is offered there: fail closed). A door's `room` is added only after a
 *  live probe shows which attribute eve really carries for it. */
export const DOORS: Readonly<Record<string, { readonly door: DoorKind; readonly sender: (a: DoorAuth) => unknown; readonly room: (a: DoorAuth) => unknown; readonly speaker: (a: DoorAuth) => unknown; readonly workspace: (a: DoorAuth) => unknown }>> = Object.freeze({
  'slack-webhook': { door: 'slack', sender: a => a.principalType === 'user' && a.attributes?.author_type === 'user' ? a.attributes.user_id : undefined,
    room: a => a.attributes?.channel_id, speaker: a => a.principalType === 'user' && a.attributes?.author_type === 'user' ? a.attributes.user_id : undefined,
    workspace: a => a.attributes?.team_id },
  'telegram-webhook': { door: 'telegram', sender: a => a.principalType === 'user' && a.attributes?.chat_type === 'private' ? a.attributes.user_id : undefined,
    room: () => undefined, speaker: () => undefined, workspace: () => undefined },
});

/** Whether this kind names a door in the table. */
export function isKnownDoor(kind: unknown): kind is DoorKind {
  return typeof kind === 'string' && Object.values(DOORS).some(row => row.door === kind);
}
/** The table row for an identity's authenticator, or nothing. */
export function doorRowOf(auth: unknown) {
  const authenticator = (auth as DoorAuth | null | undefined)?.authenticator;
  return typeof authenticator === 'string' && Object.hasOwn(DOORS, authenticator) ? DOORS[authenticator] : undefined;
}
/** The environment variables a door's applied claim reads. */
export function claimEnvNames(door: DoorKind): { principal: string; revision: string } {
  const kind = door.toUpperCase();
  return { principal: `LARES_${kind}_PRINCIPAL`, revision: `LARES_${kind}_CLAIM_REVISION` };
}
