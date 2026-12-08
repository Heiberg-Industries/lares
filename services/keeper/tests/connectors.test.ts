import { describe, expect, it } from 'vitest';
import { classifyAddress, AddressRefused, CONNECTORS, keyProblem } from '../lib/connectors.js';
import { generateEgress } from '../lib/egress.js';
import * as lifecycleModule from '../lib/lifecycle.js';

const resolve = async (name: string) => (name === 'worker.lan' || name === 'worker' ? '192.168.1.20' : name === 'sneaky.lan' ? '8.8.8.8' : undefined);

describe('connector addresses', () => {
  it('accepts a public https name with no port', async () => {
    expect(await classifyAddress('https://reader.example.com/', resolve)).toMatchObject({ kind: 'public', address: 'https://reader.example.com', port: 443 });
  });
  it.each(['http://reader.example.com', 'https://reader.example.com:8443', 'https://user:pw@reader.example.com', 'https://reader.example.com/x', 'https://8.8.8.8', 'ftp://reader.example.com', 'not a url', 'https://[::1]'])('refuses %s', async value => {
    await expect(classifyAddress(value, resolve)).rejects.toBeInstanceOf(AddressRefused);
  });
  it('allows http on a private number, with its own port', async () => {
    expect(await classifyAddress('http://10.0.0.5:8080', resolve)).toMatchObject({ kind: 'private', ip: '10.0.0.5', port: 8080, address: 'http://10.0.0.5:8080' });
  });
  it('resolves private names and refuses a private-looking name that resolves publicly', async () => {
    expect(await classifyAddress('http://worker.lan:3000', resolve)).toMatchObject({ kind: 'private', ip: '192.168.1.20', port: 3000 });
    expect(await classifyAddress('http://worker', resolve)).toMatchObject({ kind: 'private', ip: '192.168.1.20', port: 80 });
    await expect(classifyAddress('http://sneaky.lan', resolve)).rejects.toBeInstanceOf(AddressRefused);
  });
  it('checks keys', () => {
    expect(keyProblem('')).toBeTruthy(); expect(keyProblem('a b')).toBeTruthy(); expect(keyProblem('a\nb')).toBeTruthy(); expect(keyProblem('abc123')).toBeUndefined();
  });
});

describe('the Readability check', () => {
  const readability = CONNECTORS.find(c => c.id === 'readability')!;
  const run = (status: number, body: string) => readability.check({ address: 'https://r.example.com', key: 'k', kind: 'public', send: async () => ({ status, body }) });
  it('maps answers', async () => {
    expect(await run(400, '{"error":"bad json"}')).toBe('ok');
    expect(await run(401, '{"error":"unauthorized"}')).toBe('refused');
    expect(await run(200, '{}')).toBe('unexpected');
    expect(await run(400, 'html')).toBe('unexpected');
    expect(await readability.check({ address: 'https://r.example.com', key: 'k', kind: 'public', send: async () => { throw new Error('down'); } })).toBe('unreachable');
  });
  it('sends the key only in the header and never a page to fetch', async () => {
    let seen: { url: string; headers: Record<string, string>; body: string } | undefined;
    await readability.check({ address: 'http://10.0.0.5:8080', key: 'secret-key', kind: 'private', send: async (url, init) => { seen = { url, headers: init.headers, body: init.body }; return { status: 400, body: '{"error":"bad json"}' }; } });
    expect(seen).toEqual({ url: 'http://10.0.0.5:8080/extract', headers: { 'content-type': 'application/json', 'x-readability-token': 'secret-key' }, body: '{' });
  });
});

