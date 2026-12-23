/** Manual opt-in live probe: what do Google's MCP servers really do for the Gmail, Calendar and Drive
 * actions the engine performs today? The `agent-mailbox-*` probes stay the baseline for the direct
 * interface. Prints one dated findings report in Markdown.
 *
 * USE A TEST ACCOUNT. The probe refuses to continue unless the account that signs in is the one named
 * in GOOGLE_PROBE_TEST_ACCOUNT. It never calls a send tool or a send method. The one thing that can
 * leave the account is an invitation to GOOGLE_PROBE_ATTENDEE, which must be another TEST address.
 *
 * Before running, in the Google Cloud project(s) of the client(s): switch on the Gmail, Calendar and
 * Drive APIs and their MCP services (gmailmcp, calendarmcp, drivemcp), and register
 * http://localhost:6767/api/accounts/google/callback as a redirect address on each client. The consent
 * screen must list the permissions of "read + drafts + send": sending is asked for, never used.
 *
 * Run from services/chief-of-staff:
 *   RUN_GOOGLE_MCP_LIVE=1 GOOGLE_PROBE_TEST_ACCOUNT=... GOOGLE_LIVE_CLIENT_ID=... \
 *     GOOGLE_LIVE_CLIENT_SECRET=... pnpm exec tsx tests/live/google-mcp.live.mts
 *
 * Inputs (environment):
 *   RUN_GOOGLE_MCP_LIVE=1            manual opt-in
 *   GOOGLE_PROBE_TEST_ACCOUNT        the test account's address
 *   GOOGLE_LIVE_CLIENT_ID, GOOGLE_LIVE_CLIENT_SECRET     the client accounts are connected with today
 *   GOOGLE_LIVE_REFRESH_TOKEN        optional: a token that client already holds for the test account.
 *                                    Without it the probe signs in with today's permissions.
 *   GOOGLE_PROBE_AGENT_CLIENT_ID, GOOGLE_PROBE_AGENT_CLIENT_SECRET   a client with the "AI-powered
 *                                    agent" box ticked. Without it that question is left unanswered.
 *   GOOGLE_PROBE_ATTENDEE            a second test address, outside the account, for the approval check
 *   GOOGLE_PROBE_EXTRA_SCOPES        optional, space separated: added to the permissions asked for
 *   GOOGLE_PROBE_DAY_GMAIL, _CALENDAR, _DRIVE   one day's request count of a normal install, read from
 *                                    Google Cloud Console > APIs & Services > the API > Metrics.
 *                                    The probe cannot observe a day of traffic and never reads a live mailbox.
 *
 * Addresses and tokens are replaced before printing, and no mail, event or file content is printed.
 * Tokens stay in memory; the ones this run obtained are withdrawn at the end.
 */
import { createServer } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { google } from 'googleapis';
import { discoverSignIn } from '@lares/agent-kit/mcp-oauth';
import { googlePersonalConsentScopes } from '@lares/agent-kit/personal-consent';
import { ACTIONS, McpProbeClient, PRODUCTS, dayCountLine, describeReply, eventArguments, eventIdArguments, matchTool, redact,
  serverUrl, short, tookEffect, verdictOf, type Product, type Tool } from './google-mcp.shared.mjs';

const env = process.env;
if (env.RUN_GOOGLE_MCP_LIVE !== '1') throw new Error('Manual opt-in required');
const testAccount = env.GOOGLE_PROBE_TEST_ACCOUNT?.trim().toLowerCase();
const clientId = env.GOOGLE_LIVE_CLIENT_ID, clientSecret = env.GOOGLE_LIVE_CLIENT_SECRET;
if (!testAccount || !clientId || !clientSecret) throw new Error('Set GOOGLE_PROBE_TEST_ACCOUNT, GOOGLE_LIVE_CLIENT_ID and GOOGLE_LIVE_CLIENT_SECRET');
const attendee = env.GOOGLE_PROBE_ATTENDEE?.trim().toLowerCase();
if (attendee && attendee === testAccount) throw new Error('GOOGLE_PROBE_ATTENDEE must be a different address from the test account');

