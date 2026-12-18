// Connector declarations: the ONE place that says what a console-settable connector is.
//
// A connector names its address setting, its key file, the capability whose holders consume it,
// and its Check. Adding the next connector is one more entry here and one Check function: the
// form, the keeper actions, the state file, the egress rules and the restarts are shared.
// (ADR-0033; the first entry is the Readability worker.)
import { isIP } from 'node:net';
import { request, ProxyAgent, type Dispatcher } from 'undici';
import { isPrivateConnectorName } from '@lares/agent-kit/connector-address';
import { endpointHost } from './egress.js';

/** What a Check can say. It never carries a key or a response body. */
export type CheckOutcome = 'ok' | 'unreachable' | 'refused' | 'unexpected';

export interface CheckInput {
  /** The normalized base address, no trailing slash. */
  address: string;
  /** The key to test. Never logged. */
  key: string;
  /** The proxy a PUBLIC address is reached through; a private address is reached directly. */
  proxyUrl?: string;
  kind: 'public' | 'private';
  /** Which service of a connector with a choice (for the CRM: which CRM). */
  choice?: string;
  /** Test seam. Production uses undici. */
  send?: CheckSender;
}
export type CheckSender = (url: string, init: { method?: 'GET' | 'POST'; headers: Record<string, string>; body: string; dispatcher?: Dispatcher; timeoutMs: number; maxBytes?: number })
  => Promise<{ status: number; body: string }>;

export interface ConnectorDeclaration {
  id: string;
  label: string;
  /** The setting an address is stored under; the same name the agents' environment carries. */
  addressEnv: 'READABILITY_URL' | 'KARAKEEP_URL' | 'CRM_BASE_URL';
  /** The key's file name under the host secrets directory. */
  keyFile: string;
  /** Who consumes the connector: agents holding a capability (scope other than none), or agents whose runtime
   * binding mounts a key file (a service with no capability of its own, such as the digest's bookmarks). The keeper
   * mounts that key file in every agent of the listed roles while the connector is connected from the console,
   * and removes it again on Disconnect. */
  consumers: { capability: string; keyBinding?: 'CRM_KEY_FILE' } | { keyBinding: 'KARAKEEP_API_KEY_FILE'; roles: readonly string[] };
  /** The services the owner chooses between on this connector (the CRM row: which CRM). Absent: no choice. The
   * first one is the choice an installation's own starting address stands for. */
  choices?: readonly { id: string; label: string }[];
  /** True when the managed People sync (notion-sync) also reads this connector and is brought in line on a change. */
  restartsSync?: boolean;
  /** False when the service cannot run without its key (its worker refuses to start), so the console offers no Disconnect. */
  disconnectable: boolean;
  /** True when an agent's runtime binding mounts the key file, so removing the file would stop the agent from
   * starting. Disconnect then leaves the file empty, which reads as "no key". */
  keepKeyFile?: boolean;
  /** True when the service loads its accepted key only at start, so a Check of a replacement key against the
   * still-running service is refused even when the key is good. Services that read the key per call leave it unset. */
  loadsKeyAtStart?: boolean;
  /** One harmless call with the candidate values. */
  check(input: CheckInput): Promise<CheckOutcome>;
  /** The environment name the owner's field choices are handed to the agents under. Set only for a connector whose
   * service has fields the owner maps (the CRM). */
  mappingEnv?: 'CRM_FIELD_MAP';
  /** The service's real fields, read by the same route and key as the Check. Absent: nothing to map. */
  listFields?(input: CheckInput): Promise<ConnectorField[] | null>;
}

/** A field of the connected service, for the owner's drop-downs. Names and labels only, never a value from a record. */
export interface ConnectorField { object: 'person' | 'company' | 'deal'; name: string; label: string; kind: string; options?: { value: string; label: string }[] }