describe('the Karakeep check', () => {
  const karakeep = CONNECTORS.find(c => c.id === 'karakeep')!;
  const run = (status: number, body: string) => karakeep.check({ address: 'https://k.example.com', key: 'k', kind: 'public', send: async () => ({ status, body }) });
  it('maps answers', async () => {
    expect(await run(200, '{"id":"u1","name":"A"}')).toBe('ok');
    expect(await run(401, '{"message":"no"}')).toBe('refused');
    expect(await run(200, '<html>')).toBe('unexpected');
    expect(await run(500, '')).toBe('unexpected');
    expect(await karakeep.check({ address: 'https://k.example.com', key: 'k', kind: 'public', send: async () => { throw new Error('down'); } })).toBe('unreachable');
  });
  it('makes one who-am-I call with the key in the header and reads no bookmark', async () => {
    const seen: { url: string; method?: string; headers: Record<string, string> }[] = [];
    await karakeep.check({ address: 'http://10.0.0.5:3000', key: 'secret-key', kind: 'private', send: async (url, init) => { seen.push({ url, method: init.method, headers: init.headers }); return { status: 200, body: '{"id":"u"}' }; } });
    expect(seen).toEqual([{ url: 'http://10.0.0.5:3000/api/v1/users/me', method: 'GET', headers: { authorization: 'Bearer secret-key', accept: 'application/json' } }]);
  });
  it('is consumed through the key binding and keeps its key file on disconnect', () => {
    expect(karakeep).toMatchObject({ addressEnv: 'KARAKEEP_URL', keyFile: 'karakeep-api-key', consumers: { keyBinding: 'KARAKEEP_API_KEY_FILE' }, disconnectable: true, keepKeyFile: true });
  });
});

describe('egress for connector addresses', () => {
  it('opens a key-bound connector host for the agent that consumes it', () => {
    const e = generateEgress([{ name: 'chief', address: '10.9.0.2', grants: [], connectorEndpoints: ['https://k.example.com'] }]);
    expect(e.perAgent.chief).toContain('k.example.com');
    expect(() => generateEgress([{ name: 'chief', address: '10.9.0.2', grants: [], connectorEndpoints: ['http://k.example.com'] }])).toThrow();
  });
  const agent = { name: 'chief', address: '10.9.0.2', grants: [{ capability: 'read_url', scope: 'read' }] };
  it('opens one private address and port in the firewall, and nothing else', () => {
    const e = generateEgress([agent], { directEndpoints: [{ ip: '192.168.1.20', port: 3000 }] });
    expect(e.nft).toContain('ip daddr 192.168.1.20 tcp dport 3000 accept');
    expect(e.nft).not.toContain('ip daddr 192.168.1.20 accept');
  });
  it('gives the keeper a temporary check host only when asked', () => {
    const plain = generateEgress([agent], { keeper: { address: '10.9.0.9' } });
    const checking = generateEgress([agent], { keeper: { address: '10.9.0.9', checkHosts: ['reader.example.com'] } });
    expect(plain.squid).not.toContain('reader.example.com');
    expect(checking.squid).toContain('acl keeper_check_dst dstdomain api.notion.com reader.example.com');
  });
  it('refuses a bad port', () => {
    expect(() => generateEgress([agent], { directEndpoints: [{ ip: '192.168.1.20', port: 0 }] })).toThrow();
  });
});

describe('key-bound egress before the first console save', () => {
  const keyBound = (start: string | undefined, saved: unknown, endpoints: Record<string, string> = {}) => {
    const lifecycle = Object.values(lifecycleModule).find(v => typeof v === 'function' && 'keyBoundEndpoints' in (v as { prototype: object }).prototype) as { prototype: Record<string, (a: unknown) => string[]> };
    const self = { connectors: { saved: () => saved }, connectorEndpoints: () => ({ publicOnly: endpoints }), startingValue: () => start };
    return lifecycle.prototype.keyBoundEndpoints!.call(self, { bindings: { secrets: { KARAKEEP_API_KEY_FILE: '/run/key' } } });
  };
  it('opens the starting host when nothing was saved', () => expect(keyBound('https://k.example.com', undefined)).toEqual(['https://k.example.com']));
  it('leaves a private starting address off the proxy rule', () => expect(keyBound('https://bookmarks.lan', undefined)).toEqual([]));
  it('lets a saved (even disconnected) entry replace the starting value', () => expect(keyBound('https://k.example.com', { address: null })).toEqual([]));
});

