import { randomUUID, createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, lstatSync, mkdirSync, readFileSync, writeFileSync, renameSync, openSync, fsyncSync, closeSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import type { Pool } from 'pg';
import { parse } from 'yaml';
import { doorsOf, definitionSchema, hashOf, readDefinitionFiles, type AgentDefinition, type DefinitionFileContents } from '@lares/agent-kit/definition';
import { publicConnectorHost } from '@lares/agent-kit/connector-address';
import { outsideHttpsHosts, outsideToolsInEffect } from '@lares/agent-kit/outside-tools';
import { connectorRouteHosts } from './outside-connectors.js';
import { CAPABILITY_DOCS } from '@lares/agent-kit/persona';
import { generateEgress, KEEPER_CHECK_ALLOW } from './egress.js';
import { CONNECTORS, connectorById, type ClassifiedAddress, type ConnectorDeclaration } from './connectors.js';
/** The environment name each connector with a choice hands its choice to the agents under. */
const CHOICE_ENV: Record<string, string> = { crm: 'CRM_KIND' };
import type { ConnectorSettings } from './connector-settings.js';
import { renderAgentsCompose, nextAddress, DOOR_FILES, ROLE_DOORS, type AgentContainer } from './compose-agents.js';
import { AgentNotHealthyError, NoOwnedContainerError, type DockerBoundary } from './docker.js';
import type { LifecycleConfig } from './lifecycle-config.js';
import type { KeeperConfig } from './config.js';
import type { ManagedServices } from './sync-service.js';
import { WorkflowStorage } from './workflow-storage.js';
import type { WorkflowDatabaseConnections, WorkflowPrivilegeContract } from './workflow-storage.js';
import { keeperPool } from './config.js';
import { KeeperRefusedError } from './actions.js';
import { verifyCurrentStateSchema, deleteAgentCurrentState } from './agent-current-state.js';
import { runtimeSecret, verifySecretRoot } from './secret-permissions.js';
import { personalReadSecretFiles, personalMicrosoftEnabled, verifyPersonalReadSecretSources } from './personal-microsoft.js';
import { personalGoogleConfig, personalGoogleEnabled } from './personal-google.js';
import { bindingsFor, verifyBindingSources, INTEGRATION_SECRET_FILES, isRetiredRole, type RuntimeBindings } from './runtime-bindings.js';
import { LiteLLMGatewayKeys, gatewayModels, type GatewayKeyProvisioner } from './gateway-keys.js';
import { readSetting, STARTING_PIPELINES_SETTING } from './settings.js';
import { CONSOLE_ENVIRONMENT, CONSOLE_ENVIRONMENT_BY_KEY } from './agent-environment.js';
import { effectiveGrantedAgents, type CredentialRecord } from './credential-state.js';
import { requireDefinitionNamespace, withDefinitionNamespace } from './definition-namespace.js';
import { appliedDefinitionGeneration, clearFirstActivation, clearUnknownApplyBaseline, forgetDefinitionGeneration, hasFirstActivation, preservedDefinitionGeneration, recordAppliedDefinition } from './definition-files.js';
import { restartFingerprint, restartPartsApplied } from './restart-parts.js';
function atomic(path: string, body: string, mode = 0o600) { const temp = `${path}.${randomUUID()}`; const fd = openSync(temp, 'wx', mode); try {
    writeFileSync(fd, body);
    fsyncSync(fd);
}
finally {
    closeSync(fd);
} renameSync(temp, path); }
const RETIREMENT_PENDING = 'Retirement pending; retry definition.retire';
/** In the egress folder: the stage whose nft file is the firewall last installed. Written only after nft applied it. */
const INSTALLED_STAGE = 'installed-stage';
/** The pending reason a settings restart sets when it stopped an agent and could not start it again. */
const SETTINGS_RESTART_FAILED = 'A settings change stopped this agent and it could not start again; press Apply connection changes to start it.';
const OUTSIDE_ROUTE_ATTEMPT = 'discovery-route-attempt';
export type OutsideRouteReview = { readonly policyHash: string; readonly sourceAddress: string; readonly proxyUrl: string };
export type OutsideRouteLease = { assertCurrent(): Promise<OutsideRouteReview> };
type OutsideRouteConsumer = { name: string; address: string; hosts: readonly string[] };
/** The route's allowed hosts: root-config hosts plus the derived ones, each once, in a fixed order. */
export function mergeRouteHosts(...lists: readonly (readonly string[])[]): string[] {
    return [...new Set(lists.flat())].sort();
}
/** A budget key belongs to the agent, its incarnation and its model name. It does not follow the rest of the
 * definition: ordinary edits are live, and the money stays bound by the model name, the reviewed prices and the limits. */
export type NativeRuntimeIdentity = { agent: string; incarnation: string; purposeAlias: string };
/** `detail` says why a hold happened, for the keeper's own log: no key for this agent, its incarnation and its model
 * name; or the saved definition is not in a state the check can accept (not valid, waiting, or not matching its files).
 * `key-store-busy`: the check waited as long as it was allowed and the spending-key store (or the spending ledger)
 * was still busy. Nothing was decided about the agent's permission; it stays `held`, so a caller that asks only
 * for `active` still refuses, and each decision point below says what a busy check does instead of a hold. */
export type NativeRuntimeState = { state: 'active' } | { state: 'held'; reason: 'Native budget activation required'; detail?: 'no-matching-key' | 'definition-not-ready' | 'key-store-busy' };
/** 'model-change': asked while a model change is being saved, about the new name; the running agent is not held by it. */
export type NativeRuntimeCheck = 'runtime' | 'model-change';
/** `waitMs`: how long the check may wait for a busy key store or ledger before it answers `key-store-busy`. */
export type NativeRuntimeAuthority = { current(identity: NativeRuntimeIdentity, check?: NativeRuntimeCheck, wait?: { waitMs?: number }): Promise<NativeRuntimeState> };
const NATIVE_HELD = 'Native budget activation required' as const;
/** A check that decides an agent's fate (start, save, settings, model change, credential) waits this long: the
 * budget check's own transaction deadline, so a waiting check outlasts another check's whole hold. */
const NATIVE_DECISION_WAIT_MS = 10_000;
/** A status read only shows the page; it waits less, and shows the last known state when the store stays busy. */
const NATIVE_STATUS_WAIT_MS = 2_000;
/** The pending reason, and the Apply refusal, when an Apply (or a settings restart) stopped the agent and the
 * spending-key store was still busy when it came to start it. */
export const NATIVE_KEY_STORE_BUSY = 'The spending-key store was busy, so the agent was not started. Your changes are kept; reload the page, then press Apply connection changes to start it.';
/** Asked before anything of the save is written (prepare runs first), so nothing at all was saved. */
const NATIVE_KEY_STORE_BUSY_MODEL = 'The spending-key store was busy, so nothing was saved; try again.';
const NATIVE_KEY_STORE_BUSY_CREDENTIAL = 'The spending-key store was busy, so the credential change was not finished; try again.';
const keyStoreBusy = (state: NativeRuntimeState) => state.state === 'held' && state.detail === 'key-store-busy';
function refusePendingRetirement(row: any): void {
    if (row?.pending && row.pending_reason === RETIREMENT_PENDING)
        throw new KeeperRefusedError('Retry definition.retire to complete pending retirement');
}
function runtimeControlled(row: any): boolean { return !!row?.runtime_control_token && row.runtime_control_token === row.ownership_token; }
/** All callers run within the audited definition action AND namespace advisory lock.
 * Partial failures leave resources and pending state for an explicit reconcile; never auto replay. */
export class AgentLifecycle {
    readonly storage: WorkflowStorage;
    private credentialState?: () => Promise<CredentialRecord>;
    private get nativeGuarded(): boolean { return this.paths.mode === 'rendered' || this.nativeAuthority !== undefined; }
    /** The model name needs a restart only where a budget key pays for it. */
    private get restartOptions() { return { model: this.nativeGuarded }; }
    setCredentialState(read: () => Promise<CredentialRecord>): void { this.credentialState = read; }
    private managedServices?: ManagedServices;
    /** Engine services that are not agents (the Notion sync): their sources join the firewall and proxy rules. */
    setManagedServices(services: ManagedServices): void { this.managedServices = services; }
    /** Every address that is not free on the fleet network: what Docker reports, what is reserved, every retained
     * consumer, every agent, and every managed service (a stopped one keeps its address). */
    async takenAddresses(): Promise<string[]> {
        const c = this.config;
        return [...await this.docker.inventory(c.network), ...c.reservedAddresses, ...c.egress.legacyConsumers.map(x => x.address),
            ...(await this.rows()).map(r => String(r.address).split('/')[0]), ...await this.managedServices?.reservedAddresses() ?? []];
    }
    /** Re-installs the firewall and proxy rules from the current inventory. */
    async resealNow(): Promise<void> { await this.seal(); }
    // ---- console-set connectors (ADR-0033) ----
    private connectors?: ConnectorSettings;
    private checkRoute?: { hosts: string[]; direct: { ip: string; port: number }[] };
    private checking: Promise<unknown> = Promise.resolve();
    /** Keeper-owned state that survives upgrades and is readable before the database. */
    get stateDir(): string { return this.config.egressDir; }
    attachConnectors(settings: ConnectorSettings): void { this.connectors = settings; }
    /** The connector addresses agents are given and the firewall opens. A saved console value replaces the
     * installation file's starting value (null: disconnected). Public: the proxy's host rule. Private: one
     * address and port in the firewall, never the proxy. */
    private connectorEndpoints(): { all: Record<string, string>; publicOnly: Record<string, string>; direct: { ip: string; port: number }[] } {
        const all: Record<string, string> = { ...this.config.egress.endpoints };
        const publicOnly: Record<string, string> = { ...this.config.egress.endpoints };
        const direct: { ip: string; port: number }[] = [];
        for (const c of CONNECTORS) {
            const entry = this.connectors?.saved(c.id);
            if (!entry) continue;
            delete all[c.addressEnv]; delete publicOnly[c.addressEnv];
            if (c.choices) delete all[CHOICE_ENV[c.id]!];
            if (c.mappingEnv) delete all[c.mappingEnv];
            if (!entry.address) continue;
            all[c.addressEnv] = entry.address.address;
            if (c.choices) all[CHOICE_ENV[c.id]!] = entry.choice ?? c.choices[0]!.id;
            if (c.mappingEnv && entry.mapping) all[c.mappingEnv] = JSON.stringify(entry.mapping);
            if (entry.address.kind === 'public') publicOnly[c.addressEnv] = entry.address.address;
            else if (entry.address.ip) direct.push({ ip: entry.address.ip, port: entry.address.port });
        }
        // Before the first console save the installation's own address stands for the first choice (the CRM that existed
        // before the choice did), so an older installation keeps working with no change to its files.
        for (const c of CONNECTORS) if (c.choices && !this.connectors?.saved(c.id) && all[c.addressEnv]) all[CHOICE_ENV[c.id]!] = c.choices[0]!.id;
        return { all, publicOnly, direct };
    }
    /** The CRM the owner saved from the console, for the People sync: undefined until one is saved (the installation's
     * own files apply), null once disconnected. */
    crmConnection(): { kind: string; baseUrl: string; keyFile: string; revision: string } | null | undefined {
        const c = connectorById('crm');
        const entry = c ? this.connectors?.saved(c.id) : undefined;
        if (!c || !entry) return undefined;
        if (!entry.address) return null;
        return { kind: entry.choice ?? c.choices![0]!.id, baseUrl: entry.address.address, keyFile: join(this.paths.secretsDir, c.keyFile), revision: entry.changedAt };
    }
    /** Names of the agents that hold a capability: the consumers of a connector. Both the definition the agent
     * runs on now (applied) and one still waiting to be applied count, so a running consumer is never missed. */
    async agentsHolding(capability: string): Promise<string[]> {
        const { agents, defs } = await this.render();
        const applied = new Map((await this.rows()).map(row => [row.name as string, row.applied_definition as AgentDefinition | null | undefined]));
        const holds = (d: AgentDefinition | null | undefined) => d?.grants?.some(g => g.capability === capability && g.scope !== 'none') ?? false;
        return agents.map(a => a.name).filter(n => holds(defs.get(n)) || holds(applied.get(n)));
    }
    /** The consumers of a connector: agents holding its capability, or agents whose runtime binding mounts its key file. */
    async consumersOf(connector: ConnectorDeclaration): Promise<string[]> {
        if ('capability' in connector.consumers) {
            const holders = await this.agentsHolding(connector.consumers.capability);
            const mounted = connector.consumers.keyBinding;
            if (!mounted) return holders;
            // An agent without the capability whose own installation binding mounts the key has it until the first
            // console save takes it away, so the change has to reach that agent too.
            const bound = new Set((await this.rows()).filter(r => this.appliedBindingHolds(r, mounted)).map(r => String(r.name)));
            return (await this.render()).agents.map(a => a.name).filter(n => holders.includes(n) || bound.has(n));
        }
        const key = connector.consumers.keyBinding;
        const { agents } = await this.render();
        const rows = await this.rows();
        // A running agent keeps mounting its applied role's key file until the pending role change is applied.
        const appliedHolds = new Set(rows.filter(r => this.appliedBindingHolds(r, key)).map(r => String(r.name)));
        // The console adds and removes the mount for the connector's roles, so every agent of those roles is a consumer
        // (a disconnect must still reach an agent that no longer mounts the key but still runs with it).
        const roles = connector.consumers.roles;
        const appliedRole = new Map(rows.map(r => { const p = r.applied_definition == null ? undefined : definitionSchema.safeParse(r.applied_definition); return [String(r.name), p?.success ? p.data.role : undefined] as const; }));
        return agents.filter(a => a.bindings?.secrets[key] || appliedHolds.has(a.name) || roles.includes(a.role) || roles.includes(appliedRole.get(a.name) ?? '')).map(a => a.name);
    }
    /** A key-bound connector connected from the console (ADR-0033) mounts its key file in every agent of its roles,
     * and Disconnect takes the mount away again. Installation config is never edited: the mount is added to what the
     * keeper runs. A connector never saved from the console keeps whatever the installation's own binding says, and a
     * role with no installation binding is left as it is (a binding is never invented). */
    private withConsoleKeyMounts(role: string, binding: RuntimeBindings | undefined, definition?: AgentDefinition): RuntimeBindings | undefined {
        if (!binding) return binding;
        let secrets = binding.secrets;
        for (const c of CONNECTORS) {
            if (!c.consumers.keyBinding) continue;
            // A capability connector mounts its key only in agents that hold the capability; a role connector in every agent of its roles.
            const capability = 'capability' in c.consumers ? c.consumers.capability : undefined;
            if (capability === undefined && !(c.consumers as { roles: readonly string[] }).roles.includes(role)) continue;
            const entry = this.connectors?.saved(c.id);
            if (!entry) continue;
            const key = c.consumers.keyBinding;
            // Once saved from the console, an agent without the capability loses even a key its own binding named.
            const entitled = capability === undefined || (definition?.grants?.some(g => g.capability === capability && g.scope !== 'none') ?? false);
            if (!entry.address || !entitled) { const { [key]: _gone, ...rest } = secrets; secrets = rest; }
            else secrets = { ...secrets, [key]: join(this.paths.secretsDir, c.keyFile) };
        }
        return secrets === binding.secrets ? binding : { ...binding, secrets };
    }
    /** True when an agent that is not retired has the key in the compose file the keeper starts agents from: that
     * file carries each agent's applied setup, so a role change still waiting to be applied does not count. */
    async hasMountedConsumer(connector: ConnectorDeclaration): Promise<boolean> {
        if (!connector.consumers.keyBinding) return true;
        const key = connector.consumers.keyBinding;
        return (await this.rows()).some(row => row.state !== 'retired' && this.composeMounts(String(row.name), key));
    }
    /** True when the compose file the keeper starts agents from gives this agent the key. */
    private composeMounts(name: string, key: string): boolean {
        let file: { services?: Record<string, { environment?: Record<string, string> }> } | null;
        try { file = parse(readFileSync(this.config.composeFile, 'utf8')); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
        return Boolean(file?.services?.[`lares-${name}`]?.environment?.[key]);
    }
    /** True when the role this agent runs on now (not one still waiting to be applied) mounts the key file. */
    private appliedBindingHolds(row: { name: unknown; applied_definition?: unknown }, key: keyof NonNullable<ReturnType<typeof bindingsFor>>['secrets']): boolean {
        const parsed = row.applied_definition == null ? undefined : definitionSchema.safeParse(row.applied_definition);
        const role = parsed?.success ? parsed.data.role : undefined;
        if (!role) return false;
        const roleDefault = role === 'chief-of-staff' || role === 'creative' ? this.config.defaultBindings?.[role] : undefined;
        const binding = this.config.bindings?.[String(row.name)] ?? roleDefault;
        // The installation may already name the agent's next role while the agent still runs on the old one.
        // The old binding is gone by then, so what the keeper started the agent with is the answer.
        if (binding && binding.role !== role) return this.composeMounts(String(row.name), key);
        return Boolean(bindingsFor(role, binding)?.secrets[key]);
    }
    /** True when this agent mounts the connector's key now, under its new role or under the role it still runs on.
     * A running agent keeps its applied role's mount until the pending change is applied, so its opening stays too.
     * The applied side counts the installation's own binding AND a mount the console added for the connector. */
    private mountsKey(agent: AgentContainer, row: { name: unknown; applied_definition?: unknown } | undefined, c: ConnectorDeclaration): boolean {
        const key = c.consumers.keyBinding;
        if (!key) return false;
        if (agent.bindings?.secrets[key]) return true;
        if (!row) return false;
        const entry = this.connectors?.saved(c.id);
        // Before the first console save the installation's own binding of the old role is what the agent mounts;
        // after it, only the console's mount rules count (a saved connector takes the key from an agent without the capability).
        if (!entry) return this.appliedBindingHolds(row, key);
        if (!entry.address) return false;
        const parsed = row.applied_definition == null ? undefined : definitionSchema.safeParse(row.applied_definition);
        if (!parsed?.success) return false;
        if ('capability' in c.consumers) {
            const capability = c.consumers.capability;
            return parsed.data.grants?.some(g => g.capability === capability && g.scope !== 'none') ?? false;
        }
        return (c.consumers as { roles: readonly string[] }).roles.includes(parsed.data.role ?? '');
    }
    /** The binding an installation's own files give this agent (its own, else its role's default). */
    private installationBinding(name: string, role: string | undefined) {
        const roleDefault = role === 'chief-of-staff' || role === 'creative' ? this.config.defaultBindings?.[role] : undefined;
        return this.config.bindings?.[name] ?? roleDefault;
    }
    /** The starting value for a connector's address that THIS agent's own installation binding gives it, else the
     * installation-wide one. Never another agent's value. */
    private startingValueFor(env: ConnectorDeclaration['addressEnv'], agent: AgentContainer, row?: { applied_definition?: unknown }): string | undefined {
        const fromEgress = (this.config.egress.endpoints as Record<string, string | undefined>)[env];
        if (fromEgress) return fromEgress;
        const applied = row?.applied_definition == null ? undefined : definitionSchema.safeParse(row.applied_definition);
        const roles = [agent.role, applied?.success ? applied.data.role : undefined];
        for (const role of roles) {
            const v = (this.installationBinding(agent.name, role)?.environment as Record<string, string | undefined> | undefined)?.[env];
            if (v) return v;
        }
        return undefined;
    }
    /** Public endpoints of the connectors this agent consumes through a key binding (no capability opens their host). */
    keyBoundEndpoints(agent: AgentContainer, row?: { name: unknown; applied_definition?: unknown }): string[] {
        const publicOnly = this.connectorEndpoints().publicOnly;
        return CONNECTORS.flatMap(c => {
            if (!c.consumers.keyBinding || !this.mountsKey(agent, row, c)) return [];
            // Before the first console save the agent's own installation starting value is the address in use, so its
            // host needs the same proxy rule; a saved entry (even a disconnected one) always replaces it.
            const start = this.connectors?.saved(c.id) ? undefined : this.startingValueFor(c.addressEnv, agent, row);
            const address = publicOnly[c.addressEnv] ?? (start && publicConnectorHost(start) ? start : undefined);
            return address ? [address] : [];
        });
    }
    /** The firewall rule for a private starting address of a key-bound connector, before its first console save
     * (a saved entry, even a disconnected one, replaces it). Each address opens only for the agent whose own
     * binding gives it. An address that cannot be classified opens nothing. */
    async startingDirectEndpoints(agent: AgentContainer, row?: { name: unknown; applied_definition?: unknown }): Promise<{ ip: string; port: number }[]> {
        const out: { ip: string; port: number }[] = [];
        for (const c of CONNECTORS) {
            if (!('keyBinding' in c.consumers) || !this.connectors || this.connectors.saved(c.id)) continue;
            if (!this.mountsKey(agent, row, c)) continue;
            const value = this.startingValueFor(c.addressEnv, agent, row);
            const start = value ? await this.connectors.classifyStarting(value) : null;
            if (start?.kind === 'private' && start.ip) out.push({ ip: start.ip, port: start.port });
        }
        return out;
    }
    /** The key file an installation's own bindings give a connector (the same names it used before the neutral ones). */
    startingKeyFile(connector: ConnectorDeclaration): string | undefined {
        const key = connector.consumers.keyBinding;
        if (!key) return undefined;
        for (const b of [...Object.values(this.config.bindings ?? {}), ...Object.values(this.config.defaultBindings ?? {})]) {
            const v = (b.secrets as Record<string, string | undefined>)[key];
            if (v) return v;
        }
        return undefined;
    }
    /** The value an installation's own files give a connector's address before the first console save. */
    startingValue(env: ConnectorDeclaration['addressEnv']): string | undefined {
        const c = this.config;
        const fromEgress = (c.egress.endpoints as Record<string, string | undefined>)[env];
        if (fromEgress) return fromEgress;
        for (const b of [...Object.values(c.bindings ?? {}), ...Object.values(c.defaultBindings ?? {})]) {
            const v = (b.environment as Record<string, string | undefined>)[env];
            if (v) return v;
        }
        return undefined;
    }
    /** Keeps one container's log in the keeper's data folder before it is recreated, so the evidence of a failed
     * restart survives. Rejects when the log could not be saved. No container: nothing to keep. */
    private async keepContainerLog(name: string, reason: string): Promise<void> {
        if (!this.docker.logs) return;
        await this.keepLogText(name, reason, await this.docker.logs(name));
    }
    /** The same for a managed service (the People sync): its log is kept before a connector change removes it. */
    async saveManagedServiceLog(service: string, reason: string): Promise<void> {
        if (!this.docker.serviceLogs) return;
        const log = await this.docker.serviceLogs(service);
        if (log !== '') await this.keepLogText(service, reason, log);
    }
    private async keepLogText(name: string, reason: string, log: string): Promise<void> {
        const dir = join(this.stateDir, 'consumer-logs');
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (lstatSync(dir).isSymbolicLink()) throw new Error('the consumer log folder is a symbolic link');
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const fd = openSync(join(dir, `${name}-before-${reason}-${stamp}-${randomUUID()}.log`), fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
        try { writeFileSync(fd, log); fsyncSync(fd); } finally { closeSync(fd); }
    }
    /** Keeps each consumer's container log before a connector change recreates it (ADR-0033). Rejects when any log
     * could not be saved: the caller then recreates nothing. A consumer with no container has nothing to keep. */
    async saveConnectorConsumerLogs(connector: ConnectorDeclaration): Promise<void> {
        for (const name of await this.consumersOf(connector)) await this.keepContainerLog(name, `${connector.id}-change`);
    }
    /** Gives a reply in progress time to finish, up to the limit. Past it the restart goes ahead and says so in the log. */
    private async waitForReplyToFinish(name: string, deadline = Date.now() + this.replyDrain.limitMs): Promise<void> {
        if (!this.docker.busy) return;
        while (await this.docker.busy(name)) {
            if (Date.now() >= deadline) { console.warn(`keeper: agent ${name} was still answering after ${Math.round(this.replyDrain.limitMs / 1000)} seconds; restarting it anyway`); return; }
            await new Promise(resolve => setTimeout(resolve, this.replyDrain.pollMs).unref());
        }
    }
    /** Rebuilds the compose file and the firewall from the current settings, then restarts the connector's
     * consumers one at a time. Returns the agents that could not be brought back. Runs only while a connector
     * change is unfinished, so each consumer is kept from starting by itself again right after its restart. */
    async restartConnectorConsumers(connector: ConnectorDeclaration): Promise<{ failed: string[] }> {
        const failed: string[] = [];
        for (const name of await this.consumersOf(connector)) {
            try {
                // An earlier restart in this connector change that stopped the agent and could not start it again marked
                // it pending. That mark was this change's own, not a waiting definition: clear exactly it, so putting
                // the previous settings back can start the agent again.
                await this.pool.query('UPDATE agent_resources SET pending=false,pending_reason=NULL,updated_at=now() WHERE name=$1 AND pending AND pending_reason=$2', [name, SETTINGS_RESTART_FAILED]);
                // 'waiting': the agent still runs on its old settings, so the change has not reached it.
                if (await this.applyInstallationSettings(name, { logsSaved: true }) === 'waiting') failed.push(name);
            } catch { failed.push(name); }
            // Recreating the agent brought back the compose file's own restart policy, so a reboot now could start it
            // before startup recovery. Off again at once; if that fails, the change counts as failed for this agent.
            try { await this.docker.setAutoRestart?.(name, false); } catch { if (!failed.includes(name)) failed.push(name); }
        }
        return { failed };
    }
    /** Stops the connector's consumers, each one tried. Returns the agents that could not be stopped. */
    async stopConnectorConsumers(connector: ConnectorDeclaration): Promise<{ failed: string[] }> {
        const failed: string[] = [];
        for (const name of await this.consumersOf(connector)) {
            try { await this.docker.stop(name); } catch { failed.push(name); }
        }
        return { failed };
    }
    /** Docker's own restart policy would start the consumers at boot, before startup recovery has run. While a
     * connector change is unfinished the policy is off; it is restored when the change settles. Rejects when any
     * consumer could not be changed (the others are still tried), so a change can be refused before it writes. */
    async holdConnectorConsumers(connector: ConnectorDeclaration, hold: boolean): Promise<void> {
        if (!this.docker.setAutoRestart) return;
        let failure: unknown;
        for (const name of await this.consumersOf(connector)) {
            try { await this.docker.setAutoRestart(name, !hold); } catch (error) { failure ??= error; }
        }
        if (failure) throw failure;
    }
    private get checkMarker(): string { return join(this.config.egressDir, 'connector-check.pending'); }
    /** Opens the keeper's way to a candidate address for ONE Check and always closes it again. A crash in between
     * leaves a marker; the next start removes the rule before anything else is done. */
    withCheckRoute<T>(target: ClassifiedAddress, run: () => Promise<T>): Promise<T> {
        const turn = this.checking.then(async () => {
            this.checkRoute = target.kind === 'public' ? { hosts: [target.host], direct: [] } : { hosts: [], direct: target.ip ? [{ ip: target.ip, port: target.port }] : [] };
            try {
                atomic(this.checkMarker, `${Date.now()}\n`);
                await this.seal();
                return await run();
            } finally {
                this.checkRoute = undefined;
                // A route that cannot be closed fails the Check: it never reports success with the candidate route still open.
                // The marker stays, so the next start removes the route.
                try { await this.seal(); try { unlinkSync(this.checkMarker); } catch { /* already gone */ } }
                catch (error) {
                    console.error(`keeper: could not remove the temporary check route (${(error as Error).message}); it is removed at the next start`);
                    throw new Error('the temporary check route could not be closed');
                }
            }
        });
        this.checking = turn.catch(() => undefined);
        return turn;
    }
    /** At start: a marker means a Check was cut short. Seal again from the settings alone. Never throws.
     * Resolves false when the route could not be removed. It takes its turn in the same queue as the Checks, so
     * a Check that arrives meanwhile never has its route or its marker removed under it. */
    clearStrandedCheckRoute(): Promise<boolean> {
        const turn = this.checking.then(async () => {
            try { lstatSync(this.checkMarker); } catch { return true; }
            try { await this.seal(); unlinkSync(this.checkMarker); console.log('keeper: removed a temporary check route left by an earlier run'); return true; }
            catch (error) { console.error(`keeper: could not remove a stranded check route (${(error as Error).message})`); return false; }
        });
        this.checking = turn;
        return turn;
    }
    private async notionRevision(): Promise<string | null | undefined> {
        const credential = await this.credentialState?.();
        return credential ? credential.effectiveRevision === undefined ? credential.activeRevision : credential.effectiveRevision : undefined;
    }
    /** Agents the owner switched on to receive the managed key (effective view, as notionRevision). */
    private async notionGranted(): Promise<ReadonlySet<string>> {
        return effectiveGrantedAgents(await this.credentialState?.());
    }
    private async definitionFiles(name: string): Promise<DefinitionFileContents | null> {
        const dir = join(this.paths.agentsDir, name);
        try { lstatSync(dir); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw error;
        }
        return readDefinitionFiles(dir);
    }
    private async recordSuccessfulDefinitionStart(name: string, before: DefinitionFileContents | null,
        result: { running?: boolean; healthy?: boolean | null }): Promise<void> {
        if (!before || result.running !== true || result.healthy !== true) return;
        const after = await this.definitionFiles(name);
        if (!after || !isDeepStrictEqual(before, after))
            throw new KeeperRefusedError('Definition files changed while the runtime was starting; applied generation is unknown');
        recordAppliedDefinition(join(this.paths.agentsDir, name), before);
        clearFirstActivation(join(this.paths.agentsDir, name));
        clearUnknownApplyBaseline(join(this.paths.agentsDir, name));
    }
    /** True when installation configuration alone gives this agent the key (a revoke must not unmount it). */
    installationBindsNotion(name: string): boolean {
        const b = this.config.bindings?.[name] ?? this.config.defaultBindings?.['chief-of-staff'];
        return !!b?.secrets.NOTION_TOKEN_FILE;
    }
    constructor(private pool: Pool, admin: Pool, private config: LifecycleConfig, private paths: {
        mode: 'overlay' | 'rendered';
        agentsDir: string;
        secretsDir: string;
        vaultRuntimeDir?: string;
        modelPurposeRuntimeDir?: string;
        outsideCustody?: KeeperConfig['outsideCustody'];
        /** The keeper container's own pinned address (keeper.json's keeperAddress). */
        keeperAddress?: string;
        credentials?: { administrator?: string };
        /** `https://<install domain>`, where the console is served (keeper.json's publicDoorOrigin). */
        publicDoorOrigin?: string;
    }, private docker: DockerBoundary, private provisionSecret = runtimeSecret, private verifySecrets = verifySecretRoot,
    private gatewayKeyProvisioner: GatewayKeyProvisioner = new LiteLLMGatewayKeys(),
    workflowConnections?: WorkflowDatabaseConnections,
    workflowPrivileges?: WorkflowPrivilegeContract,
    private nativeAuthority?: NativeRuntimeAuthority) {
        const runtimeUrl = new URL(config.runtime.workflowServer);
        const connections: WorkflowDatabaseConnections = workflowConnections ?? {
            provisioner: database => keeperPool({ ...config.adminDb, database }),
            runtime: database => keeperPool({ host: runtimeUrl.hostname, port: Number(runtimeUrl.port || 5432), database, user: 'lares_workflow', passwordFile: config.runtime.workflowPasswordFile }),
        };
        this.storage = new WorkflowStorage(pool, admin, config.workflowTemplate, config.workflowOwner, connections, workflowPrivileges);
    }
    private gatewayKeyFile(name: string): string {
        const exact = this.config.runtime.gatewayKeys[name];
        if (exact) return exact;
        if (this.config.runtime.gatewayMasterKeyFile) return join(this.paths.secretsDir, `${name}-gateway-key`);
        throw new KeeperRefusedError('Installation must supply or manage this agent gateway key');
    }
    /** The last answer per agent that was not "busy": what the console shows while the key store stays busy. */
    private readonly lastNativeOutcome = new Map<string, 'active' | 'held'>();
    /** Startup tries a busy agent this many times, this far apart, outside the definition namespace between tries. */
    bootBusyRetry = { attempts: 3, delayMs: 30_000 };
    /** How long a settings restart lets a reply in progress finish (ADR-0033 item 7), and how often it looks. */
    replyDrain = { limitMs: 120_000, pollMs: 2_000 };
    private async currentNative(name: string, waitMs = 0): Promise<NativeRuntimeState> {
        const state = await this.readNative(name, waitMs);
        if (!keyStoreBusy(state)) this.lastNativeOutcome.set(name, state.state);
        return state;
    }
    private async readNative(name: string, waitMs: number): Promise<NativeRuntimeState> {
        if (!this.nativeGuarded) return { state: 'active' };
        if (!this.nativeAuthority) return { state: 'held', reason: NATIVE_HELD };
        try {
            const result = await this.pool.query(`SELECT d.definition,d.duties,d.voice,d.hash,d.status,
                    r.ownership_token,r.runtime_control_token,r.state,r.pending,r.applied_definition
                FROM agent_definitions d LEFT JOIN agent_resources r ON r.name=d.name WHERE d.name=$1`, [name]);
            const row = result.rows[0];
            if (!row || !row.definition || typeof row.duties !== 'string' || typeof row.voice !== 'string' ||
                row.status !== 'valid' || typeof row.ownership_token !== 'string' ||
                row.runtime_control_token !== row.ownership_token || row.state !== 'ready' || row.pending !== false ||
                !row.applied_definition)
                return { state: 'held', reason: NATIVE_HELD, detail: 'definition-not-ready' };
            const definition = definitionSchema.parse(row.definition), applied = definitionSchema.parse(row.applied_definition);
            const definitionHash = hashOf({ definition, dutiesMd: row.duties, voiceMd: row.voice });
            // The saved definition must be the one on record, and every part of it that needs a restart must be
            // the part the runtime was started with. Anything else in it is live without a restart.
            if (row.hash !== definitionHash || definition.role !== 'chief-of-staff' || typeof definition.model !== 'string' ||
                !restartPartsApplied(applied, definition, this.restartOptions))
                return { state: 'held', reason: NATIVE_HELD, detail: 'definition-not-ready' };
            const identity: NativeRuntimeIdentity = {
                agent: name,
                incarnation: row.ownership_token,
                purposeAlias: definition.model,
            };
            const current = await this.nativeAuthority.current(identity, 'runtime', { waitMs });
            return current?.state === 'active' ? { state: 'active' }
                : { state: 'held', reason: NATIVE_HELD, ...(current?.state === 'held' && (current.detail === 'no-matching-key' || current.detail === 'key-store-busy') ? { detail: current.detail } : {}) };
        } catch {
            return { state: 'held', reason: NATIVE_HELD };
        }
    }
    private async refuseUnsupportedNativeInventory(): Promise<void> {
        if (!this.nativeGuarded) return;
        const rows = await this.pool.query(`SELECT d.name,d.status,d.definition,r.state,r.applied_definition,
                r.ownership_token,r.runtime_control_token
            FROM agent_definitions d LEFT JOIN agent_resources r ON r.name=d.name
            WHERE d.status<>'retired' OR r.name IS NOT NULL`);
        for (const row of rows.rows) {
            const current = definitionSchema.safeParse(row.definition);
            const applied = row.applied_definition == null ? undefined : definitionSchema.safeParse(row.applied_definition);
            if (isRetiredRole(current.success ? current.data.role : undefined) ||
                isRetiredRole(applied?.success ? applied.data.role : undefined)) continue;
            if (row.state === 'deleting') {
                if (row.status !== 'retired')
                    throw new KeeperRefusedError('Rendered native lifecycle cannot publish while an existing runtime needs a separate migration');
                continue;
            }
            // publishCompose renders retained retired rows too. It only adds rows with
            // runtime-control ownership to the Compose file, but that final render would
            // still reject a retained Creative container after definition publication.
            if (row.state === 'retired' && !runtimeControlled(row)) continue;
            if (row.state == null) {
                if (row.status !== 'retired')
                    throw new KeeperRefusedError('Rendered native lifecycle cannot publish while an existing runtime needs a separate migration');
                continue;
            }
            if (!current.success || current.data.role !== 'chief-of-staff' ||
                applied && (!applied.success || applied.data.role !== 'chief-of-staff'))
                throw new KeeperRefusedError('Rendered native lifecycle cannot publish while an existing runtime needs a separate migration');
        }
    }
    /** A busy key store is never read as a hold: the result says busy (`pending`, NATIVE_KEY_STORE_BUSY), the agent is
     * not running, and the caller keeps the change waiting instead of undoing it. The row is the caller's to mark. */
    private async startWithCurrentAuthority(name: string, address: string, credential = false) {
        if (this.nativeGuarded) {
            const before = await this.currentNative(name, NATIVE_DECISION_WAIT_MS);
            if (before.state !== 'active') {
                if (credential) throw new KeeperRefusedError(keyStoreBusy(before) ? NATIVE_KEY_STORE_BUSY_CREDENTIAL : NATIVE_HELD);
                return keyStoreBusy(before) ? { pending: true, reason: NATIVE_KEY_STORE_BUSY, running: false, healthy: null } as const
                    : { pending: false, reason: NATIVE_HELD, running: false, healthy: null } as const;
            }
        }
        let startError: unknown;
        let unhealthy = false;
        try {
            if (credential) await this.docker.start(name, address, true);
            // A first start on a real server has taken about 27 seconds. 45 probes stay inside
            // the Console's 90-second wait for this action.
            else await this.docker.start(name, address, false, 45);
        }
        catch (error) {
            startError = error;
            unhealthy = error instanceof AgentNotHealthyError;
            if (!this.nativeGuarded) {
                if (credential || !unhealthy) throw error;
            }
        }
        if (this.nativeGuarded) {
            const after = await this.currentNative(name, NATIVE_DECISION_WAIT_MS);
            if (after.state !== 'active') {
                // Busy or held, a runtime the check did not confirm never stays up.
                try { await this.docker.stop(name); }
                catch (error) { throw new Error('Native runtime authority changed during start and the owned runtime could not be stopped', { cause: error }); }
                if (credential) throw new KeeperRefusedError(keyStoreBusy(after) ? NATIVE_KEY_STORE_BUSY_CREDENTIAL : NATIVE_HELD);
                return keyStoreBusy(after) ? { pending: true, reason: NATIVE_KEY_STORE_BUSY, running: false, healthy: null } as const
                    : { pending: false, reason: NATIVE_HELD, running: false, healthy: null } as const;
            }
        }
        if (startError !== undefined) {
            if (credential || !unhealthy) throw startError;
        }
        return { pending: false, reason: null, running: true, healthy: unhealthy ? false : true } as const;
    }
    private async ensureGatewayKey(name: string): Promise<void> {
        if (this.config.runtime.gatewayKeys[name]) return;
        const masterKeyFile = this.config.runtime.gatewayMasterKeyFile;
        if (!masterKeyFile) throw new KeeperRefusedError('Installation must supply or manage this agent gateway key');
        const setting = await readSetting(this.pool, 'models.alias_prefix');
        if (typeof setting !== 'string') throw new Error('keeper: models.alias_prefix is missing or invalid');
        const aliasPrefix = setting;
        // Validate here before touching either secret. The provisioner repeats the validation so
        // its direct callers cannot bypass it.
        gatewayModels(aliasPrefix);
        this.verifySecrets(this.paths.secretsDir);
        this.provisionSecret(masterKeyFile);
        await this.gatewayKeyProvisioner.ensure({
            gatewayUrl: this.config.runtime.gatewayUrl,
            masterKeyFile,
            secretFile: this.gatewayKeyFile(name),
            name,
            aliasPrefix,
        });
    }
    private async removeGatewayKey(name: string): Promise<void> {
        if (this.nativeGuarded) return;
        if (this.config.runtime.gatewayKeys[name]) return;
        const masterKeyFile = this.config.runtime.gatewayMasterKeyFile;
        if (!masterKeyFile) return;
        await this.gatewayKeyProvisioner.remove({
            gatewayUrl: this.config.runtime.gatewayUrl,
            masterKeyFile,
            secretFile: this.gatewayKeyFile(name),
            name,
        });
    }
    ownedSecrets(name: string): string[] {
        if (this.nativeGuarded) return [];
        return !this.config.runtime.gatewayKeys[name] && this.config.runtime.gatewayMasterKeyFile
            ? [`${name}-gateway-key`]
            : [];
    }
    private async definitions(): Promise<Map<string, AgentDefinition>> {
        return new Map((await this.pool.query("SELECT name,definition FROM agent_definitions ")).rows.map(r => [r.name, r.definition]));
    }
    private async rows() { return (await this.pool.query("SELECT * FROM agent_resources WHERE state<>'deleting' ORDER BY name")).rows; }
    private container(row: any, d: AgentDefinition, notionRevision?: string | null, granted: ReadonlySet<string> = new Set()): AgentContainer {
        const c = this.config, r = c.runtime;
        const url = new URL(r.workflowServer);
        url.pathname = `/${row.workflow_database}`;
        const role = d.role!;
        if (this.nativeGuarded && role !== 'chief-of-staff')
            throw new KeeperRefusedError('Native budget activation is supported only for the chief of staff runtime');
        const gatewayKeyFile = this.nativeGuarded ? undefined : this.gatewayKeyFile(row.name);
        const roleDefault = role === 'chief-of-staff' || role === 'creative'
            ? c.defaultBindings?.[role]
            : undefined;
        let binding = c.bindings?.[row.name] ?? roleDefault;
        // The owner's switch adds the managed key to the agent's own binding. Installation config wins:
        // a configured key is never replaced or removed here, and a missing base binding is never invented.
        if (granted.has(row.name) && role === 'chief-of-staff' && !binding?.secrets.NOTION_TOKEN_FILE) {
            if (!binding)
                throw new KeeperRefusedError('A granted agent needs an installation runtime binding');
            if (notionRevision)
                binding = { ...binding, secrets: { ...binding.secrets, NOTION_TOKEN_FILE: join(this.paths.secretsDir, INTEGRATION_SECRET_FILES.NOTION_TOKEN_FILE) } };
        }
        binding = this.withConsoleKeyMounts(role, binding, d);
        const personalGoogle = personalGoogleEnabled(d) ? personalGoogleConfig(r.google) : undefined;
        const personalMicrosoft = personalMicrosoftEnabled(d) ? r.microsoft : undefined;
        const managedRevision = binding?.secrets.NOTION_TOKEN_FILE ? notionRevision : undefined;
        if (binding?.secrets.NOTION_TOKEN_FILE && notionRevision === null) {
            const { NOTION_TOKEN_FILE: _, ...secrets } = binding.secrets;
            binding = { ...binding, secrets };
        }
        return { name: row.name, incarnation: row.ownership_token, role, notionRevision: managedRevision, bindings: bindingsFor(role, binding), address: String(row.address).split('/')[0], doors: doorsOf(d), ...(personalGoogle ? { personalGoogle } : {}), ...(personalMicrosoft ? { personalMicrosoft } : {}), runtime: { databaseUrl: r.databaseUrl, workflowUrl: url.toString(), gatewayUrl: r.gatewayUrl, proxyUrl: r.proxyUrl, schedulesLive: r.schedulesLive, ...(gatewayKeyFile ? { gatewayKeyFile } : {}), passwordFile: r.passwordFile, workflowPasswordFile: r.workflowPasswordFile, endpoints: this.connectorEndpoints().all } };
    }
    private async render(override?: {
        name: string;
        definition: AgentDefinition;
    }, omit?: string, includeRetired = false, runtimeOnly = false) {
        const defs = await this.definitions();
        if (override)
            defs.set(override.name, override.definition);
        const agents: AgentContainer[] = [];
        const notionRevision = await this.notionRevision();
        const granted = await this.notionGranted();
        const rows = await this.rows();
        const active = (await this.pool.query("SELECT name FROM agent_definitions WHERE status<>'retired'")).rows;
        if (active.some(r => r.name !== omit && !rows.some(owned => owned.name === r.name)))
            throw new Error('Register every active agent before replacing the egress seal');
        for (const row of rows) {
            const d = defs.get(row.name);
            if (isRetiredRole(d?.role) || isRetiredRole(row.applied_definition?.role)) {
                console.warn(`keeper: skipping agent ${row.name}: its role is no longer part of the engine; it is not managed here (list its address under egress.legacyConsumers if it keeps running elsewhere)`);
                continue;
            }
            // The firewall accepts sources outside the generated inventory. Missing or corrupt
            // definitions therefore MUST block replacement, never silently drop a live source.
            if (row.state !== 'retired') {
                const parsed = definitionSchema.safeParse(d);
                if (!parsed.success || parsed.data.name !== row.name ||
                    !['chief-of-staff', 'creative'].includes(parsed.data.role ?? ''))
                    throw new Error('Active resource has no usable matching definition; preserve the installed seal');
            }
            if (row.name === omit || (!includeRetired && row.state === 'retired'))
                continue;
            if (d && (!runtimeOnly || runtimeControlled(row)))
                agents.push(this.container(row, d, notionRevision, granted));
        }
        return { defs, agents };
    }
    /** The agent being saved may not grant a retired capability: refuse by name, before anything is stored. */
    private refuseUnknownGrants(name: string, d: AgentDefinition) {
        const old = d.grants.find(g => !Object.hasOwn(CAPABILITY_DOCS, g.capability));
        if (old)
            throw new KeeperRefusedError(`Agent ${name} grants ${old.capability}, which this version no longer has; remove or replace it before saving`);
    }
    /** Side-effect-free: builds the whole allow-list or throws, BEFORE anything is stored, marked or stopped.
     * Other agents' retired grants give them no hosts (logged); the saved agent's own grants stay strict. */
    private async plan(override?: {
        name: string;
        definition: AgentDefinition;
    }, omit?: string) {
        if (override)
            this.refuseUnknownGrants(override.name, override.definition);
        const { agents, defs } = await this.render(override, omit), c = this.config;
        // The outside route's hosts are the static root-config hosts, plus the https hosts of the
        // outside tools in the SAVED definitions of the agents that are being planned (the saved
        // agent included), plus the hosts of directory records a keeper action saved that are being
        // set up or are connected (so a connector no agent uses yet can be checked). Nothing else can
        // add one; a retired agent, a removed tool or a retired connector drops its host.
        const selectedRoute = this.outsideConsumer();
        const keeperAddress = this.keeperAddress();
        const rowOf = new Map((await this.rows()).map(r => [String(r.name), r]));
        const startingDirect = new Map<string, { ip: string; port: number }[]>();
        for (const a of agents) startingDirect.set(a.name, await this.startingDirectEndpoints(a, rowOf.get(a.name)));
        const outsideRoute = selectedRoute ? { ...selectedRoute, hosts: mergeRouteHosts(selectedRoute.hosts,
            agents.flatMap(a => outsideHttpsHosts(outsideToolsInEffect(defs.get(a.name)!))),
            await connectorRouteHosts(this.pool)) } : undefined;
        const e = generateEgress(agents.map(a => ({ name: a.name, address: a.address, grants: defs.get(a.name)!.grants, doors: a.doors.filter(d => d.kind === 'slack' || d.kind === 'telegram') as {
                kind: 'slack' | 'telegram';
                enabled: boolean;
            }[], infrastructureHosts: c.egress.infrastructureHosts, outsideHosts: outsideHttpsHosts(outsideToolsInEffect(defs.get(a.name)!)), connectorEndpoints: this.keyBoundEndpoints(a, rowOf.get(a.name)), directEndpoints: startingDirect.get(a.name) })),
            { ...c.egress, endpoints: this.connectorEndpoints().publicOnly, directEndpoints: [...this.connectorEndpoints().direct, ...(this.checkRoute?.direct ?? [])], legacyConsumers: c.egress.legacyConsumers.map(x => outsideRoute && x.name === outsideRoute.name ? outsideRoute : x),
                managedServices: await this.managedServices?.egress(), tolerateUnknownGrantsFor: new Set(agents.map(a => a.name).filter(n => n !== override?.name)),
                // The keeper's own checks (the Notion key test, a connector Check) leave from the keeper
                // container's pinned address: its own configured one, or the outside route's. Present in EVERY seal,
                // with or without agents, so a fresh install's first key test can reach Notion.
                ...(keeperAddress ? { keeper: { address: keeperAddress, ...(this.checkRoute?.hosts.length ? { checkHosts: this.checkRoute.hosts } : {}) } } : {}) });
        for (const s of e.skipped)
            console.warn(`keeper: agent ${s.agent} still grants ${s.capability}; it opens no network hosts until the agent is saved in the new style`);
        return Object.assign(e, { outsideRoute });
    }
    private async seal(override?: {
        name: string;
        definition: AgentDefinition;
    }, omit?: string) {
        // Plan AND apply under one definition lock (the lock is re-entrant): a plan made before a
        // definition change finishes would install a seal that misses that change, leaving the new
        // agent off the firewall list.
        await withDefinitionNamespace(this.pool, async () => { await this.apply(await this.plan(override, omit)); });
    }
    private async apply(e: ReturnType<typeof generateEgress> & { outsideRoute?: OutsideRouteConsumer }) {
        await withDefinitionNamespace(this.pool, async () => {
            const c = this.config;
            const stage = randomUUID();
            this.outsideRouteReady = undefined;
            const selected = e.outsideRoute;
            if (selected && e.squid.split('http_access deny all').length !== 2)
                throw new KeeperRefusedError('Outside route policy is unavailable');
            const squid = selected ? e.squid.replace('http_access deny all', `reply_header_add X-Lares-Route-Stage ${stage} all\nhttp_access deny all`) : e.squid;
            if (selected) atomic(join(c.egressDir, OUTSIDE_ROUTE_ATTEMPT), `${stage}\n`, 0o644);
            writeFileSync(join(c.egressDir, `${stage}.squid`), squid, { flag: 'wx', mode: 0o644 });
            writeFileSync(join(c.egressDir, `${stage}.nft`), e.nft, { flag: 'wx', mode: 0o644 });
            await this.docker.validateSquid(stage);
            await this.docker.firewall(stage, true);
            // Firewall transaction first. No start occurs until native validation, seal and proxy reload succeed.
            await this.docker.firewall(stage, false);
            atomic(join(c.egressDir, INSTALLED_STAGE), `${stage}\n`, 0o644);
            atomic(join(c.egressDir, 'squid.conf'), squid, 0o644);
            this.keeperChecksStage = undefined;
            await this.docker.reloadSquid();
            this.keeperChecksStage = squid.includes(KEEPER_CHECK_ALLOW) ? stage : undefined;
            if (selected) {
                const deadlineAtMs = Date.now() + 1000;
                if (!this.docker.acknowledgeOutsideStage) throw new KeeperRefusedError('Outside route acknowledgement is unavailable');
                await this.docker.acknowledgeOutsideStage(stage, selected.address, c.runtime.proxyUrl, deadlineAtMs);
                this.outsideRouteReady = { epoch: this.outsideControllerEpoch, stage, sourceAddress: selected.address,
                    squidHash: createHash('sha256').update(squid).digest('hex'), nftHash: createHash('sha256').update(e.nft).digest('hex'),
                    basePolicyHash: this.outsideBasePolicyHash(e, selected), hosts: selected.hosts };
            }
        });
    }
    private readonly outsideControllerEpoch = randomUUID();
    private outsideRouteReady?: { epoch: string; stage: string; sourceAddress: string; squidHash: string; nftHash: string; basePolicyHash: string; hosts: readonly string[] };
    private readonly outsideRouteLeases = new WeakMap<object, { active: boolean; destination: string; policyHash: string; sourceAddress: string; proxyUrl: string; epoch: string; stage: string; deadlineAtMs: number; namespaceClient: ReturnType<typeof requireDefinitionNamespace> }>();
    /** The keeper container's pinned address, the source of its own checks. The outside route's address when
     * outside custody is on (the same address by construction), else the one keeper.json carries. Undefined on an
     * older keeper.json with neither: the keeper then opens no check rule. */
    private keeperAddress(): string | undefined {
        return this.outsideConsumer()?.address ?? this.paths.keeperAddress;
    }
    private outsideConsumer(): OutsideRouteConsumer | undefined {
        const selected = this.paths.outsideCustody;
        if (!selected) return undefined;
        const matches = this.config.egress.legacyConsumers.filter(consumer => consumer.name === selected.routeConsumerName);
        if (matches.length !== 1 || isIP(matches[0]!.address) !== 4)
            throw new KeeperRefusedError('Outside route source is unavailable');
        return matches[0];
    }
    private outsideBasePolicyHash(e: ReturnType<typeof generateEgress>, consumer: OutsideRouteConsumer): string {
        return createHash('sha256').update(JSON.stringify(['lares-outside-route-v1', consumer.name, consumer.address,
            [...new Set(consumer.hosts)].sort(), this.config.runtime.proxyUrl, e.squid, e.nft])).digest('hex');
    }
    private destinationPolicy(destination: string, basePolicyHash: string, hosts: readonly string[]): { policyHash: string; host: string } {
        let url: URL;
        try { url = new URL(destination); } catch { throw new KeeperRefusedError('Outside destination is unavailable'); }
        if (url.protocol !== 'https:' || url.username || url.password || url.port && url.port !== '443' || url.hash ||
            url.hostname.endsWith('.invalid')) throw new KeeperRefusedError('Outside destination is unavailable');
        if (!this.outsideConsumer() || !hosts.some(host => host === url.hostname || host.startsWith('.') && url.hostname.endsWith(host)))
            throw new KeeperRefusedError('Outside destination is unavailable');
        return { policyHash: createHash('sha256').update(JSON.stringify(['lares-outside-destination-v1', basePolicyHash, url.href])).digest('hex'), host: url.hostname };
    }
    private async assertCurrentOutsideRoute(destination: string, expectedPolicyHash: string, deadlineAtMs: number): Promise<OutsideRouteReview> {
        const namespaceClient = requireDefinitionNamespace();
        if (deadlineAtMs <= Date.now()) throw new KeeperRefusedError('Outside route is unavailable');
        const selected = this.outsideConsumer(), ready = this.outsideRouteReady;
        if (!selected || !ready || ready.epoch !== this.outsideControllerEpoch || ready.sourceAddress !== selected.address)
            throw new KeeperRefusedError('Outside route is unavailable');
        const derived = this.destinationPolicy(destination, ready.basePolicyHash, ready.hosts);
        if (derived.policyHash !== expectedPolicyHash) throw new KeeperRefusedError('Outside route changed; review the destination again');
        const read = (file: string) => readFileSync(join(this.config.egressDir, file), 'utf8');
        let stage: string;
        try {
            stage = read(OUTSIDE_ROUTE_ATTEMPT).trim();
            if (stage !== ready.stage || read(INSTALLED_STAGE).trim() !== ready.stage ||
                createHash('sha256').update(read(`${ready.stage}.squid`)).digest('hex') !== ready.squidHash ||
                createHash('sha256').update(read(`${ready.stage}.nft`)).digest('hex') !== ready.nftHash ||
                createHash('sha256').update(read('squid.conf')).digest('hex') !== ready.squidHash)
                throw new Error('stale');
        } catch { this.outsideRouteReady = undefined; throw new KeeperRefusedError('Outside route is unavailable'); }
        if (!this.docker.acknowledgeOutsideStage) throw new KeeperRefusedError('Outside route is unavailable');
        const proxyUrl = this.config.runtime.proxyUrl;
        await this.docker.acknowledgeOutsideStage(ready.stage, selected.address, proxyUrl, deadlineAtMs);
        if (requireDefinitionNamespace() !== namespaceClient || deadlineAtMs <= Date.now() ||
            this.outsideControllerEpoch !== ready.epoch || this.outsideRouteReady !== ready ||
            this.outsideConsumer()?.address !== selected.address || this.config.runtime.proxyUrl !== proxyUrl)
            throw new KeeperRefusedError('Outside route is unavailable');
        return { policyHash: derived.policyHash, sourceAddress: selected.address, proxyUrl: new URL(proxyUrl).href };
    }
    /** Review is usable only while this process holds the shared definition namespace and
     * the exact currently acknowledged route remains selected by root configuration. */
    async reviewOutsideRoute(destination: string, deadlineAtMs: number): Promise<OutsideRouteReview> {
        return withDefinitionNamespace(this.pool, async () => {
            const ready = this.outsideRouteReady;
            if (!ready) throw new KeeperRefusedError('Outside route is unavailable');
            const hash = this.destinationPolicy(destination, ready.basePolicyHash, ready.hosts).policyHash;
            return this.assertCurrentOutsideRoute(destination, hash, deadlineAtMs);
        }, { deadlineAtMs });
    }
    /** The callback is the trusted discovery implementation; its lease check is callable only
     * while the namespace gate remains held and must run immediately before transport. */
    async withAppliedOutsideRoute<T>(destination: string, expectedPolicyHash: string, deadlineAtMs: number,
        work: (lease: OutsideRouteLease) => Promise<T>): Promise<T> {
        return withDefinitionNamespace(this.pool, async () => {
            const namespaceClient = requireDefinitionNamespace();
            const ready = this.outsideRouteReady;
            if (!ready) throw new KeeperRefusedError('Outside route is unavailable');
            const derived = this.destinationPolicy(destination, ready.basePolicyHash, ready.hosts);
            if (derived.policyHash !== expectedPolicyHash) throw new KeeperRefusedError('Outside route changed; review the destination again');
            const state = { active: true, destination, policyHash: expectedPolicyHash, sourceAddress: ready.sourceAddress,
                proxyUrl: new URL(this.config.runtime.proxyUrl).href, epoch: ready.epoch, stage: ready.stage, deadlineAtMs, namespaceClient };
            let lease!: OutsideRouteLease;
            lease = Object.freeze({ assertCurrent: async () => {
                const current = this.outsideRouteLeases.get(lease as object);
                if (!current?.active || current !== state || Date.now() >= current.deadlineAtMs ||
                    current.epoch !== this.outsideControllerEpoch || requireDefinitionNamespace() !== current.namespaceClient)
                    throw new KeeperRefusedError('Outside route lease is unavailable');
                const reviewed = await this.assertCurrentOutsideRoute(current.destination, current.policyHash, current.deadlineAtMs);
                if (this.outsideRouteLeases.get(lease as object) !== current || !current.active || Date.now() >= current.deadlineAtMs ||
                    requireDefinitionNamespace() !== current.namespaceClient || current.epoch !== this.outsideControllerEpoch ||
                    reviewed.sourceAddress !== current.sourceAddress || reviewed.proxyUrl !== current.proxyUrl ||
                    this.outsideRouteReady?.stage !== current.stage || this.outsideRouteReady?.epoch !== current.epoch)
                    throw new KeeperRefusedError('Outside route lease is unavailable');
                return reviewed;
            } });
            this.outsideRouteLeases.set(lease as object, state);
            try {
                await lease.assertCurrent();
                const result = await work(lease);
                await lease.assertCurrent();
                return result;
            } finally {
                state.active = false;
                this.outsideRouteLeases.delete(lease as object);
            }
        }, { deadlineAtMs });
    }
    private resealing: Promise<void> = Promise.resolve();
    /** The stage of the last proxy configuration THIS process wrote and reloaded that carries the
     * keeper's own check rule. Unset until then: an install-time `deny all`, or a squid.conf left
     * by an earlier keeper, is never trusted to have it. */
    private keeperChecksStage?: string;
    /** Before a key test the keeper runs itself: make sure the proxy carries the keeper's own
     * check rule. Waits for the startup seal first (it normally installs the rule); only when that
     * did not, seals once now. Needs the keeper's address (its own, or the outside route's); without it there
     * is nothing to open. Never throws: a failure logs one line and the test reports what it meets. */
    async prepareKeeperChecks(): Promise<void> {
        await this.resealing;
        if (this.keeperChecksStage || !this.keeperAddress()) return;
        try {
            // Plan AND apply under the definition namespace: a plan made before a concurrent
            // definition change finishes would install a seal that misses that change.
            const sealed = await withDefinitionNamespace(this.pool, async () => {
                if (this.keeperChecksStage) return false;
                await this.seal();
                return true;
            });
            if (sealed) console.log('keeper: the proxy now lets the keeper run its own key checks');
        } catch (error) {
            console.error(`keeper: could not open the keeper's own key checks in the proxy (${(error as Error).message}); the test goes ahead and reports what it meets`);
        }
    }
    /** Startup: a reboot empties the kernel's nft tables, so re-apply the last firewall this keeper
     * installed, unchanged. Not a fresh render: that reads the database, and a definition gone invalid
     * would block it. The one exception is a Check cut short (its marker is there): then a fresh seal is
     * tried first, so its temporary route is not put back. The proxy needs nothing; it reads squid.conf
     * from disk when it starts. One attempt; never throws. On failure it logs one line and the next agent
     * change seals afresh. */
    resealAtStart(): Promise<void> {
        this.outsideRouteReady = undefined;
        const reapplied = withDefinitionNamespace(this.pool, async () => {
            // A Check cut short leaves its marker, and the recorded firewall may still carry its temporary route,
            // open to the whole server for a private address. Never replay that: seal afresh from the settings
            // alone. Only if that fails is the recorded firewall replayed (a firewall with one extra destination is
            // safer than none); the marker then stays, and the clean-up after this refuses connector changes and
            // keeps the keeper from starting agents.
            try { lstatSync(this.checkMarker); } catch { return await this.replayInstalled(); }
            try {
                await this.seal();
                unlinkSync(this.checkMarker);
                console.log('keeper: sealed the outbound firewall afresh at startup, without the temporary check route an earlier run left');
                return;
            } catch (error) {
                console.error(`keeper: could not seal the outbound firewall afresh at startup (${(error as Error).message}); the installed one is re-applied, and the temporary check route an earlier run left may still be open`);
            }
            await this.replayInstalled();
        });
        // The outside route is acknowledged only by a full seal, never by the replay above. With
        // outside custody on, take one so the route is usable after a restart; a failure only logs.
        this.resealing = reapplied.then(async () => {
            try {
                if (!this.outsideConsumer()) return;
                await this.seal();
                console.log('keeper: outside route acknowledged at startup');
            } catch (error) {
                console.error(`keeper: the outside route is not ready (${(error as Error).message}); it becomes ready at the next agent change`);
            }
        });
        return this.resealing;
    }
    private async replayInstalled(): Promise<void> {
        const dir = this.config.egressDir;
        const read = (file: string, missing: string) => {
            try { return readFileSync(join(dir, file), 'utf8'); }
            catch (error) { throw new Error((error as NodeJS.ErrnoException).code === 'ENOENT' ? missing : `${file} is unreadable`); }
        };
        let stage: string;
        try {
            stage = read(INSTALLED_STAGE, 'no firewall is on record yet').trim();
            if (!/^[a-f0-9-]{36}$/.test(stage)) throw new Error(`${INSTALLED_STAGE} does not name a stage`);
            const nft = read(`${stage}.nft`, `the recorded ${stage}.nft is missing`);
            // An installed table without a drop rule seals no source: never re-apply an empty seal.
            if (!nft.includes('table inet lares_egress {') || !/^\s*counter drop$/m.test(nft)) throw new Error('the recorded firewall seals no agent');
        }
        catch (error) {
            console.error(`keeper: nothing to re-apply for the outbound firewall at startup (${(error as Error).message}); nothing was changed, the next agent change installs it`);
            return;
        }
        try {
            await this.docker.firewall(stage, true);
            await this.docker.firewall(stage, false);
            console.log('keeper: re-applied the installed outbound firewall at startup');
        }
        catch (error) {
            console.error(`keeper: could not re-apply the outbound firewall at startup (${(error as Error).message}); agents run without it until the next agent change`);
        }
    }
    /** Startup, after a reboot: Docker restarts every container at once, and an agent whose folder from
     * this keeper (the model-purpose socket folder under /run, empty after every boot) does not exist yet
     * fails to create and is never retried. Once the keeper has made its folders, bring each agent that
     * already had a container back through the same start step `lares agent start` ends with. An agent
     * that is running, never started, retired, waiting for changes or held for budget activation is left
     * alone. One failure never blocks the others, and nothing here throws. Runs once; it does not loop. */
    async startAgentsAtBoot(): Promise<void> {
        await this.resealing;
        try {
            const record = await this.credentialState?.();
            if (record?.activationIntent) {
                console.error('keeper: agents were not started at startup because a credential change is waiting to be finished; finish it, then run: sudo lares agent start <name>');
                return;
            }
            if (!this.docker.inspect) return;
            const rows = (await this.pool.query(`SELECT r.name FROM agent_resources r JOIN agent_definitions d ON d.name=r.name
                WHERE r.state='ready' AND d.status='valid' ORDER BY r.name`)).rows;
            // A connector startup recovery left "Not working" keeps its consumers off; every other agent starts.
            const heldBy = new Map<string, string>();
            for (const connector of this.connectors?.notWorkingAtStart() ?? [])
                for (const name of await this.consumersOf(connector)) if (!heldBy.has(name)) heldBy.set(name, connector.label);
            for (const { name } of rows) {
                const label = heldBy.get(name);
                if (label) { console.error(`keeper: agent ${name} was not started at startup because the ${label} connection is not working; save it again in the console, then run: sudo lares agent start ${name}`); continue; }
                try {
                    // A busy key store is tried again, not held; the namespace is free between tries.
                    let outcome: string;
                    for (let attempt = 1; ; attempt++) {
                        outcome = await withDefinitionNamespace(this.pool, async () => {
                            const row = await this.storage.row(name);
                            if (!runtimeControlled(row) || row.state !== 'ready' || !row.applied_definition || isRetiredRole(row.applied_definition.role)) return 'skip';
                            if (row.pending) return 'pending';
                            let found;
                            try { found = await this.docker.inspect!(name); }
                            catch (error) { if (error instanceof NoOwnedContainerError) return 'never-started'; throw error; }
                            if (found.running) return 'running';
                            const result = await this.startWithCurrentAuthority(name, String(row.address).split('/')[0]);
                            if (result.reason === NATIVE_KEY_STORE_BUSY) return 'busy';
                            return result.running ? (result.healthy ? 'started' : 'started-unhealthy') : `held: ${result.reason}`;
                        });
                        if (outcome !== 'busy' || attempt >= this.bootBusyRetry.attempts) break;
                        // Never keeps a stopping keeper alive.
                        await new Promise(resolve => setTimeout(resolve, this.bootBusyRetry.delayMs).unref());
                    }
                    if (outcome === 'busy') console.error(`keeper: agent ${name} was not started at startup yet (the spending-key store was busy); start it with: sudo lares agent start ${name}`);
                    else if (outcome === 'started') console.log(`keeper: started agent ${name} after the server came up`);
                    else if (outcome === 'started-unhealthy') console.error(`keeper: agent ${name} was started after the server came up but did not report healthy in time; check it with: sudo lares agent start ${name}`);
                    else if (outcome === 'pending') console.error(`keeper: agent ${name} was not started at startup because it has changes waiting to be applied; apply them in the console`);
                    else if (outcome.startsWith('held')) console.error(`keeper: agent ${name} was not started at startup (${outcome.slice(6)})`);
                }
                catch (error) {
                    console.error(`keeper: could not start agent ${name} after the server came up (${(error as Error).message}); start it with: sudo lares agent start ${name}`);
                }
            }
        }
        catch (error) {
            console.error(`keeper: could not check which agents to start at startup (${(error as Error).message}); start them with: sudo lares agent start <name>`);
        }
    }
    /** The Notion meetings database chosen in the console. A stored value (even an empty one, "none on
     * purpose") wins over the installation file; with no stored value the file's value stays. */
    private async applyMeetingsSource(a: AgentContainer): Promise<void> {
        if (a.role !== 'chief-of-staff') return;
        const stored = await readSetting(this.pool, 'notion.meetings_data_source');
        if (typeof stored !== 'string') return;
        const environment = { ...(a.bindings?.environment ?? {}) };
        if (stored === '') delete environment.NOTION_MEETINGS_DATA_SOURCE_ID;
        else environment.NOTION_MEETINGS_DATA_SOURCE_ID = stored;
        a.bindings = { role: 'chief-of-staff', ...a.bindings, environment, mounts: a.bindings?.mounts ?? [], secrets: a.bindings?.secrets ?? {} };
    }
    /** The agent settings chosen in the console (agent-environment.ts). Same rule as the meetings
     * source: a stored value, even an empty one, wins over the installation file. */
    private async applyConsoleEnvironment(a: AgentContainer): Promise<void> {
        const environment = { ...(a.bindings?.environment ?? {}) } as Record<string, string>;
        let changed = false;
        for (const entry of CONSOLE_ENVIRONMENT) {
            if (!entry.roles.includes(a.role)) continue;
            const stored = await readSetting(this.pool, entry.setting);
            if (typeof stored !== 'string') continue;
            if (stored === '') delete environment[entry.key];
            else environment[entry.key] = stored;
            changed = true;
        }
        // A setting nobody gave a value (or that was saved empty) takes its installation default.
        for (const entry of CONSOLE_ENVIRONMENT) {
            if (!entry.roles.includes(a.role) || environment[entry.key]) continue;
            const value = this.environmentDefault(entry.key);
            if (value === undefined) continue;
            environment[entry.key] = value;
            changed = true;
        }
        if (a.role === 'chief-of-staff' && await this.applyStartingPipelines(environment)) changed = true;
        if (changed) a.bindings = { role: a.role === 'creative' ? 'creative' : 'chief-of-staff', ...a.bindings, environment, mounts: a.bindings?.mounts ?? [], secrets: a.bindings?.secrets ?? {} };
    }
    /** The older pipelines setting (CRM_BRANDS) is only the starting purposes of the CRM pipelines (ADR-0038, Decision 5).
     * Once the owner has saved CRM field choices, those are the whole truth and the old setting is not handed out at all.
     * Until then the value the console stored earlier wins over the installation file, as it did when it was a console
     * setting (an empty one removes it). True when the environment changed. */
    private async applyStartingPipelines(environment: Record<string, string>): Promise<boolean> {
        if (this.connectors?.saved('crm')?.mapping !== undefined) {
            if (!('CRM_BRANDS' in environment)) return false;
            delete environment.CRM_BRANDS;
            return true;
        }
        const stored = await readSetting(this.pool, STARTING_PIPELINES_SETTING);
        if (typeof stored !== 'string') return false;
        if (stored === '') delete environment.CRM_BRANDS;
        else environment.CRM_BRANDS = stored;
        return true;
    }
    /** What an agent gets for one console-settable environment key when nothing else sets it. */
    environmentDefault(key: string): string | undefined {
        return CONSOLE_ENVIRONMENT_BY_KEY.get(key)?.defaultValue?.({ publicOrigin: this.paths.publicDoorOrigin });
    }
    /** What the installation file alone gives this agent for one console-settable environment key. */
    environmentFallback(name: string, key: string, role = 'chief-of-staff'): string | undefined {
        const roleDefault = role === 'creative' ? this.config.defaultBindings?.creative : this.config.defaultBindings?.['chief-of-staff'];
        return (this.config.bindings?.[name] ?? roleDefault)?.environment[key as 'TZ'];
    }
    /** What the installation file alone says about the meetings database (the older way to set it). */
    meetingsSourceFallback(name: string): string | undefined {
        return (this.config.bindings?.[name] ?? this.config.defaultBindings?.['chief-of-staff'])?.environment.NOTION_MEETINGS_DATA_SOURCE_ID;
    }
    /** Restarts one ready, fully applied agent so that a changed installation-wide setting reaches it.
     * An agent with other changes waiting is left alone (restarting it would apply those too); a
     * stopped one just picks the setting up on its next start. */
    async applyInstallationSettings(name: string, opts: { logsSaved?: boolean } = {}): Promise<'restarted' | 'waiting' | 'stopped'> {
        const row = await this.storage.row(name);
        if (!runtimeControlled(row) || row.state !== 'ready' || row.pending || !row.applied_definition) return 'waiting';
        // Held or busy, nothing has been touched yet.
        if (this.nativeGuarded && (await this.currentNative(name, NATIVE_DECISION_WAIT_MS)).state !== 'active') return 'waiting';
        const plan = await this.plan();
        const definitionFiles = await this.definitionFiles(name);
        await this.publishCompose();
        if ((await this.imageState(name)) === 'stopped') return 'stopped';
        const drainDeadline = Date.now() + this.replyDrain.limitMs;
        await this.waitForReplyToFinish(name, drainDeadline);
        // Recreating the container discards its log, the evidence of what went wrong. A change that already saved
        // it (a connector change) is not saved twice. If it cannot be saved nothing is touched: the agent keeps
        // running on its old settings and the caller reports it as waiting.
        if (!opts.logsSaved) {
            try { await this.keepContainerLog(name, 'settings-change'); }
            catch (error) { console.error(`keeper: the log of agent ${name} could not be saved (${(error as Error).name}); it was not restarted`); return 'waiting'; }
        }
        // Saving the log can take a while, and a delivery may have started a new reply meanwhile: look again right
        // before the stop, within the same limit, so that reply is not cut off.
        await this.waitForReplyToFinish(name, drainDeadline);
        await this.docker.stop(name);
        let result: { running: boolean; healthy: boolean | null; reason: string | null };
        try {
            await this.apply(plan);
            result = await this.startWithCurrentAuthority(name, String(row.address).split('/')[0]);
        }
        catch (error) {
            // The firewall step or the start itself failed, so the agent is stopped. Mark it pending so
            // the console offers Apply, which starts it again; the failure still reaches the caller unchanged.
            try {
                await this.pool.query('UPDATE agent_resources SET pending=true,pending_reason=$2,updated_at=now() WHERE name=$1', [name, SETTINGS_RESTART_FAILED]);
            }
            catch (updateError) {
                // Still the original failure; the one from marking the row rides along as its cause.
                if (error instanceof Error) {
                    try { Object.defineProperty(error, 'cause', { value: new AggregateError([...(error.cause === undefined ? [] : [error.cause]), updateError], 'the stopped agent could not be marked as pending'), writable: true, configurable: true, enumerable: false }); }
                    catch { /* A frozen error keeps its own cause. */ }
                }
            }
            throw error;
        }
        // Held by the budget guard after the restart: stopped, and status() already says why. A busy key store
        // instead leaves it stopped and waiting for Apply, which starts it.
        if (result.running !== true) {
            if (result.reason === NATIVE_KEY_STORE_BUSY)
                await this.pool.query('UPDATE agent_resources SET pending=true,pending_reason=$2,updated_at=now() WHERE name=$1', [name, NATIVE_KEY_STORE_BUSY]);
            return 'stopped';
        }
        // From here the agent is running. A failure in recording that start fails the caller, as it
        // always did, but never marks a running agent as one that could not start.
        await this.recordSuccessfulDefinitionStart(name, definitionFiles, result);
        return 'restarted';
    }
    private async connections(a: AgentContainer, apply: boolean): Promise<AgentContainer> {
        await this.applyMeetingsSource(a);
        await this.applyConsoleEnvironment(a);
        const result=await this.pool.query(`SELECT kind,principal,revision,owner_email,org,mailbox,applied_connection FROM agent_door_connections
          WHERE agent=$1 AND incarnation=$2::uuid AND principal IS NOT NULL
          ORDER BY claimed_at NULLS LAST,kind`,[a.name,a.incarnation]);
        const rows=result.rows.map(c=>apply?c:c.applied_connection).filter(Boolean);
        a.claims=rows.filter(c=>a.doors.some(d=>d.kind===c.kind&&d.enabled)).map(c=>({kind:c.kind,principal:c.principal,revision:c.revision,owner:c.owner_email}));
        verifyPersonalReadSecretSources(a);
        // One approver per agent: the owner of the earliest claim among the connections in use.
        // The rows are already in claim order, so this is the same answer whatever order they arrive in.
        const used=rows.filter(c=>a.claims!.some(x=>x.kind===c.kind));
        a.consoleOwner=used[0]?.owner_email;
        return a;
    }
    /** The prefix every agent derives its purpose model names from (LARES_MODEL_PREFIX). No fallback name. */
    private async modelPrefix(): Promise<string> {
        const setting = await readSetting(this.pool, 'models.alias_prefix');
        try {
            if (typeof setting !== 'string') throw new Error('missing');
            gatewayModels(setting);
            return setting;
        }
        catch { throw new KeeperRefusedError('Set models.alias_prefix (the gateway\'s model-name prefix) before starting agents'); }
    }
    private async publishCompose(override?: {
        name: string;
        definition: AgentDefinition;
    }, omit?: string) {
        const modelPrefix = await this.modelPrefix();
        const { agents } = await this.render(override, omit, true, true);
        // Keep applied door/role mounts for other pending agents: save must never restart them implicitly.
        const rows = await this.rows();
        const granted = await this.notionGranted();
        for (let i = 0; i < agents.length; i++) {
            const row = rows.find(r => r.name === agents[i].name);
            if (row.applied_definition && agents[i].name !== override?.name)
                agents[i] = this.container(row, row.applied_definition, agents[i]!.notionRevision, granted);
        }
        for (let i=0;i<agents.length;i++) agents[i]=await this.connections(agents[i],agents[i].name===override?.name);
        atomic(this.config.composeFile, renderAgentsCompose(agents, { network: this.config.network, imageByRole: this.config.imageByRole, agentsDir: this.paths.agentsDir, secretsDir: this.paths.secretsDir, maintenanceAdmission: this.config.maintenanceAdmission, vaultRuntimeDir: this.paths.vaultRuntimeDir, modelPurposeRuntimeDir: this.paths.modelPurposeRuntimeDir, modelPrefix, consoleAdministrator: this.paths.credentials?.administrator }));
        await this.docker.config();
    }
    async prepare(name: string, d: AgentDefinition, create: boolean) {
        // Preflight BEFORE definition writes. New database/address provision is later, after audited publication.
        if (this.nativeGuarded) {
            if (d.role !== 'chief-of-staff') throw new KeeperRefusedError('Native budget activation is supported only for the chief of staff runtime');
            if (!this.paths.modelPurposeRuntimeDir) throw new KeeperRefusedError('Managed model-purpose transport is not configured');
            if (typeof d.model !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(d.model)) throw new KeeperRefusedError('Managed model-purpose alias is required');
            await this.refuseUnsupportedNativeInventory();
        } else this.gatewayKeyFile(name);
        for (const door of doorsOf(d))
            if (door.enabled) {
                if(!ROLE_DOORS[d.role??'']?.includes(door.kind))throw new KeeperRefusedError('This role does not support that door');
                if (!(door.kind in DOOR_FILES))
                    throw new KeeperRefusedError('This door has no runnable adapter contract');
                for (const suffix of Object.values(DOOR_FILES[door.kind as keyof typeof DOOR_FILES])) {
                    let valid = false;
                    try {
                        const st = lstatSync(join(this.paths.secretsDir, `${name}-${suffix}`));
                        valid = st.isFile() && !st.isSymbolicLink() && st.size > 0;
                    }
                    catch { }
                    if (!valid)
                        throw new KeeperRefusedError(door.kind === 'slack'
                            ? 'Slack needs a bot token and a signing secret before it can be turned on. Save the credentials first.'
                            : 'Telegram needs a bot token before it can be turned on. Save the credentials first.');
                }
            }
        const row = await this.storage.row(name);
        refusePendingRetirement(row);
        if (!create && !runtimeControlled(row))
            throw new KeeperRefusedError('Migrate existing resource ownership before saving');
        if (create && row)
            throw new KeeperRefusedError('Prior resources require reconciliation before name reuse');
        if (!create && this.nativeGuarded) await this.refuseModelWithoutKey(name, row, d);
        const candidate=this.container(row ?? { name, address: '192.0.2.2', workflow_database: 'lares_preflight' }, d, await this.notionRevision(), await this.notionGranted());
        verifyBindingSources(candidate.bindings);
        verifyPersonalReadSecretSources(candidate);
        // Build the allow-list now so a refusal happens before the definition is stored. A new agent has no resource row yet.
        if (create) this.refuseUnknownGrants(name, d); else await this.plan({ name, definition: d });
    }
    /** A started agent's model name can change only to a name it already holds a working spending key for (the
     * owner's extra keys from budget setup). An agent that is not running on a key yet is left alone: its next
     * `lares agent start` makes the key for whatever model name it then has. */
    private async refuseModelWithoutKey(name: string, row: any, d: AgentDefinition): Promise<void> {
        if (!this.nativeAuthority || !row?.applied_definition || row.applied_definition.model === d.model ||
            typeof row.ownership_token !== 'string' || typeof d.model !== 'string') return;
        // A busy store answers neither check, so the change is refused rather than let through unchecked.
        const running = await this.currentNative(name, NATIVE_DECISION_WAIT_MS);
        if (keyStoreBusy(running)) throw new KeeperRefusedError(NATIVE_KEY_STORE_BUSY_MODEL);
        if (running.state !== 'active') return;
        const target = await this.nativeAuthority.current({ agent: name, incarnation: row.ownership_token, purposeAlias: d.model }, 'model-change', { waitMs: NATIVE_DECISION_WAIT_MS });
        if (target && keyStoreBusy(target)) throw new KeeperRefusedError(NATIVE_KEY_STORE_BUSY_MODEL);
        if (target?.state !== 'active')
            throw new KeeperRefusedError(`This agent has no working spending key for the model name ${d.model}, so its model was not changed. A key exists only for a model name the gateway serves and budget setup priced. While the agent is still on the model name budget setup was made for, sudo lares agent start ${name} on the server makes the keys for the other priced names.`);
    }
    async create(name: string, d: AgentDefinition) {
        if (this.nativeGuarded && (d.role !== 'chief-of-staff' || !this.paths.modelPurposeRuntimeDir || typeof d.model !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(d.model)))
            throw new KeeperRefusedError(d.role !== 'chief-of-staff'
                ? 'Native budget activation is supported only for the chief of staff runtime'
                : 'Managed model-purpose transport is not configured');
        await this.storage.provision(name, nextAddress(await this.takenAddresses(), this.config.subnet));
        return this.reconcile(name, d);
    }
    async saved(name: string, d: AgentDefinition, options: { neverStop?: boolean } = {}) {
        const row = await this.storage.row(name);
        if (!runtimeControlled(row))
            throw new KeeperRefusedError('Migrate this existing agent runtime control before saving');
        refusePendingRetirement(row);
        if (!this.nativeGuarded) await this.ensureGatewayKey(name);
        // Before any stop: a list that cannot be built changes no rule, so the agent keeps running its applied definition.
        const plan = await this.plan({ name, definition: d }).catch(async error => {
            if (!(error instanceof KeeperRefusedError)) await this.pool.query('UPDATE agent_resources SET pending=true,pending_reason=$2,updated_at=now() WHERE name=$1', [name, 'Egress list could not be built; nothing was changed']);
            throw error;
        });
        const restartNeeded = !row.applied_definition || restartFingerprint(row.applied_definition, this.restartOptions) !== restartFingerprint(d, this.restartOptions);
        const nativeState = this.nativeGuarded ? await this.currentNative(name, NATIVE_DECISION_WAIT_MS) : { state: 'active' as const };
        // A busy key store said nothing about this agent: it is not stopped for it, and the save goes on as for an
        // active agent (the reader's line says the store was busy). Its model calls are still checked one by one.
        const busy = keyStoreBusy(nativeState);
        if (this.nativeGuarded && nativeState.state !== 'active' && !busy && !options.neverStop) {
            // One fixed phrase per cause, never a value; the reader's own "is held" line names the failed step.
            const why = restartNeeded ? 'the saved change (doors, role, personal accounts or model) takes effect when Apply restarts it'
                : nativeState.detail === 'no-matching-key' ? 'no spending key matches this agent, its incarnation and its model name (it has not been started with its key yet)'
                : nativeState.detail === 'definition-not-ready' ? 'the saved definition is not valid, has a change waiting, or does not match its files'
                : 'the budget check refused it; the keeper line saying why it is held names the step';
            console.error(`keeper: agent ${name} was stopped after a save: ${why}`);
            await this.docker.stop(name);
        }
        const pending = row.pending || restartNeeded || row.state === 'provisioning';
        await this.pool.query('UPDATE agent_resources SET pending=$2,pending_reason=$3,updated_at=now() WHERE name=$1', [name, true, 'Egress reconciliation in progress']);
        try {
            await this.apply(plan);
        }
        catch (error) {
            await this.docker.stop(name);
            // 'Egress reconciliation in progress' is no longer true: say what happened and what to press.
            try {
                await this.pool.query('UPDATE agent_resources SET pending=true,pending_reason=$2,updated_at=now() WHERE name=$1', [name, 'The firewall could not be updated, so the agent was stopped; press Apply connection changes to try again.']);
            }
            catch (updateError) {
                if (error instanceof Error) {
                    try { Object.defineProperty(error, 'cause', { value: new AggregateError([...(error.cause === undefined ? [] : [error.cause]), updateError], 'the stopped agent could not be marked as pending'), writable: true, configurable: true, enumerable: false }); }
                    catch { /* A frozen error keeps its own cause. */ }
                }
            }
            throw error;
        }
        const reason = pending ? 'Apply connection changes (restarts agent)' : null;
        // A save that changes nothing needing a restart, on an agent with nothing waiting, is applied as it is
        // saved: the code that reads the applied definition (approvals, outside tools, mail, routing) sees the edit
        // now, as the running agent does. A change that waits for Apply leaves the applied definition alone.
        if (pending) await this.pool.query('UPDATE agent_resources SET pending=$2,pending_reason=$3,updated_at=now() WHERE name=$1', [name, pending, reason]);
        else {
            await this.pool.query('UPDATE agent_resources SET applied_definition=$2::jsonb,pending=false,pending_reason=NULL,updated_at=now() WHERE name=$1', [name, JSON.stringify(d)]);
            // It is also the point a later failed Apply goes back to, so that only the change still waiting is
            // undone. An agent that has never started keeps its first-activation path and has no such point yet.
            const dir = join(this.paths.agentsDir, name), files = await this.definitionFiles(name);
            if (files && appliedDefinitionGeneration(dir) && !hasFirstActivation(dir)) {
                const previous = preservedDefinitionGeneration(dir);
                recordAppliedDefinition(dir, files);
                if (previous) forgetDefinitionGeneration(dir, previous);
            }
        }
        return { pending, reason: nativeState.state === 'held' && !busy ? nativeState.reason : reason };
    }
    async reconcile(name: string, d: AgentDefinition) {
        let row = await this.storage.row(name);
        if (!runtimeControlled(row) || !['ready','provisioning'].includes(row.state) || (row.state === 'provisioning' && row.ownership !== 'owned'))
            throw new KeeperRefusedError('Active runtime control required for reconciliation');
        refusePendingRetirement(row);
        if (!this.nativeGuarded) await this.ensureGatewayKey(name);
        if (row.state === 'provisioning')
            row = await this.storage.provision(name, String(row.address).split('/')[0]);
        if (row.state !== 'ready')
            throw new KeeperRefusedError('Only active resources can reconcile');
        await this.modelPrefix(); // Refuse before anything is marked, published or stopped.
        const plan = await this.plan({ name, definition: d }); // Before pending, publish and stop: an unbuildable list must not take the agent down.
        const definitionFiles = await this.definitionFiles(name);
        await this.pool.query("UPDATE agent_resources SET pending=true,pending_reason='Runtime reconciliation in progress',updated_at=now() WHERE name=$1", [name]);
        const a = await this.connections(this.container(row, d, await this.notionRevision(), await this.notionGranted()),true);
        verifyBindingSources(a.bindings);
        verifyPersonalReadSecretSources(a);
        this.verifySecrets(this.paths.secretsDir);
        const controlSecret = join(this.paths.secretsDir, `${name}-runtime-control`);
        try { const fd = openSync(controlSecret, 'wx', 0o600); try { writeFileSync(fd, randomBytes(32).toString('hex')); fsyncSync(fd); } finally { closeSync(fd); } }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        this.provisionSecret(controlSecret);
        for (const path of [...(a.runtime.gatewayKeyFile ? [a.runtime.gatewayKeyFile] : []), a.runtime.passwordFile, a.runtime.workflowPasswordFile, ...Object.values(a.bindings?.secrets ?? {}), ...personalReadSecretFiles(a), ...a.doors.filter(d => d.enabled).flatMap(d => Object.values(DOOR_FILES[d.kind as keyof typeof DOOR_FILES] ?? {}).map(s => join(this.paths.secretsDir, `${name}-${s}`)))])
            this.provisionSecret(path);
        await this.publishCompose({ name, definition: d });
        await this.docker.stop(name); // Explicit action announces restart; no invented drain guarantee.
        await this.apply(plan);
        // Applied is recorded once stop and the egress seal both succeeded and before start: the container that starts is exactly this setup.
        await this.pool.query(`UPDATE agent_door_connections SET applied_revision=revision,applied_connection=jsonb_build_object('kind',kind,'principal',principal,'revision',revision,'owner_email',owner_email,'org',org,'mailbox',mailbox) WHERE agent=$1 AND incarnation=$2::uuid AND principal IS NOT NULL`,[name,row.ownership_token]);
        await this.pool.query('UPDATE agent_resources SET applied_definition=$2::jsonb,pending=false,pending_reason=NULL,updated_at=now() WHERE name=$1', [name, JSON.stringify(d)]);
        // A held native runtime remains fully staged and ready for the explicit provision/activate/reconcile flow.
        const result = await this.startWithCurrentAuthority(name, a.address);
        // Busy: the new definition stays applied and waiting; the next Apply starts it. Nothing is rolled back.
        if (result.reason === NATIVE_KEY_STORE_BUSY)
            await this.pool.query('UPDATE agent_resources SET pending=true,pending_reason=$2,updated_at=now() WHERE name=$1', [name, NATIVE_KEY_STORE_BUSY]);
        await this.recordSuccessfulDefinitionStart(name, definitionFiles, result);
        return result;
    }
    /** No provisioning, provider access, claim application or definition writes. Uses the
     * existing compose, seals and private health route for one already-owned ready runtime. */
    async credentialPreflight(names: string[]): Promise<void> {
        await this.plan();
        this.verifySecrets(this.paths.secretsDir);
        for (const name of names) {
            if (this.nativeGuarded) {
                const native = await this.currentNative(name, NATIVE_DECISION_WAIT_MS);
                if (native.state !== 'active') throw new KeeperRefusedError(keyStoreBusy(native) ? NATIVE_KEY_STORE_BUSY_CREDENTIAL : NATIVE_HELD);
            }
            const row = await this.storage.row(name);
            if (!runtimeControlled(row) || row.state !== 'ready' || row.pending || !row.applied_definition)
                throw new KeeperRefusedError('Ready applied runtime required');
            this.refuseUnknownGrants(name, row.applied_definition);
            const a = await this.connections(this.container(row, row.applied_definition, null, await this.notionGranted()), false);
            verifyBindingSources(a.bindings);
            for (const path of [...(a.runtime.gatewayKeyFile ? [a.runtime.gatewayKeyFile] : []), a.runtime.passwordFile, a.runtime.workflowPasswordFile, join(this.paths.secretsDir, `${name}-runtime-control`),
                ...Object.values(a.bindings?.secrets ?? {}), ...personalReadSecretFiles(a),
                ...a.doors.filter(d => d.enabled).flatMap(d => Object.values(DOOR_FILES[d.kind as keyof typeof DOOR_FILES] ?? {}).map(s => join(this.paths.secretsDir, `${name}-${s}`)))]) {
                const st = lstatSync(path);
                if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || !st.size) throw new KeeperRefusedError('Existing runtime secrets unavailable');
            }
        }
    }
    async reconcileCredential(name: string, revision: string | null): Promise<void> {
        if (this.nativeGuarded) {
            const native = await this.currentNative(name, NATIVE_DECISION_WAIT_MS);
            if (native.state !== 'active') throw new KeeperRefusedError(keyStoreBusy(native) ? NATIVE_KEY_STORE_BUSY_CREDENTIAL : NATIVE_HELD);
        }
        const record = await this.credentialState?.();
        const grantOp = !!record?.activationIntent?.grantChange;
        // A grant change keeps the active key and moves only who is bound; the per-agent revision is
        // decided by container() from the effective grants the activation journaled.
        if (!record?.activationIntent || (grantOp ? record.effectiveGrants === undefined : record.effectiveRevision !== revision))
            throw new KeeperRefusedError('Credential activation intent required');
        const row = await this.storage.row(name);
        if (!runtimeControlled(row) || row.state !== 'ready' || row.pending || !row.applied_definition)
            throw new KeeperRefusedError('Ready applied runtime required');
        const plan = await this.plan();
        const definitionFiles = await this.definitionFiles(name);
        if (revision || grantOp && record.activeRevision) this.provisionSecret(join(this.paths.secretsDir, 'notion-token'));
        await this.publishCompose();
        await this.docker.stop(name);
        await this.apply(plan);
        const result = await this.startWithCurrentAuthority(name, String(row.address).split('/')[0], true);
        await this.recordSuccessfulDefinitionStart(name, definitionFiles, result);
    }
    async stop(name: string) {
        const row = await this.storage.row(name);
        if (!runtimeControlled(row) || !['ready', 'retired'].includes(row.state))
            throw new KeeperRefusedError('Only ready or interrupted retired resources can retire');
        // Persist intent before stopping. Until seal succeeds this remains a ready, sealed
        // source in other agents' renders. Only retrying retirement may complete this intent.
        await this.pool.query('UPDATE agent_resources SET pending=true,pending_reason=$2,updated_at=now() WHERE name=$1', [name, RETIREMENT_PENDING]);
        await this.docker.stop(name);
        await this.seal(undefined, name);
        await this.pool.query("UPDATE agent_resources SET state='retired',updated_at=now() WHERE name=$1", [name]);
        // Keep pending through the definition archive step; stop alone is not full retirement.
        // Retain the service in compose for explicit later removal; no unrelated service reconcile.
    }
    async retired(name: string) {
        await this.pool.query("UPDATE agent_resources SET pending=false,pending_reason=NULL,updated_at=now() WHERE name=$1 AND state='retired' AND pending_reason=$2", [name, RETIREMENT_PENDING]);
    }
    async prepareDelete(name: string, actor = 'keeper') {
        const plan = await this.storage.prepareDelete(name); // Prove ownership BEFORE removing container or touching files.
        await verifyCurrentStateSchema(this.pool);
        return { delete: async () => { await this.docker.remove(name); await this.removeGatewayKey(name); await plan.delete(); await deleteAgentCurrentState(this.pool,name,actor); await this.publishCompose(undefined, name); } };
    }
    async prepareSecretChange(name: string) {
        const row = await this.storage.row(name);
        if (!runtimeControlled(row) || row.state!=='ready')
            throw new KeeperRefusedError('Ready runtime control required for door setup');
        refusePendingRetirement(row);
    }
    async secretChanged(name: string) {
        await this.prepareSecretChange(name);
        await this.pool.query("UPDATE agent_resources SET pending=true,pending_reason='Apply connection changes (restarts agent)',updated_at=now() WHERE name=$1", [name]);
    }
    async deleted(name: string) { await this.pool.query("DELETE FROM agent_resources WHERE name=$1 AND state='deleting'", [name]); }
    async status(name: string) {
        const row = await this.storage.row(name);
        if (!row) return { pending: true, reason: 'Ownership migration required' };
        // A pending agent reports its own reason: the native hold is only a consequence of the pending state.
        if (!row.pending && this.nativeGuarded) {
            const native = await this.currentNative(name, NATIVE_STATUS_WAIT_MS);
            // Busy: show the last known state (display only), never "activation required" for a store that was busy.
            if (native.state !== 'active' && (!keyStoreBusy(native) || this.lastNativeOutcome.get(name) === 'held'))
                return { pending: false, reason: NATIVE_HELD };
        }
        return { pending: row.pending, reason: row.pending_reason };
    }
    /** Whether a running agent still runs an older image than this keeper renders for its role, as
     * after an update. 'pending' is an agent with changes waiting: moving it would apply them too.
     * Never throws because of Docker: anything it cannot tell is 'unknown'. */
    async imageState(name: string): Promise<'current' | 'older' | 'stopped' | 'pending' | 'unknown'> {
        const row = await this.storage.row(name).catch(() => undefined);
        if (!row || !runtimeControlled(row) || row.state !== 'ready' || !row.applied_definition || !this.docker.inspect) return 'unknown';
        if (row.pending) return 'pending';
        const wanted = this.config.imageByRole[row.applied_definition.role as keyof LifecycleConfig['imageByRole']];
        if (!wanted) return 'unknown';
        try {
            const found = await this.docker.inspect(name);
            if (!found.running) return 'stopped';
            return found.image === wanted ? 'current' : 'older';
        }
        catch (error) {
            return error instanceof NoOwnedContainerError ? 'stopped' : 'unknown';
        }
    }
    /** status plus what the container is doing now. Never throws because of Docker: unknown is null. */
    async liveStatus(name: string) {
        const base = await this.status(name);
        const row = await this.storage.row(name);
        let running: boolean | null = null, healthy: boolean | null = null;
        if (row && this.docker.inspect) {
            try {
                running = (await this.docker.inspect(name)).running;
                if (running && this.docker.healthy) healthy = await this.docker.healthy(String(row.address).split('/')[0]!);
            }
            catch (error) {
                // Only an absent container means stopped; a Docker failure or an ambiguous inventory is unknown.
                healthy = null;
                if (running === null && error instanceof NoOwnedContainerError) running = false;
            }
        }
        return { ...base, running, healthy };
    }
}
