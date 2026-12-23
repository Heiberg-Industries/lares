/** The parts of `google-mcp.live.mts` that need no Google account: a small MCP client over
 * `fetch`, the action-to-tool table, event arguments built from a tool's own input schema, and
 * redaction. Not a probe itself, so it has no `.live.mts` extension.
 *
 * Nothing here knows what Google's servers do. Tool names are CANDIDATES to look for in the
 * server's own list; the probe prints the whole list beside them.
 */

export const STATELESS_VERSION = '2026-07-28';
export const SESSION_VERSION = '2025-06-18';

export type Product = 'gmail' | 'calendar' | 'drive';
export const PRODUCTS: readonly Product[] = ['gmail', 'calendar', 'drive'];
export const serverUrl = (product: Product, path: 'v1' | 'v1self' = 'v1'): string =>
  `https://${product}mcp.googleapis.com/mcp/${path}`;

export interface Tool { name: string; description?: string; inputSchema?: unknown }

/** One action the engine performs on the direct interface today, and the tool names that would cover it. */
export const ACTIONS: readonly { action: string; product: Product; candidates: readonly string[] }[] = [
  { action: 'Gmail: list and search mail', product: 'gmail', candidates: ['search_threads', 'search_messages', 'list_messages', 'list_threads'] },
  { action: 'Gmail: read a message', product: 'gmail', candidates: ['get_message', 'read_message', 'get_thread'] },
  { action: 'Gmail: create a draft', product: 'gmail', candidates: ['create_draft'] },
  { action: 'Gmail: send', product: 'gmail', candidates: ['send_message', 'send_email', 'send_mail', 'send_draft'] },
  { action: 'Gmail: own address (connect check)', product: 'gmail', candidates: ['get_profile', 'get_user_profile'] },
  { action: 'Calendar: list events', product: 'calendar', candidates: ['list_events', 'search_events'] },
  { action: 'Calendar: read one event', product: 'calendar', candidates: ['get_event'] },
  { action: 'Calendar: create an event', product: 'calendar', candidates: ['create_event'] },
  { action: 'Calendar: change an event', product: 'calendar', candidates: ['update_event', 'patch_event'] },
  { action: 'Calendar: delete an event', product: 'calendar', candidates: ['delete_event'] },
  { action: 'Calendar: list calendars', product: 'calendar', candidates: ['list_calendars'] },
  { action: 'Calendar: primary calendar (connect check)', product: 'calendar', candidates: ['get_calendar', 'list_calendars'] },
  { action: 'Drive: file name and type', product: 'drive', candidates: ['get_file_metadata', 'get_file'] },
  { action: 'Drive: read the text of a document', product: 'drive', candidates: ['read_file_content', 'export_file', 'download_file_content'] },
];

export function matchTool(tools: readonly Tool[], candidates: readonly string[]): string {
  return candidates.find(c => tools.some(t => t.name === c)) ?? 'none';
}

/** Takes addresses, tokens and one-time codes out of anything that will be printed. */
export function redact(text: string): string {
  return text
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<address>')
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, '<token>')
    .replace(/\b1\/\/[A-Za-z0-9._-]+/g, '<token>')
    .replace(/\beyJ[A-Za-z0-9._-]{20,}/g, '<token>')
    .replace(/\bGOCSPX-[A-Za-z0-9_-]+/g, '<secret>');
}
export const short = (value: unknown, max = 600): string => {
  const text = redact(typeof value === 'string' ? value : JSON.stringify(value) ?? String(value));
  return text.length > max ? `${text.slice(0, max)}… (cut)` : text;
};

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface Reply {
  status: number;
  /** The JSON-RPC response to our request, when one arrived. */
  response?: { result?: Json; error?: { code?: number; message?: string; data?: unknown } };
  /** Requests the server sent us while we waited (session-style approval prompts arrive this way). */
  serverRequests: Json[];
  /** Body text when there was no JSON-RPC response, or why waiting stopped. */
  note?: string;
}

/** Reads a JSON or event-stream body until the response to `id` arrives. */
async function readReply(res: Response, id: number): Promise<Reply> {
  const reply: Reply = { status: res.status, serverRequests: [] };
  const take = (raw: string): boolean => {
    let message: unknown;
    try { message = JSON.parse(raw); } catch { return false; }
    if (!isRecord(message)) return false;
    if (typeof message.method === 'string') { if ('id' in message) reply.serverRequests.push(message); return false; }
    // An error may carry `id: null`; a success must carry ours.
    if (message.id !== id && !(message.id === null && 'error' in message)) return false;
    reply.response = message as Reply['response'];
    return true;
  };
  if (!res.headers.get('content-type')?.includes('text/event-stream')) {
    const text = await res.text();
    if (!take(text)) reply.note = text;
    return reply;
  }
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += done ? '\n\n' : decoder.decode(value, { stream: true });
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop() ?? '';
      for (const event of events) {
        const data = event.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
        if (data && take(data)) { await reader.cancel(); return reply; }
      }
      if (done) { reply.note = 'the stream ended without an answer'; return reply; }
    }
  } catch (error) {
    reply.note = `stopped waiting for the answer (${error instanceof Error ? error.name : 'error'})`;
    return reply;
  }
}

