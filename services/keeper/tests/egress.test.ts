import { expect, it } from 'vitest';
import { generateEgress, type EgressAgent } from '../lib/egress.js';
const agent: EgressAgent = { name: 'alpha', address: '172.18.0.40', grants: [] };
it('seals bare agents and grants/revokes vendor and enabled door access by source', () => {
  const bare = generateEgress([agent]);
  expect(bare.perAgent.alpha).toEqual([]);
  expect(bare.squid).not.toContain('http_access allow');
  expect(bare.nft).toContain('172.18.0.40');
  expect(bare.nft).toContain('counter drop');
  const result = generateEgress([{ ...agent, grants: [{ capability: 'notion', scope: 'read' }], doors: [{ kind: 'slack', enabled: true }, { kind: 'telegram', enabled: false }] }]);
  expect(result.perAgent.alpha).toEqual(['.slack-files.com', '.slack.com', 'api.notion.com']);
  expect(result.squid).toContain('acl src_alpha src 172.18.0.40');
  expect(result.squid).toContain('http_access allow CONNECT src_alpha dst_alpha SSL_ports');
  expect(generateEgress([{ ...agent, grants: [{ capability: 'notion', scope: 'none' }] }]).perAgent.alpha).toEqual([]);
});
it('resolves only granted configured endpoints and explicit infrastructure', () => {
  const options = { endpoints: { READABILITY_URL: 'https://reader.example.org/extract', CRM_BASE_URL: 'https://crm.example.org' } };
  expect(generateEgress([agent], options).perAgent.alpha).toEqual([]);
  expect(generateEgress([{ ...agent, grants: [{ capability: 'read_url', scope: 'read' }], infrastructureHosts: ['gateway.example.org'] }], options).perAgent.alpha).toEqual(['gateway.example.org', 'reader.example.org']);
});
it('rejects config injection, duplicate sources, malformed addresses, hosts and scopes', () => {
  for (const name of ['x\nhttp_access allow all', '__proto__', 'x y']) expect(() => generateEgress([{ ...agent, name }])).toThrow();
  for (const address of ['0.0.0.0/0', '999.1.1.1', '172.18.0.40\naccept']) expect(() => generateEgress([{ ...agent, address }])).toThrow();
  for (const host of ['.com', '*.example.org', 'https://x.org', 'x.org:443', 'x.org\nallow all']) expect(() => generateEgress([{ ...agent, infrastructureHosts: [host] }])).toThrow();
  expect(() => generateEgress([agent, { ...agent, name: 'beta' }])).toThrow();
  expect(() => generateEgress([{ ...agent, grants: [{ capability: 'notion', scope: 'invalid' }] }])).toThrow();
  expect(() => generateEgress([agent], { legacyConsumers: [{ name: 'old', address: agent.address, hosts: ['api.github.com'] }] })).toThrow();
  expect(() => generateEgress([agent], { directDestinations: ['0.0.0.0/0'] })).toThrow();
  for (const capability of ['missing', 'constructor', '__proto__']) expect(() => generateEgress([{ ...agent, grants: [{ capability, scope: 'read' }] }])).toThrow();
  for (const url of ['http://reader.example.org', 'https://reader.example.org:8443', 'https://user:secret@reader.example.org', 'https://reader.example.org\nallow']) {
    expect(() => generateEgress([{ ...agent, grants: [{ capability: 'read_url', scope: 'read' }] }], { endpoints: { READABILITY_URL: url } })).toThrow();
  }
});
it('is deterministic and keeps retained consumers source-scoped', () => {
  const options = { legacyConsumers: [{ name: 'sync', address: '172.18.0.11', hosts: ['api.github.com', 'api.notion.com'] }], internalNetworks: ['172.18.0.0/16'], directDestinations: ['192.0.2.8'] };
  const result = generateEgress([agent], options);
  expect(result.squid).toContain('http_access allow CONNECT src_sync dst_sync SSL_ports');
  expect(result.squid).not.toContain('http_access allow CONNECT dst_sync');
  expect(result.nft).toContain('ip saddr != { 172.18.0.11, 172.18.0.40 } accept');
  expect(result.nft).toContain('ip daddr 192.0.2.8 accept');
  expect(result.nft).not.toContain('flush');
  expect(result.nft.split('\n').slice(1, 4)).toEqual(['add table inet lares_egress', 'delete table inet lares_egress', 'table inet lares_egress {']);
  expect(result.nft.match(/delete table/g)).toHaveLength(2);
  const bridge = result.nft.split('table bridge lares_egress {')[1]!;
  expect(bridge).toContain('ether type != ip accept');
  expect(bridge).toContain('ether type ip ip saddr != { 172.18.0.11, 172.18.0.40 } accept');
  expect(bridge).toContain('ct state established,related accept');
  expect(bridge).toContain('ip daddr 192.0.2.8 accept');
  expect(bridge).toContain('udp dport 53 accept');
  expect(bridge).toContain('tcp dport 53 accept');
  expect(bridge).toContain('counter drop');
  expect(result).toEqual(generateEgress([agent], options));
});

