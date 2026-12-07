import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { doorPlaceOf, parseOutsideWirePlace, placeKind, roomPlaceOf } from '../src/outside-place.js';

const REVISION = '6d1c0000-0000-4000-8000-000000000001';
const person = 'U0PERSON';
const slack = (user: string, channel: string) => ({ authenticator: 'slack-webhook', principalType: 'user', attributes: { user_id: user, channel_id: channel, author_type: 'user', team_id: 'T0WORK' } });
const ctx = (current: unknown, initiator: unknown = current) => ({ session: { id: 's1', auth: { current, initiator } } });

beforeEach(() => {
  vi.stubEnv('LARES_AGENT_NAME', 'helper');
  vi.stubEnv('LARES_AGENT_INCARNATION', '11111111-1111-4111-8111-111111111111');
  vi.stubEnv('LARES_SLACK_PRINCIPAL', person);
  vi.stubEnv('LARES_SLACK_CLAIM_REVISION', REVISION);
});
afterEach(() => vi.unstubAllEnvs());

describe('the place of an outside request', () => {
  it('names a private chat, a room with the claimed person and a room with someone else', () => {
    expect(doorPlaceOf(ctx(slack(person, 'D0DIRECT')))).toEqual({ kind: 'private-door-chat', door: 'slack', principal: person, claimRevision: REVISION });
    expect(doorPlaceOf(ctx(slack(person, 'C0ROOM')))).toEqual({ kind: 'room-claimed', door: 'slack', room: 'C0ROOM', principal: person, claimRevision: REVISION });
    expect(doorPlaceOf(ctx(slack('U0OTHER', 'C0ROOM')))).toEqual({ kind: 'room-other', door: 'slack', workspace: 'T0WORK', room: 'C0ROOM', speaker: 'U0OTHER' });
  });
  it('names nothing for someone else in a room whose verified workspace is not known', () => {
    const noTeam = { authenticator: 'slack-webhook', principalType: 'user', attributes: { user_id: 'U0OTHER', channel_id: 'C0ROOM', author_type: 'user' } };
    expect(doorPlaceOf(ctx(noTeam))).toBeUndefined();
  });
  it('names nothing for someone else in a private chat, a door with no room id, an unknown door or an unmanaged runtime', () => {
    expect(doorPlaceOf(ctx(slack('U0OTHER', 'D0DIRECT')))).toBeUndefined();
    expect(roomPlaceOf(ctx({ authenticator: 'telegram-webhook', principalType: 'user', attributes: { user_id: person, chat_type: 'group' } }))).toBeUndefined();
    expect(roomPlaceOf(ctx({ authenticator: 'carrier-pigeon', principalType: 'user', attributes: { user_id: person, channel_id: 'C0ROOM' } }))).toBeUndefined();
    expect(roomPlaceOf(ctx({ authenticator: 'lares-console' }))).toBeUndefined();
    expect(roomPlaceOf(ctx(slack(person, 'C0ROOM')).session && { session: { auth: { current: null } } })).toBeUndefined();
    vi.unstubAllEnvs();
    expect(roomPlaceOf(ctx(slack(person, 'C0ROOM')))).toBeUndefined();
  });
  it('a speaker with no verified id is no place (a bot, a missing user)', () => {
    expect(roomPlaceOf(ctx({ ...slack(person, 'C0ROOM'), attributes: { user_id: person, channel_id: 'C0ROOM', author_type: 'bot' } }))).toBeUndefined();
  });
  it('is parsed strictly, and maps to the placement rule\'s own names', () => {
    const room = { kind: 'room-claimed', door: 'slack', room: 'C0ROOM', principal: person, claimRevision: REVISION };
    expect(parseOutsideWirePlace(room)).toEqual(room);
    expect(placeKind(parseOutsideWirePlace(room)!)).toBe('room-claimed');
    expect(placeKind(parseOutsideWirePlace({ kind: 'web-chat' })!)).toBe('web-chat');
    for (const bad of [undefined, null, 'room', {}, { kind: 'web-chat', door: 'slack' }, { ...room, extra: 1 }, { ...room, room: undefined }, { ...room, door: 'x' },
      { kind: 'room-other', door: 'slack', room: 'C0ROOM', speaker: 'U0OTHER' }, { kind: 'room-other', door: 'slack', workspace: 'T0WORK', room: 'C0ROOM' }, { kind: 'room-other', door: 'slack', workspace: 'T0WORK', room: 'C0ROOM', speaker: 'a b' }, { kind: 'private-door-chat', door: 'slack', principal: person }])
      expect(parseOutsideWirePlace(bad)).toBeUndefined();
  });
});