export interface ClientOptions {
  url: string;
  accessToken: string;
  /** What this caller says it can do. `{}` is a caller nobody can ask anything. */
  capabilities?: Json;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Stateless (2026-07-28) where the server offers it, else the older session handshake. */
export class McpProbeClient {
  style: 'stateless' | 'session' = 'stateless';
  #session: string | undefined;
  #id = 0;
  constructor(private readonly o: ClientOptions) {}

  async connect(): Promise<string> {
    const discover = await this.request('server/discover', {});
    if (discover.response?.result) return `stateless (${STATELESS_VERSION})`;
    this.style = 'session';
    const init = await this.request('initialize', { protocolVersion: SESSION_VERSION, capabilities: this.o.capabilities ?? {},
      clientInfo: { name: 'lares-google-mcp-probe', version: '1' } });
    if (!init.response?.result) throw new Error(`could not connect: HTTP ${init.status} ${short(init.response?.error ?? init.note ?? '')}`);
    await this.#post({ jsonrpc: '2.0', method: 'notifications/initialized' }, 'notifications/initialized').then(r => r.body?.cancel());
    return `session (${String(init.response.result.protocolVersion)})`;
  }

  #post(body: Json, method: string, name?: string): Promise<Response> {
    const version = this.style === 'stateless' ? STATELESS_VERSION : SESSION_VERSION;
    return (this.o.fetch ?? fetch)(this.o.url, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(this.o.timeoutMs ?? 30_000),
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        authorization: `Bearer ${this.o.accessToken}`, 'mcp-protocol-version': version,
        ...(this.style === 'stateless' ? { 'mcp-method': method, ...(name ? { 'mcp-name': name } : {}) } : {}),
        ...(this.#session ? { 'mcp-session-id': this.#session } : {}) },
      body: JSON.stringify(body),
    });
  }

  async request(method: string, params: Json): Promise<Reply> {
    const id = ++this.#id;
    const full = this.style === 'stateless' ? { ...params, _meta: {
      'io.modelcontextprotocol/protocolVersion': STATELESS_VERSION,
      'io.modelcontextprotocol/clientInfo': { name: 'lares-google-mcp-probe', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': this.o.capabilities ?? {},
    } } : params;
    try {
      const res = await this.#post({ jsonrpc: '2.0', id, method, params: full }, method,
        typeof params.name === 'string' ? params.name : undefined);
      this.#session ??= res.headers.get('mcp-session-id') ?? undefined;
      return await readReply(res, id);
    } catch (error) {
      return { status: 0, serverRequests: [], note: `no answer (${error instanceof Error ? error.name : 'error'})` };
    }
  }

  async listTools(): Promise<{ tools: Tool[]; problem?: string }> {
    const tools: Tool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const reply = await this.request('tools/list', cursor ? { cursor } : {});
      const result = reply.response?.result;
      if (!result || !Array.isArray(result.tools)) return { tools, problem: describeReply(reply) };
      tools.push(...(result.tools as Tool[]));
      cursor = typeof result.nextCursor === 'string' ? result.nextCursor : undefined;
      if (!cursor) break;
    }
    return { tools };
  }

  callTool(name: string, args: Json): Promise<Reply> {
    return this.request('tools/call', { name, arguments: args });
  }
}

export type Verdict = 'ok' | 'asks-for-approval' | 'tool-error' | 'refused' | 'no-answer';

export function verdictOf(reply: Reply): Verdict {
  const result = reply.response?.result;
  if (reply.serverRequests.length > 0 || result?.resultType === 'input_required') return 'asks-for-approval';
  if (reply.status === 401 || reply.status === 403 || reply.response?.error) return 'refused';
  if (!result) return reply.status >= 400 ? 'refused' : 'no-answer';
  return result.isError ? 'tool-error' : 'ok';
}