it('canonicalizes overlapping domains inside each Squid ACL without losing metadata', () => {
  const result = generateEgress([{ ...agent, grants: [{ capability: 'gmail', scope: 'read' }, { capability: 'transit', scope: 'read' }], outsideHosts: ['places.googleapis.com', 'maps.googleapis.com'] }]);
  expect(result.perAgent.alpha).toContain('.googleapis.com');
  expect(result.perAgent.alpha).toContain('places.googleapis.com');
  const domains = result.squid.split('\n').find(line => line.startsWith('acl dst_alpha '))!.split(' ').slice(3);
  expect(domains).toContain('.googleapis.com');
  expect(domains).not.toContain('places.googleapis.com');
  expect(domains).not.toContain('maps.googleapis.com');
  expect(domains).toContain('api.entur.io');
});
it(': another agent\'s retired grant gives it no hosts and never widens anything; the named agent stays strict', () => {
  const old: EgressAgent = { name: 'beta', address: '172.18.0.41', grants: [{ capability: 'atlas', scope: 'read' }, { capability: 'notion', scope: 'read' }] };
  const bare = generateEgress([agent, { ...old, grants: [{ capability: 'notion', scope: 'read' }] }]);
  const out = generateEgress([agent, old], { tolerateUnknownGrantsFor: new Set(['beta']) });
  expect(out.skipped).toEqual([{ agent: 'beta', capability: 'atlas' }]);
  expect(out.perAgent).toEqual(bare.perAgent);
  expect(out.squid).toBe(bare.squid);
  expect(out.nft).toBe(bare.nft);
  expect(() => generateEgress([agent, old])).toThrow('Unknown egress capability: atlas (granted by beta)');
  expect(() => generateEgress([agent, old], { tolerateUnknownGrantsFor: new Set(['alpha']) })).toThrow('Unknown egress capability: atlas (granted by beta)');
});

it('opens an agent\'s outside tool hosts and validates them like every other host', () => {
  const result = generateEgress([{ ...agent, outsideHosts: ['tools.example.org'] }]);
  expect(result.perAgent.alpha).toEqual(['tools.example.org']);
  expect(result.squid).toContain('acl dst_alpha dstdomain tools.example.org');
  expect(generateEgress([agent]).perAgent.alpha).toEqual([]);
  for (const host of ['10.0.0.5', 'https://x.org', 'x.org:443', 'localhost', 'x.org\nallow all']) {
    expect(() => generateEgress([{ ...agent, outsideHosts: [host] }])).toThrow();
  }
});

