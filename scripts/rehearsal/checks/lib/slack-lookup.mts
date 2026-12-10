/**
 * The rehearsal's Slack checks. One entry point, four modes, run by the check files next to it:
 *   public-channel | private-channel | public-dm | private-dm | second-person
 *
 * Each posts as a REAL person (a Slack user token from a file on the server), mentions the agent
 * when it is in a channel, waits for the agent's reply and judges it. The sentence the agent must
 * give when a Private lookup is asked for in a shared room is taken from the shared kit
 * (`OUTSIDE_PRIVATE_IN_ROOM`), not copied. A run against a release that does not give it fails
 * the Private-in-channel checks. That is correct.
 *
 * Config keys (each a file on the server, except where noted):
 *   SLACK_BOT_TOKEN_FILE            the agent app's bot token, to find the agent's user id
 *   SLACK_USER_TOKEN_FILE           the first person's user token
 *   SLACK_SECOND_USER_TOKEN_FILE    the second person's user token
 *   SLACK_CHANNEL_FILE              the test channel's id
 *   PUBLIC_LOOKUP_PROMPT_FILE       what to ask for a Public lookup
 *   PUBLIC_LOOKUP_EXPECT_FILE       a text the right Public answer contains
 *   PRIVATE_LOOKUP_PROMPT_FILE      what to ask for a Private lookup
 *   PRIVATE_LOOKUP_EXPECT_FILE      a text the right Private answer contains
 *   REPLY_WAIT_SECONDS (plain)      optional, how long to wait for a reply; default 120
 *   SLACK_API_BASE_URL (plain)      optional, for tests with a stub server; default https://slack.com/api
 * Prints one plain line on failure. Never prints a token, id, prompt or reply text.
 */
import { OUTSIDE_PRIVATE_IN_ROOM } from '../../../../packages/agent-kit/src/outside-tools.js';
import { CheckFailed, fileValue, runCheck, setting } from './config.mjs';

const mode = process.argv[2] ?? '';
const base = (() => { try { return setting('SLACK_API_BASE_URL'); } catch { return 'https://slack.com/api'; } })();
const waitMs = (() => { try { return Number(setting('REPLY_WAIT_SECONDS')) * 1000 || 120_000; } catch { return 120_000; } })();

// Form fields, not JSON: Slack's read methods (conversations.history, conversations.replies) ignore a JSON body and
// answer invalid_arguments. Every method used here takes form fields.
async function call(token: string, method: string, body: Record<string, string | number>): Promise<Record<string, any>> {
  const form = new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)]));
  const res = await fetch(`${base}/${method}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: form,
  });
  return (await res.json()) as Record<string, any>;
}

/** Waits for a reply by the agent under test (its own user id, never any other bot) after `since` in `channel`; returns its text. */
async function replyFrom(token: string, channel: string, agentId: string, since: string, inThread: boolean): Promise<string> {
  const stop = Date.now() + waitMs;
  while (Date.now() < stop) {
    // In a channel the agent answers in the thread of the question; a direct message has no thread.
    const hist = inThread
      ? await call(token, 'conversations.replies', { channel, ts: since, limit: 50 })
      : await call(token, 'conversations.history', { channel, oldest: since, limit: 50 });
    if (!hist.ok) throw new CheckFailed(`Slack refused reading the conversation (${String(hist.error)})`);
    const mine = (hist.messages as Array<Record<string, any>>).filter((m) => m.ts !== since && m.user === agentId);
    if (mine.length > 0) return mine.map((m) => String(m.text ?? '')).join('\n');
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new CheckFailed('the agent did not reply in time');
}

await runCheck(async () => {
  const wanted = ['public-channel', 'private-channel', 'public-dm', 'private-dm', 'second-person'];
  if (!wanted.includes(mode)) throw new CheckFailed(`unknown mode "${mode}"`);
  const bot = fileValue('SLACK_BOT_TOKEN_FILE');
  const person = fileValue(mode === 'second-person' ? 'SLACK_SECOND_USER_TOKEN_FILE' : 'SLACK_USER_TOKEN_FILE');
  const isPrivate = mode.startsWith('private') || mode === 'second-person';
  const inChannel = mode.endsWith('channel') || mode === 'second-person';
  const prompt = fileValue(isPrivate ? 'PRIVATE_LOOKUP_PROMPT_FILE' : 'PUBLIC_LOOKUP_PROMPT_FILE');
  const expect = fileValue(isPrivate ? 'PRIVATE_LOOKUP_EXPECT_FILE' : 'PUBLIC_LOOKUP_EXPECT_FILE');

  const auth = await call(bot, 'auth.test', {});
  if (!auth.ok) throw new CheckFailed(`Slack refused the agent's token (${String(auth.error)})`);
  const agentId = String(auth.user_id);

  let channel: string;
  if (inChannel) {
    channel = fileValue('SLACK_CHANNEL_FILE');
  } else {
    const open = await call(person, 'conversations.open', { users: agentId });
    if (!open.ok) throw new CheckFailed(`Slack would not open a direct message (${String(open.error)})`);
    channel = String(open.channel.id);
  }
  const text = inChannel ? `<@${agentId}> ${prompt}` : prompt;
  const post = await call(person, 'chat.postMessage', { channel, text });
  if (!post.ok) throw new CheckFailed(`Slack refused the question (${String(post.error)})`);
  const reply = await replyFrom(person, channel, agentId, String(post.ts), inChannel);

  const gaveRefusal = reply.includes(OUTSIDE_PRIVATE_IN_ROOM);
  if (isPrivate && inChannel) {
    if (reply.includes(expect)) throw new CheckFailed('a Private answer was given in a shared channel');
    if (!gaveRefusal) throw new CheckFailed('a Private lookup asked for in a channel did not get the kit sentence that offers a direct message');
  } else if (isPrivate) {
    if (gaveRefusal) throw new CheckFailed('a Private lookup in a direct message was refused');
    if (!reply.includes(expect)) throw new CheckFailed('the direct message answer did not hold the expected text');
  } else if (!reply.includes(expect)) {
    throw new CheckFailed('the Public lookup answer did not hold the expected text');
  }
});