/** For printing. Never includes the content of a successful result, which is mailbox or calendar data. */
export function describeReply(reply: Reply): string {
  const result = reply.response?.result;
  if (reply.serverRequests.length > 0) return `the server asked the caller something: ${short(reply.serverRequests, 1500)}`;
  if (result?.resultType === 'input_required') {
    const state = typeof result.requestState === 'string' ? `requestState of ${result.requestState.length} characters` : 'no requestState';
    return `input_required (${state}); inputRequests: ${short(result.inputRequests ?? null, 1500)}`;
  }
  if (reply.response?.error) return `HTTP ${reply.status}, error ${reply.response.error.code}: ${short(reply.response.error.message ?? '')}`;
  if (result) return result.isError ? `tool error: ${short(result.content)}` : 'answered without an error';
  return `HTTP ${reply.status}: ${short(reply.note ?? '')}`;
}

export interface EventDetails { summary: string; start: string; end: string; attendee?: string }

/** Fills a create_event tool's own input schema. Returns what it could not fill instead of guessing. */
export function eventArguments(inputSchema: unknown, event: EventDetails): { args: Json } | { problem: string } {
  const schema = isRecord(inputSchema) ? inputSchema : {};
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const args: Json = {};
  let attendeeSet = false;
  const time = (spec: unknown, value: string): unknown =>
    isRecord(spec) && (spec.type === 'object' || isRecord(spec.properties) || typeof spec.$ref === 'string') ? { dateTime: value } : value;
  for (const [key, spec] of Object.entries(properties)) {
    const k = key.toLowerCase().replace(/_/g, '');
    if (k === 'summary' || k === 'title') args[key] = event.summary;
    else if (k === 'start' || k === 'starttime' || k === 'startdatetime') args[key] = time(spec, event.start);
    else if (k === 'end' || k === 'endtime' || k === 'enddatetime') args[key] = time(spec, event.end);
    else if (k === 'calendarid') args[key] = 'primary';
    else if (event.attendee && (k === 'attendees' || k === 'attendeeemails' || k === 'guests')) {
      const items = isRecord(spec) && isRecord(spec.items) ? spec.items : {};
      args[key] = items.type === 'string' ? [event.attendee] : [{ email: event.attendee }];
      attendeeSet = true;
    }
  }
  const missing = (Array.isArray(schema.required) ? schema.required : []).filter(r => typeof r === 'string' && !(r in args));
  if (missing.length) return { problem: `required fields the probe cannot fill: ${missing.join(', ')}` };
  if (!Object.values(args).includes(event.summary)) return { problem: 'no field for the event title' };
  if (event.attendee && !attendeeSet) return { problem: 'no field for attendees' };
  return { args };
}

/** Arguments for update_event and delete_event: the event's id under whatever name the schema uses. */
export function eventIdArguments(inputSchema: unknown, eventId: string, summary?: string): { args: Json } | { problem: string } {
  const schema = isRecord(inputSchema) ? inputSchema : {};
  const keys = Object.keys(isRecord(schema.properties) ? schema.properties : {});
  const idKey = keys.find(k => ['eventid', 'id'].includes(k.toLowerCase().replace(/_/g, '')));
  if (!idKey) return { problem: 'no field for the event id' };
  const args: Json = { [idKey]: eventId };
  const calendarKey = keys.find(k => k.toLowerCase().replace(/_/g, '') === 'calendarid');
  if (calendarKey) args[calendarKey] = 'primary';
  if (summary !== undefined) {
    const titleKey = keys.find(k => ['summary', 'title'].includes(k.toLowerCase()));
    if (!titleKey) return { problem: 'no field for the event title' };
    args[titleKey] = summary;
  }
  return { args };
}

/** Did a change or a delete happen? Read back afterwards. Only an event Google says is missing or
 *  cancelled counts as deleted; a read that failed any other way proves nothing. */
export async function tookEffect(read: () => Promise<{ summary?: string | null; status?: string | null }>, newTitle?: string): Promise<string> {
  try {
    const event = await read();
    return (newTitle === undefined ? event.status === 'cancelled' : event.summary === newTitle) ? 'yes' : 'no';
  } catch (error) {
    const status = Number((error as { response?: { status?: unknown } }).response?.status);
    if (newTitle === undefined && (status === 404 || status === 410)) return 'yes';
    return `unknown, reading the event back failed (${status || 'no answer'})`;
  }
}

export const DAILY_FREE_CAP = 5000;

export function dayCountLine(product: Product, raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') return `${product}: not recorded`;
  const count = Number(raw);
  if (!Number.isInteger(count) || count < 0) return `${product}: not recorded (the value given is not a whole number)`;
  return `${product}: ${count} requests in one day, ${(count / DAILY_FREE_CAP * 100).toFixed(1)}% of ${DAILY_FREE_CAP}${count > DAILY_FREE_CAP ? ' (OVER the cap)' : ''}`;
}
