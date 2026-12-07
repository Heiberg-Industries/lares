// "Others may ask here" switched off: a stranger's mention starts nothing (no turn, no model call, no
// charge, no post). The check is the kit's, made at admission, before eve starts a turn.
import { afterEach, describe, expect, it, vi } from 'vitest';

const room = vi.hoisted(() => ({ open: true, asked: 0 }));
vi.mock('../src/door-channels.js', async (original) => ({
  ...(await original<typeof import('../src/door-channels.js')>()),
  interceptSlackClaim: async () => false,
}));
vi.mock('../src/model-purpose-client.js', () => ({
  modelPurposeRequest: async (op: string) => {
    if (op !== 'room.admit') throw new Error('unexpected');
    room.asked += 1;
    if (!room.open) throw new Error('refused');
    return { admitted: true };
  },
}));

import { slackDoor, SlackDoorSettings } from '../src/slack-door.js';
import { DOOR_MODEL_REFUSED, DOOR_MODEL_REFUSED_SENTENCE } from '../src/approval-reply-sentence.js';

const door = slackDoor({ role: 'example', postsApprovalReplyRefusal: true, claimsDoor: false } as unknown as SlackDoorSettings);
const mention = (userId: string) => ({
  text: 'hello', ts: '1700000000.000100', threadTs: '1700000000.000100', channelId: 'C0EXAMPLE',
  teamId: 'T0EXAMPLE', author: { userId, isBot: false }, attachments: [],
});
const ctx = { slack: { channelId: 'C0EXAMPLE', threadTs: '1700000000.000100' } } as never;

afterEach(() => { vi.unstubAllEnvs(); room.open = true; room.asked = 0; });

describe('a stranger mentions the agent in a room', () => {
  it('with the switch on, the mention is admitted', async () => {
    vi.stubEnv('LARES_MODEL_PURPOSE_RUNTIME_SOCKET', '/run/example.sock');
    vi.stubEnv('SLACK_ALLOWED_USER_IDS', 'U0EXAMPLEOWNER');
    const admitted = await door.slackDoorConfig.onAppMention!(ctx, mention('U0OTHER') as never);
    expect(admitted).not.toBeNull();
    expect(room.asked).toBe(1);
  });
  it('with the switch off, nothing starts', async () => {
    vi.stubEnv('LARES_MODEL_PURPOSE_RUNTIME_SOCKET', '/run/example.sock');
    vi.stubEnv('SLACK_ALLOWED_USER_IDS', 'U0EXAMPLEOWNER');
    room.open = false;
    expect(await door.slackDoorConfig.onAppMention!(ctx, mention('U0OTHER') as never)).toBeNull();
    expect(room.asked).toBe(1);
  });
  it('the allowed person is not asked about the switch', async () => {
    vi.stubEnv('LARES_MODEL_PURPOSE_RUNTIME_SOCKET', '/run/example.sock');
    vi.stubEnv('SLACK_ALLOWED_USER_IDS', 'U0EXAMPLEOWNER');
    vi.stubEnv('LARES_SLACK_PRINCIPAL', 'U0EXAMPLEOWNER');
    vi.stubEnv('LARES_SLACK_CLAIM_REVISION', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    room.open = false;
    expect(await door.slackDoorConfig.onAppMention!(ctx, mention('U0EXAMPLEOWNER') as never)).not.toBeNull();
    expect(room.asked).toBe(0);
  });
  it('an allowed person with no claim on the door is admitted in a room without asking Keeper', async () => {
    vi.stubEnv('LARES_MODEL_PURPOSE_RUNTIME_SOCKET', '/run/example.sock');
    vi.stubEnv('SLACK_ALLOWED_USER_IDS', 'U0EXAMPLEOWNER');
    room.open = false;
    expect(await door.slackDoorConfig.onAppMention!(ctx, mention('U0EXAMPLEOWNER') as never)).not.toBeNull();
    expect(room.asked).toBe(0);
  });
  it('a stranger whose identity cannot be fully built (no team id) is refused, and Keeper is not asked', async () => {
    vi.stubEnv('LARES_MODEL_PURPOSE_RUNTIME_SOCKET', '/run/example.sock');
    vi.stubEnv('SLACK_ALLOWED_USER_IDS', 'U0EXAMPLEOWNER');
    const noTeam = { ...mention('U0OTHER'), teamId: undefined };
    expect(await door.slackDoorConfig.onAppMention!(ctx, noTeam as never)).toBeNull();
    expect(room.asked).toBe(0);
  });
  it('a refused model permission for such a turn is never posted', async () => {
    const posted: string[] = []; const next = vi.fn(async () => {});
    vi.stubEnv('LARES_AGENT_NAME', 'example-agent');
    vi.stubEnv('LARES_AGENT_INCARNATION', '123e4567-e89b-42d3-a456-426614174000');
    vi.stubEnv('LARES_MODEL_PURPOSE_RUNTIME_SOCKET', '/run/example.sock');
    vi.stubEnv('LARES_SLACK_PRINCIPAL', 'U0EXAMPLEOWNER');
    vi.stubEnv('LARES_SLACK_CLAIM_REVISION', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    const session = { id: 'a', auth: { current: { authenticator: 'slack-webhook', issuer: 'slack:T0EXAMPLE', principalId: 'slack:T0EXAMPLE:U0OTHER', principalType: 'user',
      attributes: { author_type: 'user', channel_id: 'C0EXAMPLE', team_id: 'T0EXAMPLE', thread_ts: '1.1', user_id: 'U0OTHER' } } } };
    (session.auth as { initiator?: unknown }).initiator = session.auth.current;
    vi.stubEnv('SLACK_ALLOWED_USER_IDS', 'U0EXAMPLEOWNER');
    await door.onTurnSettled({ data: { outcome: 'failed', turnId: 't', error: { message: DOOR_MODEL_REFUSED } } },
      { channel: { thread: { post: async (m: string) => { posted.push(m); } } }, session } as never, next);
    expect(posted).not.toContain(DOOR_MODEL_REFUSED_SENTENCE);
    expect(posted).toEqual([]);
    expect(next).not.toHaveBeenCalled();
  });
});
