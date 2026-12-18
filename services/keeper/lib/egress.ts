// Pure generation: no host writes, reloads or ruleset flushing. The audited
// lifecycle owns integration; the installation supplies its retained services
// and existing internal/direct exceptions. Squid tightens current agents by source;
// nft deliberately retains the existing global direct-destination exception shape.
//
// The hosts this file allows ultimately trace back to `integrations/<id>/integration.json`
// (loaded via `@lares/agent-kit/integration-manifest`), which is checked against
// `CAPABILITY_DOCS`'s `hosts` below rather than read here — there is exactly one allow-list
// path, and `tests/egress-from-manifest.test.ts` pins that the two never disagree.
import { isIP } from 'node:net';
import { CAPABILITY_DOCS, docFor, hostsFor } from '@lares/agent-kit/persona';
import { SCOPES } from '@lares/agent-kit/manifest';

export interface EgressAgent {
  name: string;
  address: string;
  grants: readonly { capability: string; scope: string }[];
  doors?: readonly { kind: 'slack' | 'telegram'; enabled: boolean }[];
  /** Explicit runtime dependencies: e.g. gateway and telemetry, not capabilities. */
  infrastructureHosts?: readonly string[];
  /** Public https hostnames of the agent's outside (MCP) tools, from its saved definition. */
  outsideHosts?: readonly string[];
  /** https endpoint URLs of console-set connectors this agent consumes without holding a capability for them
   * (the bookmarks service). Each must be a public https name on 443, like any endpoint. */
  connectorEndpoints?: readonly string[];
  /** Private-network destinations (one port each) open for THIS agent's address only. */
  directEndpoints?: readonly { ip: string; port: number }[];
}
export interface EgressOptions {
  /** Missing endpoint means the integration is not connected. Only granted
   * capabilities consume these values; READABILITY_URL is the worker, not the URL read. */
  endpoints?: Partial<Record<'READABILITY_URL' | 'CRM_BASE_URL', string>>;
  /** Non-agent consumers retained in BOTH the seal and source-scoped proxy ACLs.
   * Enumerate all retained sources at migration; never add a subnet fallback. */
  legacyConsumers?: readonly { name: string; address: string; hosts: readonly string[] }[];
  /** Managed services of the engine itself (not agents, not retained installation consumers): the keeper
   * supplies each one's fixed address, its public hosts and any https endpoint URLs whose host it may reach. */
  managedServices?: readonly { name: string; address: string; hosts: readonly string[]; endpoints?: readonly string[] }[];
  internalNetworks?: readonly string[];
  directDestinations?: readonly string[];
  /** Keeper-owned private-network destinations, each open for ONE port only (a console-set connector
   * address on the owner's own network). Open to the whole server for that address and port, nothing else. */
  directEndpoints?: readonly { ip: string; port: number }[];
  /** Agents whose grants of a capability this engine no longer knows (`brain`, `atlas`, `memory`)
   * contribute NO hosts instead of failing the whole rebuild, and are reported in `skipped`.
   * Never put the agent being saved here: its own unknown grant is refused. Nothing is added. */
  tolerateUnknownGrantsFor?: ReadonlySet<string>;
  /** The keeper's own container address. It may CONNECT to exactly the hosts in
   * KEEPER_CHECK_HOSTS on port 443, for the credential tests it runs itself, and to nothing
   * else through this rule. It may share its address only with a retained consumer (the outside
   * route is the keeper's own address); never with an agent or a managed service. The nft seal
   * is unchanged: the keeper's address is sealed there only as that retained consumer. */
  keeper?: { address: string; /** Temporary, for one connector Check: more public hosts the keeper may reach on 443. */ checkHosts?: readonly string[] };
}
/** The hosts the keeper itself reaches through the proxy: the Notion key check
 * (`notion-credential.ts`, `https://api.notion.com/v1/users/me`) and the Check of an OpenAI or Mistral
 * key (`connectors.ts`, each vendor's list of models). Exactly these names, port 443. Nothing an agent
 * or a definition can change. */