// The subset of Squid's ordered http_access evaluation the generator emits (as in egress-parity.test.ts).
function allows(conf: string, source: string, host: string, port = 443): boolean {
  const acls = new Map<string, { kind: string; values: string[] }>();
  for (const line of conf.split('\n')) {
    const t = line.trim().split(/\s+/);
    if (t[0] === 'acl') acls.set(t[1], { kind: t[2], values: t.slice(3) });
    if (t[0] !== 'http_access') continue;
    const matches = t.slice(2).every(name => {
      if (name === 'all') return true;
      const acl = acls.get(name)!;
      if (acl.kind === 'src') return acl.values.includes(source);
      if (acl.kind === 'port') return acl.values.includes(String(port));
      if (acl.kind === 'method') return true;
      return acl.values.some(h => h.startsWith('.') ? host === h.slice(1) || host.endsWith(h) : host === h);
    });
    if (matches) return t[1] === 'allow';
  }
  return false;
}
it('lets the keeper\'s own address reach api.notion.com:443 on a fresh install, and widens nothing else', () => {
  // A fresh install: no agent yet, the outside route on the keeper's address with no hosts.
  const keeper = '172.30.0.253';
  const fresh = { endpoints: {}, legacyConsumers: [{ name: 'outside-route', address: keeper, hosts: [] }],
    internalNetworks: ['172.30.0.0/24'], directDestinations: [], infrastructureHosts: [] };
  const without = generateEgress([], fresh);
  const result = generateEgress([], { ...fresh, keeper: { address: keeper } });
  expect(result.squid).toContain(`acl keeper_check_src src ${keeper}`);
  expect(result.squid).toContain('acl keeper_check_dst dstdomain api.notion.com');
  expect(result.squid).toContain('http_access allow CONNECT keeper_check_src keeper_check_dst SSL_ports');
  // Before the final deny, exactly one deny, so the outside route's stage header still has its one anchor.
  expect(result.squid.split('http_access deny all')).toHaveLength(2);
  expect(result.squid.indexOf('keeper_check_src keeper_check_dst')).toBeLessThan(result.squid.indexOf('http_access deny all'));
  expect(allows(without.squid, keeper, 'api.notion.com')).toBe(false);
  expect(allows(result.squid, keeper, 'api.notion.com')).toBe(true);
  // The two model vendors' own API names, for the Check of their keys, and nothing wider.
  expect(allows(without.squid, keeper, 'api.openai.com')).toBe(false);
  for (const host of ['api.openai.com', 'api.mistral.ai']) expect(allows(result.squid, keeper, host)).toBe(true);
  for (const host of ['openai.com', 'platform.openai.com', 'mistral.ai', 'console.mistral.ai', 'api.openai.com.example.org'])
    expect(allows(result.squid, keeper, host)).toBe(false);
  for (const host of ['notion.com', 'www.notion.so', 'files.notion.com', 'api.notion.com.example.org', 'example.org'])
    expect(allows(result.squid, keeper, host)).toBe(false);
  expect(allows(result.squid, keeper, 'api.notion.com', 80)).toBe(false);
  // Only these three lines are new; the firewall is unchanged and no consumer gains a host.
  const added = result.squid.split('\n').filter(line => !without.squid.split('\n').includes(line));
  expect(added).toEqual([`acl keeper_check_src src ${keeper}`, 'acl keeper_check_dst dstdomain api.notion.com api.openai.com api.mistral.ai',
    'http_access allow CONNECT keeper_check_src keeper_check_dst SSL_ports']);
  expect(result.nft).toBe(without.nft);
  expect(result.perAgent).toEqual({});
});
it('changes no agent\'s rules and never gives the keeper rule to an agent or managed service address', () => {
  const keeper = '172.18.0.11';
  const options = { legacyConsumers: [{ name: 'outside-route', address: keeper, hosts: [] }] };
  const before = generateEgress([agent], options), after = generateEgress([agent], { ...options, keeper: { address: keeper } });
  expect(after.perAgent).toEqual(before.perAgent);
  expect(after.squid.split('\n').filter(line => line.includes('_alpha'))).toEqual(before.squid.split('\n').filter(line => line.includes('_alpha')));
  expect(allows(after.squid, agent.address, 'api.notion.com')).toBe(false);
  expect(after.nft).toBe(before.nft);
  expect(() => generateEgress([agent], { keeper: { address: agent.address } })).toThrow(/keeper's address/);
  expect(() => generateEgress([], { managedServices: [{ name: 'notion-sync', address: keeper, hosts: [] }], keeper: { address: keeper } })).toThrow(/keeper's address/);
  for (const address of ['0.0.0.0/0', '172.18.0.11\nhttp_access allow all', 'keeper']) expect(() => generateEgress([], { keeper: { address } })).toThrow();
});
