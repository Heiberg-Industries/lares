import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { join } from 'node:path';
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
    expect(checking.squid).toContain('acl keeper_check_dst dstdomain api.notion.com api.openai.com api.mistral.ai reader.example.com');
  });
  it('refuses a bad port', () => {
    expect(() => generateEgress([agent], { directEndpoints: [{ ip: '192.168.1.20', port: 0 }] })).toThrow();
  });
});

type Row = { name: string; applied_definition?: unknown };
const lifecycleProto = (method: string) => (Object.values(lifecycleModule).find(v => typeof v === 'function' && method in (v as { prototype: object }).prototype) as { prototype: Record<string, (...a: unknown[]) => unknown> }).prototype;
/** A fake keeper: each agent has its own installation binding; `saved` is what the console saved. */
const fakeKeeper = (options: { saved?: unknown; endpoints?: Record<string, string>; bindings?: Record<string, Record<string, string>>; effective?: unknown } = {}) => {
  const self: Record<string, unknown> = {
    connectors: { saved: () => options.saved, classifyStarting: async () => options.effective ?? null },
    connectorEndpoints: () => ({ publicOnly: options.endpoints ?? {} }),
    config: { egress: { endpoints: {} }, bindings: Object.fromEntries(Object.entries(options.bindings ?? {}).map(([n, env]) => [n, { environment: env, secrets: {} }])), defaultBindings: {} },
  };
  for (const m of ['mountsKey', 'installationBinding', 'startingValueFor', 'appliedBindingHolds', 'composeMounts']) self[m] = (...a: unknown[]) => lifecycleProto(m)[m]!.apply(self, a);
  return self;
};
const holder = (name: string, role = 'chief-of-staff') => ({ name, role, bindings: { secrets: { KARAKEEP_API_KEY_FILE: '/run/key' } } });
const appliedRow = (name: string, role: string): Row => ({ name, applied_definition: { name, role, model: 'm', grants: [] } });