export const CHECK_TIMEOUT_MS = 5_000;
const BODY_LIMIT = 4096;
/** A field-metadata answer is far longer than a Check's: read up to this much (the objects answer carries every field of every object), and a longer one counts as unreadable. */
const METADATA_BODY_LIMIT = 16 * 1024 * 1024;

const undiciSend: CheckSender = async (url, init) => {
  const method = init.method ?? 'POST';
  const response = await request(url, { method, headers: init.headers, ...(method === 'POST' ? { body: init.body } : {}),
    ...(init.dispatcher ? { dispatcher: init.dispatcher } : {}), signal: AbortSignal.timeout(init.timeoutMs) });
  let text = '';
  // A streaming decoder keeps a character that a chunk boundary splits in two.
  const decoder = new TextDecoder('utf-8');
  for await (const chunk of response.body) {
    text += decoder.decode(chunk, { stream: true });
    if (text.length > (init.maxBytes ?? BODY_LIMIT)) { response.body.destroy(); break; }
  }
  text += decoder.decode();
  return { status: response.statusCode, body: text };
};

/** The Readability worker answers `POST /extract` with 401 before it reads anything when the key
 * is wrong, and with 400 `{"error":"bad json"}` when the key is right and the body is not JSON. A
 * deliberately broken body therefore tests the address and the key without the worker fetching a page. */
async function checkReadability(input: CheckInput): Promise<CheckOutcome> {
  const send = input.send ?? undiciSend;
  const dispatcher = input.kind === 'public' && input.proxyUrl ? new ProxyAgent(input.proxyUrl) : undefined;
  try {
    const answer = await send(`${input.address}/extract`, {
      headers: { 'content-type': 'application/json', 'x-readability-token': input.key }, body: '{',
      ...(dispatcher ? { dispatcher } : {}), timeoutMs: CHECK_TIMEOUT_MS });
    if (answer.status === 401) return 'refused';
    if (answer.status === 400) {
      try { return (JSON.parse(answer.body) as { error?: unknown }).error === 'bad json' ? 'ok' : 'unexpected'; }
      catch { return 'unexpected'; }
    }
    return 'unexpected';
  } catch { return 'unreachable'; }
  finally { await dispatcher?.close().catch(() => undefined); }
}

/** Karakeep's who-am-I call: `GET /api/v1/users/me` with the key as a bearer token. It answers 401 for a wrong
 * key and names the account for a right one. It reads no bookmark, and the answer body is never kept. */
async function checkKarakeep(input: CheckInput): Promise<CheckOutcome> {
  const send = input.send ?? undiciSend;
  const dispatcher = input.kind === 'public' && input.proxyUrl ? new ProxyAgent(input.proxyUrl) : undefined;
  try {
    const answer = await send(`${input.address}/api/v1/users/me`, {
      method: 'GET', headers: { authorization: `Bearer ${input.key}`, accept: 'application/json' }, body: '',
      ...(dispatcher ? { dispatcher } : {}), timeoutMs: CHECK_TIMEOUT_MS });
    if (answer.status === 401 || answer.status === 403) return 'refused';
    if (answer.status === 200) {
      try { return typeof (JSON.parse(answer.body) as { id?: unknown }).id === 'string' ? 'ok' : 'unexpected'; }
      catch { return 'unexpected'; }
    }
    return 'unexpected';
  } catch { return 'unreachable'; }
  finally { await dispatcher?.close().catch(() => undefined); }
}

/** Twenty's call: a one-row read of a standard object, `GET /rest/people?limit=1`, with the key as a bearer token.
 * It answers 200 with JSON for a right key, 401 or 403 for a made-up one, and 400 "Unknown token error." for a
 * damaged copy of a real one. The row is never kept. */