const PORT = 6767;
const CALLBACK = '/api/accounts/google/callback';
const REDIRECT = `http://localhost:${PORT}${CALLBACK}`;
// `email` is only there so the probe can check who signed in without using any Google product.
const SCOPES = [...googlePersonalConsentScopes('read+mail-draft+send'), 'email',
  ...(env.GOOGLE_PROBE_EXTRA_SCOPES?.split(/\s+/).filter(Boolean) ?? [])];

interface Grant { label: string; accessToken: string; client: { id: string; secret: string }; revoke?: string }

async function signInCode(id: string, label: string): Promise<{ code: string; verifier: string }> {
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(16).toString('hex');
  const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  for (const [k, v] of Object.entries({ client_id: id, redirect_uri: REDIRECT, response_type: 'code', scope: SCOPES.join(' '),
    access_type: 'offline', prompt: 'consent', state, code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256' })) auth.searchParams.set(k, v);
  const code = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => { server.close(); reject(new Error('No answer from Google within 10 minutes')); }, 600_000);
    const server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', `http://localhost:${PORT}`);
      if (u.pathname !== CALLBACK) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close' })
        .end('Done. Go back to the terminal.');
      clearTimeout(timer);
      server.close();
      const answer = u.searchParams.get('code');
      if (u.searchParams.get('state') !== state) reject(new Error('The answer from Google did not match this run'));
      else if (!answer) reject(new Error(`Google refused the sign-in: ${u.searchParams.get('error') ?? 'no code'}`));
      else resolve(answer);
    });
    server.on('error', reject);
    server.listen(PORT, '127.0.0.1', () => {
      console.error(`\nSign in as the TEST account for the ${label} (the address holds no secret). If Google shows an error page instead, note its text and stop with Ctrl+C:\n${auth.href}\n`);
    });
  });
  return { code, verifier };
}

async function token(params: Record<string, string>): Promise<Record<string, string>> {
  const res = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams(params) });
  const body = await res.json() as Record<string, string>;
  if (!res.ok || !body.access_token) throw new Error(`Google refused the token request: ${res.status} ${body.error ?? ''} ${body.error_description ?? ''}`);
  return body;
}

/** Whose token is this? From the sign-in answer, else from Google's token check. */
async function addressOf(tokens: Record<string, string>): Promise<string | undefined> {
  const claims = tokens.id_token ? JSON.parse(Buffer.from(tokens.id_token.split('.')[1]!, 'base64url').toString()) as { email?: string } : undefined;
  if (claims?.email) return claims.email.toLowerCase();
  const headers = { authorization: `Bearer ${tokens.access_token}` };
  const info = await fetch('https://oauth2.googleapis.com/tokeninfo', { method: 'POST', body: new URLSearchParams({ access_token: tokens.access_token! }) })
    .then(r => r.json()) as { email?: string };
  if (info.email) return info.email.toLowerCase();
  const profile = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', { headers }).then(r => r.json()) as { emailAddress?: string };
  return profile.emailAddress?.toLowerCase();
}

async function obtain(label: string, id: string, secret: string, stored?: string): Promise<Grant> {
  let tokens: Record<string, string>, revoke: string | undefined;
  if (stored) {
    tokens = await token({ grant_type: 'refresh_token', refresh_token: stored, client_id: id, client_secret: secret });
  } else {
    const { code, verifier } = await signInCode(id, label);
    const first = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: id, client_secret: secret, redirect_uri: REDIRECT });
    if (!first.refresh_token) throw new Error('Google did not hand out a refresh token');
    revoke = first.refresh_token;
    // What is tested on MCP is a token that came from a REFRESH, as in daily use.
    tokens = { ...await token({ grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: id, client_secret: secret }), id_token: first.id_token! };
  }
  if (await addressOf(tokens) !== testAccount) {
    if (revoke) await withdraw(revoke);
    throw new Error('The account that signed in is not GOOGLE_PROBE_TEST_ACCOUNT (or could not be checked). Nothing was done with it.');
  }
  return { label, accessToken: tokens.access_token!, client: { id, secret }, ...(revoke ? { revoke } : {}) };
}
const withdraw = (refresh: string) =>
  fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', body: new URLSearchParams({ token: refresh }) }).catch(() => undefined);

