/**
 * LIVE probe: what Slack says about a mention of the agent from a person who is NOT on the allow-list,
 * in a shared channel. The admission rule (`room-admission.ts`) and the stored person key read exactly these
 * fields of the verified event: the author (a person, not a bot), whether the app is mentioned, the channel
 * id, the user id and the workspace (team) id. A fixture is what we believe Slack does; this is what it does.
 *
 * RUN BY HAND, never in CI. It posts one message in a TEST channel the app was invited to, as a second,
 * non-allowed person, so it needs that person's USER token, and it deletes the message again.
 *
 *   SLACK_BOT_TOKEN_FILE=<file with xoxb-...> SLACK_SECOND_USER_TOKEN_FILE=<file with xoxp-... of a second person>
 *   SLACK_ROOM_PROBE_CHANNEL=<C...> node packages/agent-kit/tests/live/slack-room-mention.live.mts
 *
 * Reads: `auth.test` (bot user id and workspace id), `chat.postMessage` as the second person with an
 * `<@bot>` mention, `conversations.history` for that message (author, text, mention), `conversations.info`
 * (channel kind and, when permitted, its name), then `chat.delete`. Prints step names, ok or Slack's error
 * code, and the booleans the rule reads. Never prints a token, message text or any id.
 * LAST RUN: not yet run. Record the SUMMARY line here when the owner has run it.
 */
import { readFileSync } from 'node:fs';

const need = (n: string) => { const v = process.env[n]; if (!v) { console.error(`set ${n}`); process.exit(2); } return v; };
const read = (n: string) => readFileSync(need(n), 'utf8').trim();
const bot = read('SLACK_BOT_TOKEN_FILE'), second = read('SLACK_SECOND_USER_TOKEN_FILE'), channel = need('SLACK_ROOM_PROBE_CHANNEL');

async function call(token: string, method: string, body: Record<string, unknown>) {
  const res = await fetch(`https://slack.com/api/${method}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(body) });
  return (await res.json()) as Record<string, any>;
}

const results: Record<string, unknown> = {};
const auth = await call(bot, 'auth.test', {});
results['auth.test'] = auth.ok ? 'ok' : auth.error;
const post = await call(second, 'chat.postMessage', { channel, text: `<@${auth.user_id}> probe (will be deleted)` });
results['chat.postMessage (second person)'] = post.ok ? 'ok' : post.error;
if (post.ok) {
  const hist = await call(bot, 'conversations.history', { channel, latest: post.ts, inclusive: true, limit: 1 });
  const m = hist.messages?.[0];
  results['conversations.history'] = hist.ok ? 'ok' : hist.error;
  results['event fields'] = {
    authorIsPerson: !!m && !m.bot_id && m.subtype === undefined,
    authorIsNotTheBot: !!m && m.user !== auth.user_id,
    mentionsTheBot: typeof m?.text === 'string' && m.text.includes(`<@${auth.user_id}>`),
    hasWorkspaceId: typeof auth.team_id === 'string' && auth.team_id !== '',
    channelIdLooksShared: /^[CG]/.test(channel),
  };
  const del = await call(second, 'chat.delete', { channel, ts: post.ts });
  results['chat.delete'] = del.ok ? 'ok' : del.error;
}
const info = await call(bot, 'conversations.info', { channel });
results['conversations.info'] = info.ok ? { ok: true, hasName: typeof info.channel?.name === 'string', isPrivate: !!info.channel?.is_private } : info.error;
console.log('SUMMARY ' + JSON.stringify({ probe: 'slack-room-mention', results }));