export const KEEPER_CHECK_HOSTS = ['api.notion.com', 'api.openai.com', 'api.mistral.ai'] as const;
/** The proxy lines that let the keeper's address run its own checks. */
export function keeperCheckRule(keeperAddress: string, extraHosts: readonly string[] = []): string[] {
  // Underscored names: a consumer's names are `src_<name>`/`dst_<name>` with no underscore in
  // <name>, so these can never collide with one.
  return [`acl keeper_check_src src ${address(keeperAddress)}`,
    `acl keeper_check_dst dstdomain ${[...KEEPER_CHECK_HOSTS, ...extraHosts].map(host).join(' ')}`,
    KEEPER_CHECK_ALLOW];
}
export const KEEPER_CHECK_ALLOW = 'http_access allow CONNECT keeper_check_src keeper_check_dst SSL_ports';
const DOOR_HOSTS = { slack: ['.slack.com', '.slack-files.com'], telegram: ['api.telegram.org'] } as const;
const EXISTING_SUFFIXES = new Set(['.googleapis.com', '.slack.com', '.slack-files.com']);
const sorted = (values: readonly string[]) => [...new Set(values)].sort();

function host(value: string): string {
  const domain = value.startsWith('.') ? value.slice(1) : value;
  if ((value.startsWith('.') && !EXISTING_SUFFIXES.has(value)) || domain.length > 253 ||
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(domain) || isIP(domain)) {
    throw new Error(`Invalid egress host: ${value}`);
  }
  return value;
}
function address(value: string): string {
  if (isIP(value) !== 4) throw new Error(`Invalid egress IPv4 address: ${value}`);
  return value;
}
function destination(value: string): string {
  const parts = value.split('/');
  address(parts[0]);
  if (parts.length > 2 || (parts.length === 2 && (!/^[1-9][0-9]?$/.test(parts[1]) || Number(parts[1]) > 32))) {
    throw new Error(`Invalid egress IPv4 network: ${value}`);
  }
  return value;
}
export function endpointHost(value: string): string {
  if (/[\s\\]/.test(value)) throw new Error('Invalid egress endpoint');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) {
    throw new Error('Egress proxy endpoints require HTTPS port 443 without credentials or fragment');
  }
  return host(url.hostname);
}

