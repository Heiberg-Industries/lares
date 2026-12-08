/** HAND-RUN ONLY. Calls one tool on a real MCP server that returns a large answer, then runs the keeper's
 * shortening on what came back. It proves a real answer over 64 KB is cut to 64 KB or less with the fixed note,
 * which a fixture cannot: only a live call says what a server sends.
 *
 * Safe local preparation: pnpm -C services/keeper exec tsx tests/live/outside-large-answer.live.mts --check
 * Authorised run: LARES_LARGE_ANSWER_APPROVED=1 LARES_LARGE_ANSWER_TOKEN=<bearer> pnpm -C services/keeper exec tsx \
 *   tests/live/outside-large-answer.live.mts --url https://<server>/mcp --tool <name> [--args '{"k":"v"}']
 * LAST RUN: not yet run. Goes direct from this machine, not through the outside route, so it proves the answer's
 * shape and the cut, not the route.
 */
import { OUTSIDE_SHORTENED_NOTE_PREFIX, shortenCallResult } from '../../lib/outside-custody.js';

async function post(url: string, token: string, body: unknown, session?: string) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
    'mcp-protocol-version': '2025-06-18', authorization: `Bearer ${token}`, ...(session ? { 'mcp-session-id': session } : {}) }, body: JSON.stringify(body) });
  const text = await res.text();
  const data = text.split('\n').find(l => l.startsWith('data:'))?.slice(5) ?? text;
  return { session: res.headers.get('mcp-session-id') ?? session, size: Buffer.byteLength(text), json: data ? JSON.parse(data) : undefined };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--check') { console.log(JSON.stringify({ outcome: 'probe-ready', providerRequests: 0 })); return; }
  if (process.env.LARES_LARGE_ANSWER_APPROVED !== '1') throw new Error('Separate owner approval required');
  const token = process.env.LARES_LARGE_ANSWER_TOKEN ?? '';
  const url = args[args.indexOf('--url') + 1], tool = args[args.indexOf('--tool') + 1];
  const toolArgs = args.includes('--args') ? JSON.parse(args[args.indexOf('--args') + 1]!) : {};
  if (!token || !url?.startsWith('https://') || !tool) throw new Error('Usage: --url https://<server>/mcp --tool <name> [--args json]');
  const init = await post(url, token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'lares-live-probe', version: '1' } } });
  await post(url, token, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, init.session);
  const called = await post(url, token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: toolArgs } }, init.session);
  const shortened = shortenCallResult(called.json.result);
  const bytes = Buffer.byteLength(JSON.stringify(shortened));
  const cut = called.size > 65536;
  console.log(JSON.stringify({ serverAnswerBytes: called.size, modelBytes: bytes, shortened: cut }));
  if (bytes > 65536) throw new Error('Answer for the model exceeds 64 KB');
  if (cut && !JSON.stringify(shortened).includes(OUTSIDE_SHORTENED_NOTE_PREFIX.trim())) throw new Error('Shortened answer carries no note');
}
main().catch(e => { console.error(e.message); process.exit(1); });