describe('direct egress for a private starting address', () => {
  const direct = async (effective: unknown, saved?: unknown) => {
    const lifecycle = Object.values(lifecycleModule).find(v => typeof v === 'function' && 'startingDirectEndpoints' in (v as { prototype: object }).prototype) as { prototype: Record<string, () => Promise<unknown>> };
    const self = { connectors: { saved: () => saved, effective: async (id: string) => id === 'karakeep' ? effective : null } };
    return lifecycle.prototype.startingDirectEndpoints!.call(self);
  };
  it('opens the address and port of a private starting value', async () =>
    expect(await direct({ kind: 'private', ip: '192.168.1.20', port: 8080 })).toEqual([{ ip: '192.168.1.20', port: 8080 }]));
  it('opens nothing for a public starting value', async () => expect(await direct({ kind: 'public', port: 443 })).toEqual([]));
  it('opens nothing once the console saved an entry', async () =>
    expect(await direct({ kind: 'private', ip: '192.168.1.20', port: 80 }, { address: null })).toEqual([]));
});

describe('the Karakeep key mount for the default agent (ADR-0033)', () => {
  type Fn = (...a: unknown[]) => unknown;
  const proto = () => (Object.values(lifecycleModule).find(v => typeof v === 'function' && 'withConsoleKeyMounts' in (v as { prototype: object }).prototype) as { prototype: Record<string, Fn> }).prototype;
  const base = { role: 'chief-of-staff', environment: {}, mounts: [], secrets: {} } as never;
  const mount = (role: string, binding: unknown, saved: unknown) =>
    proto().withConsoleKeyMounts!.call({ connectors: { saved: (id: string) => id === 'karakeep' ? saved : undefined }, paths: { secretsDir: '/srv/secrets' } }, role, binding) as { secrets: Record<string, string> } | undefined;
  it('mounts the key in a fresh chief agent once Karakeep is saved from the console', () => {
    expect(mount('chief-of-staff', base, { address: { address: 'https://k.example.com' } })?.secrets).toEqual({ KARAKEEP_API_KEY_FILE: '/srv/secrets/karakeep-api-key' });
  });
  it('mounts nothing before a console save, for another role, or with no installation binding', () => {
    expect(mount('chief-of-staff', base, undefined)?.secrets).toEqual({});
    expect(mount('creative', { ...(base as object), role: 'creative' }, { address: { address: 'https://k.example.com' } })?.secrets).toEqual({});
    expect(mount('chief-of-staff', undefined, { address: { address: 'https://k.example.com' } })).toBeUndefined();
  });
  it('takes the mount away again on Disconnect, even one the installation file set', () => {
    const bound = { ...(base as object), secrets: { KARAKEEP_API_KEY_FILE: '/x', NOTION_TOKEN_FILE: '/n' } } as never;
    expect(mount('chief-of-staff', bound, { address: null })?.secrets).toEqual({ NOTION_TOKEN_FILE: '/n' });
  });
  it('counts every agent of the role as a consumer, so Save and Disconnect restart the chief agent', async () => {
    const karakeep = CONNECTORS.find(c => c.id === 'karakeep')!;
    const self = { render: async () => ({ agents: [{ name: 'chief', role: 'chief-of-staff', bindings: base }, { name: 'art', role: 'creative' }] }), rows: async () => [], appliedBindingHolds: () => false };
    expect(await proto().consumersOf!.call(self, karakeep)).toEqual(['chief']);
  });
});