describe('key-bound egress before the first console save', () => {
  const keyBound = (start: string | undefined, saved: unknown, endpoints: Record<string, string> = {}) =>
    lifecycleProto('keyBoundEndpoints')['keyBoundEndpoints']!.call(fakeKeeper({ saved, endpoints, bindings: { chief: start ? { KARAKEEP_URL: start } : {} } }), holder('chief')) as string[];
  it('opens the starting host when nothing was saved', () => expect(keyBound('https://k.example.com', undefined)).toEqual(['https://k.example.com']));
  it('leaves a private starting address off the proxy rule', () => expect(keyBound('https://bookmarks.lan', undefined)).toEqual([]));
  it('lets a saved (even disconnected) entry replace the starting value', () => expect(keyBound('https://k.example.com', { address: null })).toEqual([]));
  it("never uses another agent's starting value", () => {
    const keeper = fakeKeeper({ bindings: { other: { KARAKEEP_URL: 'https://other.example.com' } } });
    expect(lifecycleProto('keyBoundEndpoints')['keyBoundEndpoints']!.call(keeper, holder('chief'))).toEqual([]);
  });
  it('keeps the opening of an agent still running on the old role that mounted the key', () => {
    const keeper = fakeKeeper({ bindings: { chief: { KARAKEEP_URL: 'https://k.example.com' } } });
    const newRole = { name: 'chief', role: 'creative', bindings: { secrets: {} } };
    const row = appliedRow('chief', 'chief-of-staff');
    (keeper.config as { bindings: Record<string, unknown> }).bindings.chief = { role: 'chief-of-staff', mounts: [], environment: { KARAKEEP_URL: 'https://k.example.com' }, secrets: { KARAKEEP_API_KEY_FILE: '/run/key' } };
    expect(lifecycleProto('keyBoundEndpoints')['keyBoundEndpoints']!.call(keeper, newRole, row)).toEqual(['https://k.example.com']);
    expect(lifecycleProto('keyBoundEndpoints')['keyBoundEndpoints']!.call(keeper, newRole, undefined)).toEqual([]);
  });
  it("reads what the running agent mounts when its own binding has already moved to the new role", () => {
    const keeper = fakeKeeper();
    (keeper.config as { bindings: Record<string, unknown>; composeFile: string }).bindings.chief = { role: 'creative', mounts: [], environment: { KARAKEEP_URL: 'https://k.example.com' }, secrets: {} };
    const dir = mkdtempSync(join(tmpdir(), 'lares-compose-'));
    (keeper.config as { composeFile: string }).composeFile = join(dir, 'compose.yml');
    const moved = { name: 'chief', role: 'creative', bindings: { secrets: {} } };
    const run = () => lifecycleProto('keyBoundEndpoints')['keyBoundEndpoints']!.call(keeper, moved, appliedRow('chief', 'chief-of-staff'));
    // Nothing started yet: no file, nothing to keep open.
    expect(run()).toEqual([]);
    writeFileSync(join(dir, 'compose.yml'), 'services:\n  lares-chief:\n    environment:\n      KARAKEEP_API_KEY_FILE: /run/key\n');
    expect(run()).toEqual(['https://k.example.com']);
    writeFileSync(join(dir, 'compose.yml'), 'services:\n  lares-chief:\n    environment: {}\n');
    expect(run()).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
  it('keeps the opening of an old-role agent whose key mount the console added', () => {
    const keeper = fakeKeeper({ saved: { address: { address: 'https://k.example.com', kind: 'public' } }, endpoints: { KARAKEEP_URL: 'https://k.example.com' } });
    const newRole = { name: 'chief', role: 'creative', bindings: { secrets: {} } };
    expect(lifecycleProto('keyBoundEndpoints')['keyBoundEndpoints']!.call(keeper, newRole, appliedRow('chief', 'chief-of-staff'))).toEqual(['https://k.example.com']);
    expect(lifecycleProto('keyBoundEndpoints')['keyBoundEndpoints']!.call(keeper, newRole, appliedRow('chief', 'creative'))).toEqual([]);
  });
});

describe('direct egress for a private starting address', () => {
  const direct = async (effective: unknown, saved?: unknown, name = 'chief') => {
    const keeper = fakeKeeper({ saved, effective, bindings: { chief: { KARAKEEP_URL: 'http://192.168.1.20:8080' } } });
    return lifecycleProto('startingDirectEndpoints')['startingDirectEndpoints']!.call(keeper, holder(name));
  };
  it('opens the address and port of a private starting value', async () =>
    expect(await direct({ kind: 'private', ip: '192.168.1.20', port: 8080 })).toEqual([{ ip: '192.168.1.20', port: 8080 }]));
  it('opens nothing for a public starting value', async () => expect(await direct({ kind: 'public', port: 443 })).toEqual([]));
  it('opens nothing once the console saved an entry', async () =>
    expect(await direct({ kind: 'private', ip: '192.168.1.20', port: 80 }, { address: null })).toEqual([]));
  it("opens nothing for an agent whose own binding gives no address", async () =>
    expect(await direct({ kind: 'private', ip: '192.168.1.20', port: 8080 }, undefined, 'art')).toEqual([]));
});

describe('a private starting address is open for its own agent only', () => {
  it('writes the rule with that agent as the source', () => {
    const e = generateEgress([{ name: 'chief', address: '10.9.0.2', grants: [], directEndpoints: [{ ip: '192.168.1.20', port: 8080 }] }, { name: 'art', address: '10.9.0.3', grants: [] }]);
    expect(e.nft).toContain('ip saddr 10.9.0.2 ip daddr 192.168.1.20 tcp dport 8080 accept');
    expect(e.nft).not.toContain('10.9.0.3 ip daddr 192.168.1.20');
  });
});

describe('the check marker reaches the disk before the network opens', () => {
  it('writes the marker with the forcing helper, then seals, then runs', () => {
    const src = readFileSync(new URL('../lib/lifecycle.ts', import.meta.url), 'utf8');
    const body = src.slice(src.indexOf('withCheckRoute<T>'));
    const marker = body.indexOf('atomic(this.checkMarker');
    expect(marker).toBeGreaterThan(-1);
    expect(marker).toBeLessThan(body.indexOf('await this.seal()'));
    expect(body.slice(0, body.indexOf('await this.seal()'))).not.toContain('writeFileSync(this.checkMarker');
  });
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

describe('reading the CRM field metadata', () => {
  const obj = (nameSingular: string, fields: unknown[]) => ({ nameSingular, fields });
  const crm = () => CONNECTORS.find(c => c.id === 'crm')!;
  it('reads the objects answer, asks for a longer answer than a Check does, and reads a long one', async () => {
    const fields = Array.from({ length: 300 }, (_, i) => ({ name: `f${i}`, label: `F${i}`, type: 'TEXT', objectMetadataId: 'x' }));
    const body = JSON.stringify({ data: [obj('person', fields)], pageInfo: { hasNextPage: false } });
    let maxBytes: number | undefined; let url = '';
    const out = await crm().listFields!({ address: 'https://c.example.com', key: 'k', kind: 'public', choice: 'twenty', send: async (u, init) => { url = u; maxBytes = init.maxBytes; return { status: 200, body }; } });
    expect(url).toBe('https://c.example.com/rest/metadata/objects');
    expect(body.length).toBeGreaterThan(4096);
    expect(maxBytes).toBeGreaterThan(body.length);
    expect(out).toHaveLength(300);
    expect(out![0]!.object).toBe('person');
  });
  it('follows pageInfo to the next page and skips objects it does not map', async () => {
    const urls: string[] = [];
    const pages = [
      { data: [obj('person', [{ name: 'a', label: 'A', type: 'TEXT' }]), obj('note', [{ name: 'n', label: 'N', type: 'TEXT' }])], pageInfo: { hasNextPage: true, endCursor: 'c1' } },
      { data: [obj('company', [{ name: 'b', label: 'B', type: 'TEXT' }])], pageInfo: { hasNextPage: false, endCursor: null } },
    ];
    const out = await crm().listFields!({ address: 'https://c.example.com', key: 'k', kind: 'public', choice: 'twenty', send: async (u) => { urls.push(u); return { status: 200, body: JSON.stringify(pages[urls.length - 1]) }; } });
    expect(urls[1]).toBe('https://c.example.com/rest/metadata/objects?starting_after=c1');
    expect(out!.map(f => `${f.object}.${f.name}`)).toEqual(['person.a', 'company.b']);
  });
  it('is unreadable when the answer is the old fields shape', async () => {
    const out = await crm().listFields!({ address: 'https://c.example.com', key: 'k', kind: 'public', choice: 'twenty', send: async () => ({ status: 200, body: JSON.stringify({ data: { fields: [] } }) }) });
    expect(out).toBeNull();
  });

  it('keeps a non-ASCII option value whole when a chunk ends inside the character', async () => {
    const body = Buffer.from(JSON.stringify({ data: [obj('person', [{ name: 'state', label: 'State', type: 'SELECT', options: [{ id: 'o', value: 'Intéressé', label: 'Intéressé', position: 0, color: 'blue' }] }])], pageInfo: { hasNextPage: false } }));
    const cut = body.indexOf(Buffer.from('é')) + 1;
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write(body.subarray(0, cut));
      setTimeout(() => res.end(body.subarray(cut)), 50);
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address() as { port: number };
      const out = await crm().listFields!({ address: `http://127.0.0.1:${port}`, key: 'k', kind: 'private', choice: 'twenty' } as any);
      expect(out?.[0]?.options).toEqual([{ value: 'Intéressé', label: 'Intéressé' }]);
    } finally { server.close(); }
  });
});
