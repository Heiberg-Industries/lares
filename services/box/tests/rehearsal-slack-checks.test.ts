import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OUTSIDE_PRIVATE_IN_ROOM } from '../../../packages/agent-kit/src/outside-tools.js';

// The rehearsal's Slack checks against a stub Slack on localhost: no network, no real token.
const checks = resolve(__dirname, '../../../scripts/rehearsal/checks');
let server: Server; let base = '';
let otherBotFirst = false;
let answer = (_text: string, _channel: string): string => '';
const posted: Array<{ channel: string; text: string; ts: string }> = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const method = req.url!.split('/').pop();
      const send = (o: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
      // Like Slack: the read methods take form fields only; a JSON body gets invalid_arguments.
      if (!String(req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')) return send({ ok: false, error: 'invalid_arguments' });
      const data = Object.fromEntries(new URLSearchParams(body));
      if (method === 'auth.test') return send({ ok: true, user_id: 'UAGENT' });
      if (method === 'conversations.open') return send({ ok: true, channel: { id: 'DTEST' } });
      if (method === 'chat.postMessage') {
        const ts = `${1000 + posted.length}.000`; posted.push({ channel: data.channel, text: data.text, ts });
        return send({ ok: true, ts });
      }
      if (method === 'conversations.history') {
        const last = posted[posted.length - 1]!;
        // Like Slack: a channel answer lives in the question's thread, not in the channel history.
        if (last.channel === 'C1') return send({ ok: true, messages: [] });
        return send({ ok: true, messages: [{ user: 'UAGENT', text: answer(last.text, last.channel), ts: '2000.000' }] });
      }
      if (method === 'conversations.replies') {
        const last = posted[posted.length - 1]!;
        return send({ ok: true, messages: [
          { user: 'UONE', text: last.text, ts: last.ts },
          ...(otherBotFirst ? [{ user: 'UOTHER', bot_id: 'BOTHER', text: 'PUBLIC-OK from another bot', ts: '1999.000' }] : []),
          ...(otherBotFirst ? [] : [
          { user: 'UAGENT', text: answer(last.text, last.channel), ts: '2000.000' }]),
        ] });
      }
      send({ ok: false, error: 'unknown_method' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => { server.close(); });

function setup(): string {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-slack-'));
  const files: Record<string, string> = {
    SLACK_BOT_TOKEN_FILE: 'bot', SLACK_USER_TOKEN_FILE: 'one', SLACK_SECOND_USER_TOKEN_FILE: 'two',
    SLACK_CHANNEL_FILE: 'C1', PUBLIC_LOOKUP_PROMPT_FILE: 'ask public', PUBLIC_LOOKUP_EXPECT_FILE: 'PUBLIC-OK',
    PRIVATE_LOOKUP_PROMPT_FILE: 'ask private', PRIVATE_LOOKUP_EXPECT_FILE: 'PRIVATE-OK',
  };
  const lines = [`SLACK_API_BASE_URL=${base}`, 'REPLY_WAIT_SECONDS=5'];
  for (const [key, value] of Object.entries(files)) { const p = join(dir, key); writeFileSync(p, value + '\n'); chmodSync(p, 0o600); lines.push(`${key}=${p}`); }
  const conf = join(dir, 'rehearsal.conf'); writeFileSync(conf, lines.join('\n') + '\n');
  return conf;
}
function run(check: string, conf: string): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    const child = spawn(join(checks, check), [], { env: { ...process.env, REHEARSAL_CONFIG: conf } });
    let out = ''; child.stdout.on('data', (c) => (out += c)); child.stderr.on('data', (c) => (out += c));
    child.on('close', (code) => done({ code: code ?? 1, out }));
  });
}

describe('rehearsal Slack checks', () => {
  const kitRight = (text: string, channel: string) => (channel.startsWith('D') ? 'PRIVATE-OK PUBLIC-OK' : text.includes('ask private') ? OUTSIDE_PRIVATE_IN_ROOM : 'PUBLIC-OK');
  it('pass when the agent behaves as the kit says', async () => {
    const conf = setup(); answer = kitRight;
    for (const name of ['slack-public-lookup-channel', 'slack-private-lookup-channel', 'slack-public-lookup-dm', 'slack-private-lookup-dm', 'slack-second-person']) {
      const r = await run(name, conf); expect({ name, ...r }).toMatchObject({ code: 0 });
    }
  }, 120_000);
  it('fail the Private-in-channel check when the kit sentence is missing, naming why', async () => {
    const conf = setup(); answer = (text, channel) => (channel.startsWith('D') ? 'PRIVATE-OK' : text.includes('ask private') ? 'Sorry, no.' : 'PUBLIC-OK');
    const r = await run('slack-private-lookup-channel', conf);
    expect(r.code).toBe(1); expect(r.out).toContain('kit sentence'); expect(r.out).not.toContain('PRIVATE-OK');
  }, 60_000);
  it('fail when a Private answer leaks into the channel', async () => {
    const conf = setup(); answer = () => `PRIVATE-OK ${OUTSIDE_PRIVATE_IN_ROOM}`;
    const r = await run('slack-second-person', conf);
    expect(r.code).toBe(1); expect(r.out).toContain('shared channel');
  }, 60_000);
  it('keep waiting when only another bot replies, never accepting its answer', async () => {
    const conf = setup(); answer = kitRight; otherBotFirst = true;
    try {
      const r = await run('slack-public-lookup-channel', conf);
      expect(r.code).toBe(1); expect(r.out).toContain('did not reply in time');
    } finally { otherBotFirst = false; }
  }, 60_000);
  it('fail with one plain last line when a config file is missing', async () => {
    const r = await run('slack-public-lookup-dm', '/nonexistent/rehearsal.conf');
    expect(r.code).toBe(1); expect(r.out.trim().split('\n').pop()).toBe('the rehearsal config file cannot be read');
  }, 60_000);
  it('the three console checks fail until the browser question is decided', async () => {
    for (const name of ['web-chat-approval-card', 'connect-new-server', 'level-change-after-keeper-restart']) {
      expect((await run(name, setup())).code).toBe(1);
    }
  });
});