async function checkTwenty(input: CheckInput): Promise<CheckOutcome> {
  const send = input.send ?? undiciSend;
  const dispatcher = input.kind === 'public' && input.proxyUrl ? new ProxyAgent(input.proxyUrl) : undefined;
  try {
    const answer = await send(`${input.address}/rest/people?limit=1`, {
      method: 'GET', headers: { authorization: `Bearer ${input.key}`, accept: 'application/json' }, body: '',
      ...(dispatcher ? { dispatcher } : {}), timeoutMs: CHECK_TIMEOUT_MS });
    if (answer.status === 401 || answer.status === 403) return 'refused';
    // Only that message: another 400 is not the key's fault.
    if (answer.status === 400 && answer.body.includes('"Unknown token error."')) return 'refused';
    if (answer.status === 200) {
      // Twenty answers `{"data":{"people":[...]}}`: any other JSON (a proxy's error page, `{}`) is not Twenty.
      try {
        const people = ((JSON.parse(answer.body) as { data?: { people?: unknown } } | null)?.data)?.people;
        return Array.isArray(people) ? 'ok' : 'unexpected';
      }
      // The answer is cut at a size limit, so a long page of one row may not parse: its start still shows the shape.
      catch { return /^\s*\{\s*"data"\s*:\s*\{\s*"people"\s*:\s*\[/.test(answer.body) ? 'ok' : 'unexpected'; }
    }
    return 'unexpected';
  } catch { return 'unreachable'; }
  finally { await dispatcher?.close().catch(() => undefined); }
}

/** One check per CRM; the form's choice picks it. */
const CRM_CHECKS: Record<string, (input: CheckInput) => Promise<CheckOutcome>> = { twenty: checkTwenty };
async function checkCrm(input: CheckInput): Promise<CheckOutcome> {
  const run = input.choice ? CRM_CHECKS[input.choice] : undefined;
  return run ? run(input) : 'unexpected';
}

/** Twenty's field metadata: `GET /rest/metadata/objects`, the same address, key and route the Check uses. The answer is
 * `{ data: [object, ...], pageInfo }`; each object carries `nameSingular` and its `fields`. It is paged, so `pageInfo` is
 * followed. Read for names, labels, kinds and select options only. Null when it could not be read as that. */
async function fieldsTwenty(input: CheckInput): Promise<ConnectorField[] | null> {
  const send = input.send ?? undiciSend;
  const dispatcher = input.kind === 'public' && input.proxyUrl ? new ProxyAgent(input.proxyUrl) : undefined;
  try {
    const out: ConnectorField[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const url: string = `${input.address}/rest/metadata/objects${cursor ? `?starting_after=${encodeURIComponent(cursor)}` : ''}`;
      const answer = await send(url, {
        method: 'GET', headers: { authorization: `Bearer ${input.key}`, accept: 'application/json' }, body: '',
        ...(dispatcher ? { dispatcher } : {}), timeoutMs: CHECK_TIMEOUT_MS, maxBytes: METADATA_BODY_LIMIT });
      if (answer.status !== 200) return null;
      const body = JSON.parse(answer.body) as { data?: unknown; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } } | null;
      if (!Array.isArray(body?.data)) return null;
      for (const obj of body.data as any[]) {
        const name = String(obj?.nameSingular ?? '').toLowerCase();
        const object = name === 'person' ? 'person' : name === 'company' ? 'company' : name === 'opportunity' ? 'deal' : null;
        if (!object || !Array.isArray(obj?.fields)) continue;
        for (const f of obj.fields as any[]) {
          if (typeof f?.name !== 'string') continue;
          const options = Array.isArray(f?.options) ? f.options.filter((o: any) => typeof o?.value === 'string').map((o: any) => ({ value: String(o.value), label: String(o?.label ?? o.value) })) : undefined;
          out.push({ object, name: f.name, label: String(f?.label ?? f.name), kind: String(f?.type ?? ''), ...(options ? { options } : {}) });
        }
      }
      const next = body?.pageInfo?.hasNextPage ? body.pageInfo.endCursor : null;
      if (!next) break;
      cursor = next;
    }
    return out;
  } catch { return null; }
  finally { await dispatcher?.close().catch(() => undefined); }
}
const CRM_FIELDS: Record<string, (input: CheckInput) => Promise<ConnectorField[] | null>> = { twenty: fieldsTwenty };
async function fieldsCrm(input: CheckInput): Promise<ConnectorField[] | null> {
  const run = input.choice ? CRM_FIELDS[input.choice] : undefined;
  return run ? run(input) : null;
}

export const CONNECTORS: readonly ConnectorDeclaration[] = [
  { id: 'readability', label: 'Readability', addressEnv: 'READABILITY_URL', keyFile: 'readability-token', consumers: { capability: 'read_url' }, disconnectable: false, loadsKeyAtStart: true, check: checkReadability },
  { id: 'karakeep', label: 'Karakeep', addressEnv: 'KARAKEEP_URL', keyFile: 'karakeep-api-key', consumers: { keyBinding: 'KARAKEEP_API_KEY_FILE', roles: ['chief-of-staff'] }, disconnectable: true, keepKeyFile: true, check: checkKarakeep },
  { id: 'crm', label: 'CRM', addressEnv: 'CRM_BASE_URL', keyFile: 'crm-key', consumers: { capability: 'crm', keyBinding: 'CRM_KEY_FILE' }, choices: [{ id: 'twenty', label: 'Twenty' }],
    restartsSync: true, disconnectable: true, keepKeyFile: true, check: checkCrm, mappingEnv: 'CRM_FIELD_MAP', listFields: fieldsCrm },
];
export function connectorById(id: string): ConnectorDeclaration | undefined { return CONNECTORS.find(c => c.id === id); }

/** A key is one line of printable characters. */
export function keyProblem(key: string): string | undefined {
  if (key.length < 1) return 'The key is empty.';
  if (key.length > 4096) return 'The key is too long.';
  if (!/^[\x21-\x7e]+$/.test(key)) return 'The key must be one line of printable characters with no spaces.';
  return undefined;
}

export interface ClassifiedAddress {
  kind: 'public' | 'private';
  /** `https://name` or `http(s)://host:port`, no path, no trailing slash. */
  address: string;
  host: string;
  port: number;
  /** Private only: the IPv4 the firewall opens for this address and port. */
  ip?: string;
}
export class AddressRefused extends Error {}

const isPrivateIpv4 = (ip: string): boolean => {
  const [a, b] = ip.split('.').map(Number) as [number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
};

/** Validates an address typed in the console. Public: https, port 443, a dotted DNS name (the existing
 * proxy host rule). Private (RFC 1918, link-local, `.local`/`.lan`, a bare name): http or https on its own
 * port. Anything else is refused with one plain line. `resolve` turns a private NAME into the IPv4 the
 * firewall opens; it must land on a private address. */
export async function classifyAddress(value: string, resolve: (name: string) => Promise<string | undefined>): Promise<ClassifiedAddress> {
  const text = value.trim();
  if (!text || text.length > 200 || /[\s\\]/.test(text)) throw new AddressRefused('The address is not valid.');
  let url: URL;
  try { url = new URL(text); } catch { throw new AddressRefused('The address is not valid. Start it with https://'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new AddressRefused('The address must start with https:// (or http:// on your own network).');
  if (url.username || url.password) throw new AddressRefused('The address must not contain a user name or password.');
  if (url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) throw new AddressRefused('Give only the address of the service, with no path.');
  const host = url.hostname.toLowerCase();
  if (host.startsWith('[') || isIP(host) === 6) throw new AddressRefused('IPv6 addresses are not supported here.');
  const ipv4 = isIP(host) === 4;
  const privateName = !ipv4 && isPrivateConnectorName(host);
  if (ipv4 && !isPrivateIpv4(host)) throw new AddressRefused('A public address must be a web name, not a number.');
  if (ipv4 || privateName) {
    const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
    let ip = host;
    if (!ipv4) {
      const resolved = await resolve(host).catch(() => undefined);
      if (!resolved || isIP(resolved) !== 4 || !isPrivateIpv4(resolved)) throw new AddressRefused('That name did not resolve to an address on your own network.');
      ip = resolved;
    }
    return { kind: 'private', address: `${url.protocol}//${host}${url.port ? `:${url.port}` : ''}`, host, port, ip };
  }
  if (url.protocol !== 'https:' || url.port) throw new AddressRefused('A public address must use https on the standard port (no port number).');
  try { endpointHost(`https://${host}`); } catch { throw new AddressRefused('That is not a valid public web name.'); }
  return { kind: 'public', address: `https://${host}`, host, port: 443 };
}

/** A connector with no address of its own: a model vendor's key. Its consumer is the model gateway, and its change goes
 * through the host helper (which can restart the gateway), not through the keeper's own write (ADR-0043). It is not in
 * CONNECTORS: those all have an address, a key file the keeper writes and consumers the keeper restarts. */
export interface HelperConnectorDeclaration {
  id: string;
  label: string;
  vendor: 'openai' | 'mistral';
  consumers: { gateway: true };
  /** The helper requests that apply a change. */
  apply: { set: 'vendor-key.set'; remove: 'vendor-key.remove' };
}
export const HELPER_CONNECTORS: readonly HelperConnectorDeclaration[] = [
  { id: 'openai', label: 'OpenAI', vendor: 'openai', consumers: { gateway: true }, apply: { set: 'vendor-key.set', remove: 'vendor-key.remove' } },
  { id: 'mistral', label: 'Mistral', vendor: 'mistral', consumers: { gateway: true }, apply: { set: 'vendor-key.set', remove: 'vendor-key.remove' } },
];
export function helperConnectorById(id: string): HelperConnectorDeclaration | undefined { return HELPER_CONNECTORS.find(c => c.id === id); }

/** Each vendor's cheapest call that needs a key and reads nothing of the owner's: its list of models. */
export const VENDOR_CHECK_URL: Record<HelperConnectorDeclaration['vendor'], string> = {
  openai: 'https://api.openai.com/v1/models',
  mistral: 'https://api.mistral.ai/v1/models',
};
const VENDOR_BODY_LIMIT = 4 * 1024 * 1024;

/** The Check of a vendor key: `GET <vendor>/v1/models` with the key as a bearer token, through the proxy. It answers 200
 * with a list for a right key and 401 or 403 for a wrong one. The key lives in this call's memory only; the list is never kept. */
export async function checkVendorKey(vendor: HelperConnectorDeclaration['vendor'], input: { key: string; proxyUrl?: string; /** Only the hand-run live probe goes direct; the keeper has no way out but the proxy. */ direct?: boolean; send?: CheckSender }): Promise<CheckOutcome> {
  if (!input.proxyUrl && !input.direct) return 'unreachable';
  const send = input.send ?? undiciSend;
  const dispatcher = input.proxyUrl ? new ProxyAgent(input.proxyUrl) : undefined;
  try {
    const answer = await send(VENDOR_CHECK_URL[vendor], {
      method: 'GET', headers: { authorization: `Bearer ${input.key}`, accept: 'application/json' }, body: '',
      ...(dispatcher ? { dispatcher } : {}), timeoutMs: CHECK_TIMEOUT_MS, maxBytes: VENDOR_BODY_LIMIT });
    if (answer.status === 401 || answer.status === 403) return 'refused';
    if (answer.status !== 200) return 'unexpected';
    try { return Array.isArray((JSON.parse(answer.body) as { data?: unknown } | null)?.data) ? 'ok' : 'unexpected'; }
    // A long list is cut at the size limit: its start still shows the shape.
    catch { return /^\s*\{\s*"(?:object"\s*:\s*"list"|data")/.test(answer.body) ? 'ok' : 'unexpected'; }
  } catch { return 'unreachable'; }
  finally { await dispatcher?.close().catch(() => undefined); }
}