export function generateEgress(agents: readonly EgressAgent[], options: EgressOptions = {}): {
  squid: string; nft: string; perAgent: Record<string, string[]>; skipped: { agent: string; capability: string }[];
} {
  const names = new Set<string>();
  const addresses = new Set<string>();
  const consumers: { name: string; address: string; hosts: string[] }[] = [];
  const perAgent: Record<string, string[]> = {};
  const skipped: { agent: string; capability: string }[] = [];
  const add = (name: string, ip: string, hosts: readonly string[]) => {
    if (!/^[a-z][a-z0-9-]{0,62}$/.test(name) || names.has(name)) throw new Error(`Invalid or duplicate egress name: ${name}`);
    address(ip);
    if (addresses.has(ip)) throw new Error(`Duplicate egress source: ${ip}`);
    names.add(name); addresses.add(ip);
    const values = sorted(hosts.map(host));
    consumers.push({ name, address: ip, hosts: values });
    return values;
  };
  for (const agent of [...agents].sort((a, b) => a.name.localeCompare(b.name))) {
    const hosts: string[] = [...(agent.infrastructureHosts ?? []), ...(agent.outsideHosts ?? []), ...(agent.connectorEndpoints ?? []).map(endpointHost)];
    const grants = new Set<string>();
    for (const grant of agent.grants) {
      if (!Object.hasOwn(CAPABILITY_DOCS, grant.capability)) {
        if (options.tolerateUnknownGrantsFor?.has(agent.name)) { skipped.push({ agent: agent.name, capability: grant.capability }); continue; }
        throw new Error(`Unknown egress capability: ${grant.capability} (granted by ${agent.name})`);
      }
      const doc = docFor(grant.capability);
      if (!SCOPES.some(scope => scope === grant.scope) || grants.has(grant.capability)) throw new Error(`Invalid or duplicate egress grant: ${grant.capability}`);
      grants.add(grant.capability);
      if (grant.scope === 'none') continue;
      hosts.push(...hostsFor(grant.capability));
      const endpoint = doc.endpoint ? options.endpoints?.[doc.endpoint] : undefined;
      if (endpoint !== undefined) hosts.push(endpointHost(endpoint));
    }
    for (const door of agent.doors ?? []) {
      if (!Object.hasOwn(DOOR_HOSTS, door.kind) || typeof door.enabled !== 'boolean') throw new Error('Invalid egress door');
      if (door.enabled) hosts.push(...DOOR_HOSTS[door.kind]);
    }
    perAgent[agent.name] = add(agent.name, agent.address, hosts);
  }
  for (const consumer of options.legacyConsumers ?? []) add(consumer.name, consumer.address, consumer.hosts);
  const retainedAddresses = new Set((options.legacyConsumers ?? []).map(consumer => consumer.address));
  for (const service of options.managedServices ?? []) add(service.name, service.address, [...service.hosts, ...(service.endpoints ?? []).map(endpointHost)]);
  if (options.keeper && addresses.has(address(options.keeper.address)) && !retainedAddresses.has(options.keeper.address))
    throw new Error(`The keeper's address is an agent's or a managed service's: ${options.keeper.address}`);
  const squid = ['# Generated by keeper; do not edit.', 'acl SSL_ports port 443', 'acl CONNECT method CONNECT'];
  for (const consumer of consumers.sort((a, b) => a.name.localeCompare(b.name))) {
    // Squid's domain tree rejects/warns on overlapping entries in ONE ACL. Keep
    // the metadata union in perAgent but emit only the covering suffix where present.
    const domains = consumer.hosts.filter(h => !consumer.hosts.some(suffix =>
      suffix !== h && suffix.startsWith('.') && (h === suffix.slice(1) || h.endsWith(suffix))));
    squid.push(`acl src_${consumer.name} src ${consumer.address}`);
    if (consumer.hosts.length) {
      squid.push(`acl dst_${consumer.name} dstdomain ${domains.join(' ')}`,
        `http_access allow CONNECT src_${consumer.name} dst_${consumer.name} SSL_ports`);
    }
  }
  if (options.keeper) squid.push(...keeperCheckRule(options.keeper.address, options.keeper.checkHosts));
  squid.push('http_access deny all', 'http_port 8888', 'cache deny all');
  const exceptions = sorted([...(options.internalNetworks ?? []), ...(options.directDestinations ?? [])].map(destination));
  const agentRule = (agentAddress: string, { ip, port }: { ip: string; port: number }) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid egress port: ${port}`);
    return `ip saddr ${address(agentAddress)} ip daddr ${address(ip)} tcp dport ${port} accept`;
  };
  const agentEndpointRules = sorted(agents.flatMap(a => (a.directEndpoints ?? []).map(e => agentRule(a.address, e))));
  const endpointRules = sorted((options.directEndpoints ?? []).map(({ ip, port }) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid egress port: ${port}`);
    return `ip daddr ${address(ip)} tcp dport ${port} accept`;
  }));
  const nft = ['# Generated by keeper; apply the whole file atomically with nft -f.',
    'add table inet lares_egress', 'delete table inet lares_egress',
    'table inet lares_egress {', '  chain forward {', '    type filter hook forward priority -10; policy accept;'];
  if (addresses.size) {
    nft.push(`    ip saddr != { ${sorted([...addresses]).join(', ')} } accept`,
      '    ct state established,related accept', ...exceptions.map(ip => `    ip daddr ${ip} accept`), ...endpointRules.map(rule => `    ${rule}`), ...agentEndpointRules.map(rule => `    ${rule}`),
      '    udp dport 53 accept', '    tcp dport 53 accept', '    counter drop');
  }
  nft.push('  }', '}');
  nft.push('add table bridge lares_egress', 'delete table bridge lares_egress',
    'table bridge lares_egress {', '  chain forward {', '    type filter hook forward priority filter; policy accept;');
  if (addresses.size) {
    nft.push('    ether type != ip accept',
      `    ether type ip ip saddr != { ${sorted([...addresses]).join(', ')} } accept`,
      '    ct state established,related accept', ...exceptions.map(ip => `    ip daddr ${ip} accept`), ...endpointRules.map(rule => `    ${rule}`), ...agentEndpointRules.map(rule => `    ${rule}`),
      '    udp dport 53 accept', '    tcp dport 53 accept', '    counter drop');
  }
  nft.push('  }', '}');
  return { squid: squid.join('\n') + '\n', nft: nft.join('\n') + '\n', perAgent, skipped };
}