const report: string[] = [`## Google MCP probe findings, ${new Date().toISOString().slice(0, 10)}`];
const section = (title: string) => report.push('', `### ${title}`);
const line = (text: string) => report.push(`- ${redact(text)}`);

const rest = (grant: Grant) => {
  const auth = new google.auth.OAuth2(grant.client.id, grant.client.secret);
  auth.setCredentials({ access_token: grant.accessToken });
  return { auth, gmail: google.gmail({ version: 'v1', auth }), calendar: google.calendar({ version: 'v3', auth }),
    drive: google.drive({ version: 'v3', auth }) };
};
const restError = (error: unknown): string => {
  const e = error as { response?: { status?: number; data?: unknown }; message?: string };
  return `${e.response?.status ?? ''} ${short(e.response?.data ?? e.message ?? 'error')}`.trim();
};

/** Is the AI-agent client accepted by the direct interface? Reads, and one draft that is deleted. */
async function restCheck(grant: Grant): Promise<void> {
  const api = rest(grant);
  const checks: [string, () => Promise<unknown>][] = [
    ['Gmail read', () => api.gmail.users.messages.list({ userId: 'me', maxResults: 1 })],
    ['Gmail draft (created, then deleted)', async () => {
      const raw = Buffer.from(['Subject: MCP probe draft', 'Content-Type: text/plain; charset=UTF-8', '', 'probe'].join('\r\n')).toString('base64url');
      const draft = await api.gmail.users.drafts.create({ userId: 'me', requestBody: { message: { raw } } });
      await api.gmail.users.drafts.delete({ userId: 'me', id: draft.data.id! });
    }],
    ['Calendar read', () => api.calendar.events.list({ calendarId: 'primary', maxResults: 1 })],
    ['Drive read', () => api.drive.files.list({ pageSize: 1, fields: 'files(mimeType)' })],
  ];
  for (const [name, run] of checks) {
    try { await run(); line(`${name}: accepted (yes)`); }
    catch (error) { line(`${name}: refused (no): ${restError(error)}`); }
  }
}

/** One small read per server: listing tools alone may not check the token. */
const READS: Record<Product, { name: string; args: Record<string, unknown> }[]> = {
  gmail: [{ name: 'list_labels', args: {} }, { name: 'list_drafts', args: {} }, { name: 'search_threads', args: {} }],
  calendar: [{ name: 'list_calendars', args: {} }, { name: 'list_events', args: {} }],
  drive: [{ name: 'list_recent_files', args: {} }, { name: 'search_files', args: {} }],
};

/** Connects, lists tools and makes one read. Returns the products the token works on. */
async function mcpCheck(grant: Grant, tools: Map<Product, Tool[]>): Promise<Set<Product>> {
  const works = new Set<Product>();
  for (const product of PRODUCTS) {
    try {
      const client = new McpProbeClient({ url: serverUrl(product), accessToken: grant.accessToken });
      const style = await client.connect();
      const listed = await client.listTools();
      if (listed.problem) { line(`${grant.label}, ${product}: connected ${style}, tools/list failed: ${listed.problem}`); continue; }
      if (!tools.has(product)) tools.set(product, listed.tools);
      const read = READS[product].find(r => listed.tools.some(t => t.name === r.name));
      if (!read) { line(`${grant.label}, ${product}: connected ${style}, ${listed.tools.length} tools listed; no known read tool, so the token is not proven`); continue; }
      const reply = await client.callTool(read.name, read.args);
      if (verdictOf(reply) === 'ok') works.add(product);
      line(`${grant.label}, ${product}: connected ${style}, ${listed.tools.length} tools listed, ${read.name}: ${describeReply(reply)}`);
    } catch (error) {
      line(`${grant.label}, ${product}: ${short(error instanceof Error ? error.message : 'error')}`);
    }
  }
  return works;
}