describe('the CRM connector (Twenty first)', () => {
  const crm = CONNECTORS.find(c => c.id === 'crm')!;
  const run = (status: number, body: string, choice: string | null = 'twenty') => crm.check({ address: 'https://crm.example.com', key: 'k', kind: 'public', ...(choice ? { choice } : {}), send: async () => ({ status, body }) });
  it('is declared with neutral names, the crm capability and one choice', () => {
    expect(crm).toMatchObject({ addressEnv: 'CRM_BASE_URL', keyFile: 'crm-key', consumers: { capability: 'crm', keyBinding: 'CRM_KEY_FILE' }, choices: [{ id: 'twenty', label: 'Twenty' }], restartsSync: true, disconnectable: true });
  });
  it('maps Twenty answers', async () => {
    expect(await run(200, '{"data":{"people":[]}}')).toBe('ok');
    expect(await run(200, '{}')).toBe('unexpected');
    expect(await run(200, '[]')).toBe('unexpected');
    expect(await run(200, '{"error":"bad gateway"}')).toBe('unexpected');
    expect(await run(200, '{"data":{"people":[{"id":"a","name":{"firstName":"A"')).toBe('ok');
    expect(await run(401, '{"messages":["no"]}')).toBe('refused');
    expect(await run(403, '')).toBe('refused');
    // A damaged copy of a real key, as a real Twenty answered it.
    expect(await run(400, '{"statusCode":400,"messages":["Unknown token error."],"error":"INVALID_INPUT"}')).toBe('refused');
    expect(await run(400, '{"statusCode":400,"messages":["limit is invalid"],"error":"INVALID_INPUT"}')).toBe('unexpected');
    expect(await run(400, 'html')).toBe('unexpected');
    expect(await run(200, '<html>')).toBe('unexpected');
    expect(await run(500, '')).toBe('unexpected');
    expect(await crm.check({ address: 'https://crm.example.com', key: 'k', kind: 'public', choice: 'twenty', send: async () => { throw new Error('down'); } })).toBe('unreachable');
  });
  it('knows no other CRM yet, so an unknown or missing choice is not a pass', async () => {
    expect(await run(200, '{}', 'pipedrive')).toBe('unexpected');
    expect(await run(200, '{}', null)).toBe('unexpected');
  });
  it('makes one one-row read of a standard object with the key as a bearer token and nothing else', async () => {
    const seen: { url: string; method?: string; headers: Record<string, string>; body: string }[] = [];
    await crm.check({ address: 'http://10.0.0.5:3000', key: 'secret-key', kind: 'private', choice: 'twenty', send: async (url, init) => { seen.push({ url, method: init.method, headers: init.headers, body: init.body }); return { status: 200, body: '{}' }; } });
    expect(seen).toEqual([{ url: 'http://10.0.0.5:3000/rest/people?limit=1', method: 'GET', headers: { authorization: 'Bearer secret-key', accept: 'application/json' }, body: '' }]);
  });
});

describe('the CRM key mount (capability holders only)', () => {
  type Fn = (...a: unknown[]) => unknown;
  const proto = () => (Object.values(lifecycleModule).find(v => typeof v === 'function' && 'withConsoleKeyMounts' in (v as { prototype: object }).prototype) as { prototype: Record<string, Fn> }).prototype;
  const base = { role: 'chief-of-staff', environment: {}, mounts: [], secrets: {} } as never;
  const holder = { grants: [{ capability: 'crm', scope: 'read' }] };
  const mount = (definition: unknown, saved: unknown) =>
    proto().withConsoleKeyMounts!.call({ connectors: { saved: (id: string) => id === 'crm' ? saved : undefined }, paths: { secretsDir: '/srv/secrets' } }, 'chief-of-staff', base, definition) as { secrets: Record<string, string> };
  it('mounts the key in an agent that holds the crm capability once a CRM is saved from the console', () => {
    expect(mount(holder, { address: { address: 'https://crm.example.com' }, choice: 'twenty' }).secrets).toEqual({ CRM_KEY_FILE: '/srv/secrets/crm-key' });
  });
  it('mounts nothing for an agent without the capability, with scope none, or before a save', () => {
    expect(mount({ grants: [] }, { address: { address: 'x' } }).secrets).toEqual({});
    expect(mount({ grants: [{ capability: 'crm', scope: 'none' }] }, { address: { address: 'x' } }).secrets).toEqual({});
    expect(mount(holder, undefined).secrets).toEqual({});
  });
  it('takes the mount away on Disconnect', () => {
    const bound = { ...(base as object), secrets: { CRM_KEY_FILE: '/x' } } as never;
    const result = proto().withConsoleKeyMounts!.call({ connectors: { saved: () => ({ address: null }) }, paths: { secretsDir: '/srv/secrets' } }, 'chief-of-staff', bound, holder) as { secrets: Record<string, string> };
    expect(result.secrets).toEqual({});
  });
});