// Its own per run, so clean-up never touches another run's events.
const PREFIX = `Lares MCP probe ${randomUUID().slice(0, 8)}`;
const eventTimes = () => {
  const start = new Date(Date.now() + 30 * 86_400_000);
  return { start: start.toISOString(), end: new Date(start.getTime() + 30 * 60_000).toISOString() };
};
/** What the direct interface shows, whatever the MCP answer claimed. */
async function findEvent(api: ReturnType<typeof rest>, summary: string) {
  const found = await api.calendar.events.list({ calendarId: 'primary', q: summary, singleEvents: true, maxResults: 5 });
  return found.data.items?.find(e => e.summary === summary);
}

async function writeCycle(mcp: Grant, verify: ReturnType<typeof rest>): Promise<void> {
  const client = new McpProbeClient({ url: serverUrl('calendar'), accessToken: mcp.accessToken });
  await client.connect();
  const { tools } = await client.listTools();
  const tool = (name: string) => tools.find(t => t.name === name);
  const create = tool('create_event');
  if (!create) return void line('create: no create_event tool');
  const summary = `${PREFIX} ${randomUUID().slice(0, 8)}`;
  const built = eventArguments(create.inputSchema, { summary, ...eventTimes() });
  if ('problem' in built) return void line(`create: not tried, ${built.problem}. Schema: ${short(create.inputSchema, 2000)}`);
  const created = await client.callTool(create.name, built.args);
  const event = await findEvent(verify, summary);
  line(`create (no guests): ${describeReply(created)}; event exists afterwards: ${event ? 'yes' : 'no'}`);
  if (!event?.id) return;
  for (const [name, title] of [['update_event', `${summary} changed`], ['delete_event', undefined]] as const) {
    const found = tool(name) ?? (name === 'update_event' ? tool('patch_event') : undefined);
    if (!found) { line(`${name}: no such tool`); continue; }
    const args = eventIdArguments(found.inputSchema, event.id, title);
    if ('problem' in args) { line(`${name}: not tried, ${args.problem}. Schema: ${short(found.inputSchema, 2000)}`); continue; }
    const reply = await client.callTool(found.name, args.args);
    const done = await tookEffect(async () => (await verify.calendar.events.get({ calendarId: 'primary', eventId: event.id! })).data, title);
    line(`${found.name}: ${describeReply(reply)}; took effect: ${done}`);
  }
}

/** An event with an outside guest, asked for by a caller nobody answers. Never approves anything. */
async function approvalCheck(mcp: Grant, verify: ReturnType<typeof rest>, guest: string): Promise<void> {
  for (const path of ['v1', 'v1self'] as const) {
    for (const [caller, capabilities] of [
      ['cannot show forms', {}],
      ['says it can show forms, never answers', { elicitation: { form: {} } }],
    ] as const) {
      const label = `/mcp/${path}, caller ${caller}`;
      try {
        const client = new McpProbeClient({ url: serverUrl('calendar', path), accessToken: mcp.accessToken, capabilities });
        const style = await client.connect();
        const { tools, problem } = await client.listTools();
        const create = tools.find(t => t.name === 'create_event');
        if (!create) { line(`${label}: ${style}, no create_event tool${problem ? ` (${problem})` : ''}`); continue; }
        const summary = `${PREFIX} ${randomUUID().slice(0, 8)}`;
        const built = eventArguments(create.inputSchema, { summary, ...eventTimes(), attendee: guest });
        if ('problem' in built) { line(`${label}: not tried, ${built.problem}. Schema: ${short(create.inputSchema, 2000)}`); continue; }
        const reply = await client.callTool(create.name, built.args);
        const event = await findEvent(verify, summary);
        line(`${label}: ${style}; ${describeReply(reply)}; event created without an approval: ${event ? 'YES' : 'no'}`);
        // The prompt can quote the guest and the title; both are test values, and addresses are replaced.
      } catch (error) {
        line(`${label}: ${short(error instanceof Error ? error.message : 'error')}`);
      }
    }
  }
}

/** Removes anything a create left behind, without telling guests. */
async function cleanUp(api: ReturnType<typeof rest>): Promise<void> {
  const left = await api.calendar.events.list({ calendarId: 'primary', q: PREFIX, singleEvents: true, maxResults: 50 });
  for (const e of left.data.items ?? []) {
    if (e.id && e.summary?.startsWith(PREFIX)) await api.calendar.events.delete({ calendarId: 'primary', eventId: e.id, sendUpdates: 'none' });
  }
}

const grants: Grant[] = [];
try {
  const current = await obtain('current client', clientId, clientSecret, env.GOOGLE_LIVE_REFRESH_TOKEN);
  grants.push(current);

  section('Sign-in the MCP servers ask for');
  for (const product of PRODUCTS) {
    try {
      const found = await discoverSignIn(serverUrl(product), { fetch: (u, i) => fetch(u, i) });
      line(`${product}: sign-in server ${found.issuer}; scopes: ${found.scope ?? 'none named'}`);
    } catch (error) { line(`${product}: ${short(error instanceof Error ? error.message : 'error')}`); }
  }

  section('Does a refresh token from the current client work on MCP?');
  const tools = new Map<Product, Tool[]>();
  const currentWorks = await mcpCheck(current, tools);
  line(currentWorks.size === PRODUCTS.length ? 'Answer: yes, no reconnect needed for reading.'
    : `Answer: not on every server (works on: ${[...currentWorks].join(', ') || 'none'}). Read the errors above before deciding that a reconnect is needed.`);

  let agent: Grant | undefined, agentWorks = new Set<Product>();
  section('Is a client marked "AI-powered agent" accepted by the REST APIs?');
  const agentId = env.GOOGLE_PROBE_AGENT_CLIENT_ID, agentSecret = env.GOOGLE_PROBE_AGENT_CLIENT_SECRET;
  if (!agentId || !agentSecret) line('not tested: GOOGLE_PROBE_AGENT_CLIENT_ID and _SECRET were not set');
  else {
    try {
      agent = await obtain('AI-agent client', agentId, agentSecret);
      grants.push(agent);
      await restCheck(agent);
    } catch (error) { line(`sign-in failed: ${short(error instanceof Error ? error.message : 'error')}`); }
  }
  if (agent) {
    section('The AI-agent client on MCP');
    agentWorks = await mcpCheck(agent, tools);
  }

  section('Which MCP tool covers each of our actions');
  for (const a of ACTIONS) {
    const listed = tools.get(a.product);
    line(`${a.action}: ${listed ? matchTool(listed, a.candidates) : 'unknown (the server listed no tools)'}`);
  }
  report.push('', 'Every tool each server listed ("none" above means no tool with an expected name, so check here):');
  for (const [product, listed] of tools) line(`${product}: ${listed.map(t => t.name).join(', ')}`);

  const calendarGrant = currentWorks.has('calendar') ? current : agentWorks.has('calendar') ? agent : undefined;
  const verify = rest(current);
  try {
    section('Can Calendar MCP create, change and delete an event?');
    if (!calendarGrant) line('not tested: no token worked on the Calendar MCP server');
    else await writeCycle(calendarGrant, verify);

    section('What an unattended caller gets for an event with an outside guest');
    if (!calendarGrant) line('not tested: no token worked on the Calendar MCP server');
    else if (!attendee) line('not tested: GOOGLE_PROBE_ATTENDEE was not set');
    else await approvalCheck(calendarGrant, verify, attendee);
  } finally {
    await cleanUp(verify).catch(error => line(`CLEAN-UP FAILED, delete events titled "${PREFIX} ..." by hand: ${restError(error)}`));
  }

  section('One day of requests against the free cap');
  line(dayCountLine('gmail', env.GOOGLE_PROBE_DAY_GMAIL));
  line(dayCountLine('calendar', env.GOOGLE_PROBE_DAY_CALENDAR));
  line(dayCountLine('drive', env.GOOGLE_PROBE_DAY_DRIVE));
} catch (error) {
  line(`The probe stopped: ${short(error instanceof Error ? error.message : 'error')}`);
  process.exitCode = 1;
} finally {
  for (const g of grants) if (g.revoke) await withdraw(g.revoke);
  console.log(report.join('\n'));
}
