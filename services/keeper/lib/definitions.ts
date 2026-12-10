import { randomUUID, randomBytes } from 'node:crypto';
import { lstatSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, openSync, writeFileSync, closeSync, fsyncSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { definitionSchema, outsideToolSchema, OUTSIDE_TOOL_NAME_RE, parseDefinition, hashOf, loadDefinition, readDefinitionFiles, doorsOf, type AgentDefinition } from '@lares/agent-kit/definition';
import { outsideSecretName, OUTSIDE_CAPABILITY, PENDING_OUTSIDE_TOOL } from '@lares/agent-kit/outside-tools';
import { toolPinHash, type ListedTool } from '@lares/agent-kit/outside-pins';
import { currentSession } from '@lares/agent-kit/member-store';
import { PgGrantStore, type GrantDatabase } from '@lares/agent-kit/grant-store';
import { validateDefinition, doorSecretName, type ToolSources } from '@lares/agent-kit/definition-validate';
import { rememberValid } from '@lares/agent-kit/definition-cache';
import { KeeperFailedError, KeeperRefusedError, registerAction, type ActionContext } from './actions.js';
import { DOOR_FILES } from './compose-agents.js';
import { renameCrmInDefinition } from './crm-rename.js';
import { NOTION_SYNC_NAME } from './sync-service.js';
import { appliedDefinitionGeneration, clearUnknownApplyBaseline, forgetDefinitionGeneration, hasFirstActivation, hasUnknownApplyBaseline, markFirstActivation, markUnknownApplyBaseline, preserveDefinitionGeneration, publishDefinition, plainDirectory, preservedDefinitionGeneration, restoreDefinitionGeneration, syncDefinitionDirectory } from './definition-files.js';
import type { Backup } from './git-backup.js';
import { totalmem } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { ceilingFor, HEADROOM_BYTES, STACK_ESTIMATE_BYTES, PER_AGENT_ESTIMATE_BYTES, AGENT_LIMIT_MAX } from './ceiling.js';
import { normaliseNotionId, readSetting, writeSetting } from './settings.js';
import { CONSOLE_ENVIRONMENT, CONSOLE_ENVIRONMENT_BY_KEY } from './agent-environment.js';
import { withDefinitionNamespace } from './definition-namespace.js';
import { NATIVE_KEY_STORE_BUSY } from './lifecycle.js';
import { isRetiredRole } from './runtime-bindings.js';
import { ProviderKeyFiles } from './provider-keys.js';
import { registerOutsideRoomActions } from './outside-rooms.js';
const NAME_RE = /^[a-z][a-z0-9-]{1,30}$/;
const ROLES = ['chief-of-staff', 'creative'] as const;
export type DefinitionRole = typeof ROLES[number];
export interface DefinitionCompose {
    stop(name: string): Promise<void>;
    retired?(name:string):Promise<void>;
    prepare?(name:string, definition:AgentDefinition, create:boolean):Promise<void>;
    saved?(name:string, definition:AgentDefinition, options?:{neverStop?:boolean}):Promise<{pending:boolean;reason:string|null}>;
    reconcile?(name:string, definition:AgentDefinition):Promise<unknown>;
    status?(name:string):Promise<unknown>;
    /** status plus the live container state; used where the console shows one agent. */
    liveStatus?(name:string):Promise<unknown>;
    /** Whether a running agent runs an older image than the one rendered for its role now. */
    imageState?(name:string):Promise<'current'|'older'|'stopped'|'pending'|'unknown'>;
    prepareSecretChange?(name:string):Promise<void>;
    secretChanged?(name:string):Promise<void>;
    deleted?(name:string):Promise<void>;
    /** Names below secretsDir that this lifecycle created and may remove with the agent. */
    ownedSecrets?(name:string):string[];
    /** Restarts one agent so an installation-wide setting reaches it (see settings.notion_meetings_set). */
    applyInstallationSettings?(name: string, opts?: { logsSaved?: boolean }): Promise<'restarted' | 'waiting' | 'stopped'>;
    /** What the installation file alone gives this agent for the Notion meetings source. */
    meetingsSourceFallback?(name: string): string | undefined;
    /** What the installation file alone gives this agent for one console-settable environment key. */
    environmentFallback?(name: string, key: string, role?: string): string | undefined;
    /** What every agent gets for that key when nothing sets it (for the console address: the install domain). */
    environmentDefault?(key: string): string | undefined;
    /** The lifecycle owns provisioning, compose generation and start. Absent = refuse create BEFORE writes. */
    create?(name: string, definition: AgentDefinition): Promise<unknown>;
}
export interface DefinitionStorage {
    /** Must prove ownership of ALL resources before returning. Shared stores must refuse unless
     * every owned row can be identified. Never drop shared owner/workflow schemas. Returned delete
     * must be idempotent, as a crash can leave an audit pending after partial resource deletion. */
    prepareDelete(name: string, actor: string): Promise<{
        delete(): Promise<void>;
    }>;
}
export interface DefinitionOptions {
    namespaceGuard?(): Promise<void>;
    /** Called after the meetings source changes: the Notion sync's configuration (and so its accepted preview) depends on it. */
    syncChanged?(actor: string): Promise<void>;
    pool: Pool;
    /**
     * Which connections of an agent already hold a credential in custody. Answered by the custody store over its own
     * database role: the application role is not allowed to read custody tables. Absent when custody is off.
     */
    outsideCustodyHeld?(resourceId: string): Promise<readonly string[]>;
    agentsDir: string;
    retiredDir: string;
    secretsDir: string;
    /** Where an agent's own model-provider key file lives; deleting the agent removes it. Defaults to the keeper-owned directory. */
    providerKeys?: ProviderKeyFiles;
    /** Switches off an agent's spending keys (ledger, key store, gateway) when it is deleted. Absent: the installation has no spending keys. */
    spendingKeys?: { retire(name: string, incarnation: string): Promise<{ revoked: number; gateway: { status: 'complete' | 'pending' | 'blocked'; remaining: number | null } }> };
    ceiling(): Promise<number>;
    /** The installation's designated owner: the only member who may widen an agent's outside access. Absent: nobody may. */
    designatedOwnerId?: string;
    /** The installation administrator's identity (the only non-host caller who may change the limit). */
    administrator?: string;
    /** Total server memory in bytes; defaults to os.totalmem(). 0 or less means unknown. */
    memory?(): number;
    /** Persists the new limit; defaults to the audited agents.ceiling setting. */
    setCeiling?(value: number, actor: string): Promise<void>;
    compose: DefinitionCompose;
    storage?: DefinitionStorage;
    backup: Backup;
    roleInfo(role: DefinitionRole): {
        roleMd: string;
        deployedTools: string[];
        toolSources?: ToolSources;
    };
}
function refused(message: string): never { throw new KeeperRefusedError(message); }
function migrateTrackRoutingDefinition(raw: unknown): unknown {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    const definition = raw as Record<string, unknown>;
    const schedules = definition.schedules && typeof definition.schedules === 'object' && !Array.isArray(definition.schedules)
        ? { ...(definition.schedules as Record<string, unknown>) } : undefined;
    const delivery = definition.delivery && typeof definition.delivery === 'object' && !Array.isArray(definition.delivery)
        ? { ...(definition.delivery as Record<string, unknown>) } : undefined;
    let changed = false;
    for (const [mapName, entries] of [['schedules', schedules], ['delivery', delivery]] as const) {
        if (!entries || !Object.hasOwn(entries, 'crm-routing')) continue;
        if (Object.hasOwn(entries, 'track-routing') && !isDeepStrictEqual(entries['crm-routing'], entries['track-routing']))
            refused(`both ${mapName}.crm-routing and ${mapName}.track-routing are set differently; reconcile them before saving`);
        if (!Object.hasOwn(entries, 'track-routing')) entries['track-routing'] = entries['crm-routing'];
        delete entries['crm-routing'];
        changed = true;
    }
    if (!changed) return raw;
    return { ...definition, ...(schedules ? { schedules } : {}), ...(delivery ? { delivery } : {}) };
}
function nameOf(name: string): string { if (!NAME_RE.test(name))
    refused('name must be a lowercase slug of 2–31 characters'); return name; }
function hasPath(path: string): boolean { try {
    lstatSync(path);
    return true;
}
catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT')
        return false;
    throw e;
} }
export function registerDefinitionActions(o: DefinitionOptions): { renameCrmNames(log?: (line: string) => void): Promise<{ rewritten: string[]; left: string[] }> } {
    const connection = new AsyncLocalStorage<PoolClient>();
    const db = () => connection.getStore() ?? o.pool;
    const nameInput = z.strictObject({ name: z.string() });
    const writeInput = z.strictObject({ name: z.string(), definition: z.unknown(), duties: z.string(), voice: z.string() });
    registerOutsideRoomActions({ pool: o.pool, designatedOwnerId: o.designatedOwnerId });
    const outsideConnectionsReadInput = z.strictObject({ sessionToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/), name: z.string() });
    const outsideConnectionsWriteInput = outsideConnectionsReadInput.extend({
        expectedDefinitionHash: z.string().regex(/^[a-f0-9]{64}$/), expectedAccessRevision: z.number().int().positive(),
        connections: z.array(outsideToolSchema),
        // Names of connections whose credential this same Connect action is about to stage in custody.
        stagingCredentialFor: z.array(z.string().regex(OUTSIDE_TOOL_NAME_RE)).max(50).optional(),
        // A tool that changes something, on an agent whose outside grant is read-only, is left out of THIS save (everything else that is
        // valid is saved) and reported back as a conflict, instead of refusing the whole save. Off by default: the validator stays strict.
        resolveReadOnlyConflicts: z.boolean().optional(),
        // The owner's explicit answer to such a conflict: raise this agent's outside grant from read-only to write-with-confirm (every
        // change still asks first). Only reachable through this action, which already requires current edit access to the agent.
        widenOutsideGrant: z.boolean().optional(),
        // The levels the owner confirmed on the connect screen, saved in THIS action together with the access, so a confirmed lookup is a lookup before
        // the read-only check runs. `shown` is the description the owner was looking at: the level binds to it, and is refused if the keeper has already
        // stored a different one. Owner only, audited; the connect screen is the only caller.
        levels: z.array(z.strictObject({ connection: z.string().regex(OUTSIDE_TOOL_NAME_RE), tool: z.string().min(1).max(200),
            level: z.enum(['public-lookup', 'private-lookup', 'changes-something']),
            shown: z.strictObject({ name: z.string().min(1).max(200), description: z.string().optional(), inputSchema: z.unknown().optional(),
                readOnly: z.boolean().optional(), openWorld: z.boolean().optional() }) })).max(200).optional(),
    });
    const outsideConnectionsApplyInput = outsideConnectionsReadInput.extend({
        expectedDefinitionHash: z.string().regex(/^[a-f0-9]{64}$/), expectedAccessRevision: z.number().int().positive(),
        stagingCredentialFor: z.array(z.string().regex(OUTSIDE_TOOL_NAME_RE)).max(50).optional(),
    });
    const active = (name: string) => join(o.agentsDir, nameOf(name));
    const roots = () => { for (const d of [o.agentsDir, o.retiredDir, o.secretsDir])
        plainDirectory(d); };
    // Cross-process lock, released by PostgreSQL on process death. Fixed installation-wide key
    // makes the capacity check and every namespace change one serialized operation.
    async function locked<T>(fn: () => Promise<T>): Promise<T> {
        return withDefinitionNamespace(o.pool, async client => {
            roots();
            await o.namespaceGuard?.();
            return connection.run(client, fn);
        });
    }
    async function registry(name: string) { return (await db().query('SELECT status,retired_folder FROM agent_definitions WHERE name=$1', [name])).rows[0]; }
    async function folder(name: string): Promise<string> {
        const path = active(name);
        if (hasPath(path)) {
            plainDirectory(path);
            return path;
        }
        const row = await registry(name);
        if (row?.status !== 'retired' || typeof row.retired_folder !== 'string' || !new RegExp(`^${name}-[0-9T-]+-[0-9a-f-]{36}$`).test(row.retired_folder))
            refused('definition folder is missing or its archive cannot be safely identified');
        const pathRetired = join(o.retiredDir, row.retired_folder);
        plainDirectory(pathRetired);
        return pathRetired;
    }
    async function backup(name: string, ctx: ActionContext, message: string) {
        try {
            const outcome = await o.backup.commit(name, ctx.actor, message);
            if (outcome === 'disabled')
                return { ok: false, status: 'disabled' as const, message: 'Git backup is not enabled.' };
            return { ok: true, status: 'saved' as const };
        }
        catch {
            return { ok: false, status: 'failed' as const, message: 'Definition retained on disk; git backup failed. Check backup configuration and retry backup.' };
        }
    }
    // Connections of this agent whose credential is already in Keeper custody (active or staged). Custody,
    // not a token file, is how a credential is held now, so this is what makes a `token: true` declaration valid.
    async function heldOutsideCredentials(name: string, definition: unknown, staging: readonly string[] = []): Promise<ReadonlySet<string>> {
        const held = new Set(staging);
        const parsed = definitionSchema.safeParse(definition);
        // Only a declaration that asks for a token has anything to look up.
        if (!parsed.success || !(parsed.data.outsideTools ?? []).some(t => t.token)) return held;
        // Custody off: nothing can be held, so a token declaration is refused exactly as before.
        if (!o.outsideCustodyHeld) return held;
        for (const connection of await o.outsideCustodyHeld(name)) held.add(connection);
        return held;
    }
    // Never expose filesystem exceptions as trusted validation messages.
    function secretExists(name: string): boolean {
        try {
            const s = lstatSync(join(o.secretsDir, name));
            return s.isFile() && !s.isSymbolicLink() && s.size > 0;
        }
        catch {
            return false;
        }
    }
    // Entries that ask for a key which is held nowhere yet: a connection part-way through being set up.
    async function waitingForKey(name: string, connections: AgentDefinition['outsideTools']): Promise<string[]> {
        const asking = (connections ?? []).filter(t => t.token);
        if (!asking.length) return [];
        const held = new Set(o.outsideCustodyHeld ? await o.outsideCustodyHeld(name) : []);
        return asking.filter(t => !held.has(t.name) && !secretExists(outsideSecretName(name, t.name))).map(t => t.name);
    }
    // What a refresh or an update applies: the definition without any entry still waiting for its key, so a
    // half-set-up connection never blocks it. The saved definition is untouched, and saving stays strict.
    async function withoutWaiting(name: string, definition: AgentDefinition): Promise<{ definition: AgentDefinition; leftOut: Array<{ connection: string; reason: string }> }> {
        const waiting = new Set(await waitingForKey(name, definition.outsideTools));
        if (!waiting.size) return { definition, leftOut: [] };
        const rest = (definition.outsideTools ?? []).filter(t => !waiting.has(t.name));
        const trimmed = { ...definition } as AgentDefinition & { outsideTools?: AgentDefinition['outsideTools'] };
        if (rest.length) trimmed.outsideTools = rest; else delete trimmed.outsideTools;
        return { definition: trimmed, leftOut: [...waiting].map(connection => ({ connection, reason: 'waiting for its key' })) };
    }
    function validate(input: z.infer<typeof writeInput>, held: ReadonlySet<string> = new Set()): AgentDefinition {
        nameOf(input.name);
        const parsed = definitionSchema.safeParse(input.definition);
        if (!parsed.success) {
            const findings = parsed.error.issues.map(i => ({ check: 'schema', message: `invalid field ${i.path.filter(p => typeof p === 'string' && /^[a-zA-Z_]+$/.test(p)).join('.') || 'definition'}` }));
            throw new KeeperRefusedError(findings.map(f => f.message).join('; '), findings);
        }
        const d = parseDefinition(parsed.data);
        if (d.name !== input.name)
            refused('action name and definition name must match');
        if (d.duties !== 'duties.md')
            refused('duties must be duties.md inside the definition folder');
        if (!ROLES.includes(d.role as DefinitionRole))
            refused('role must be chief-of-staff or creative');
        const info = o.roleInfo(d.role as DefinitionRole);
        if (!d.doors && d.channels.some(kind => !["slack", "telegram"].includes(kind))) refused("unsupported legacy door kind; the email door was removed");
        const findings = validateDefinition({ outsideCredentialHeld: held, definition: { ...d, doors: d.doors ?? d.channels.map(kind => ({ kind: kind as "slack" | "telegram", enabled: true, settings: {} })) }, ...info, secretExists });
        if (findings.length)
            throw new KeeperRefusedError(findings.map(f => `[${f.check}] ${f.message}`).join('\n'), findings);
        return d;
    }
    async function prepareSave(input: z.infer<typeof writeInput>, create: boolean, staging: readonly string[] = []) {
        const submitted = create ? input : { ...input, definition: migrateTrackRoutingDefinition(input.definition) };
        const d = validate(submitted, create ? new Set() : await heldOutsideCredentials(input.name, submitted.definition, staging)), path = active(input.name), previous = await registry(input.name);
        if (create) {
            if (!o.compose.create)
                refused('agent creation is unavailable until lifecycle provisioning is configured');
            if (input.name === NOTION_SYNC_NAME)
                refused(`${NOTION_SYNC_NAME} is the name of the Notion sync service; choose another name for the agent`);
            if (hasPath(path) || previous)
                refused('name already exists; delete its retired definition before reusing it');
            const ceiling = await o.ceiling();
            if (!Number.isInteger(ceiling) || ceiling < 0)
                refused('agent capacity has not been measured and configured');
            const count = readdirSync(o.agentsDir, { withFileTypes: true }).filter(entry => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink())).length;
            if (count >= ceiling)
                refused(`this box's agent limit is ${ceiling}; the installation owner can raise it in Settings → Advanced → Models and keys after reviewing the RAM estimate, or retire an agent`);
        }
        else {
            if (!hasPath(path) || previous?.status === 'retired')
                refused('definition.save edits an active agent; use definition.create for a new agent');
            plainDirectory(path);
        }
        await o.compose.prepare?.(input.name,d,create);
        let rollbackTarget: string | null = null;
        if (!create) {
            const applied = appliedDefinitionGeneration(path);
            rollbackTarget = preservedDefinitionGeneration(path);
            if (rollbackTarget && applied && rollbackTarget !== applied) {
                forgetDefinitionGeneration(path, rollbackTarget);
                rollbackTarget = null;
            }
            if (!rollbackTarget) {
                if (applied) {
                    preserveDefinitionGeneration(path, applied);
                    rollbackTarget = applied;
                }
            }
            if (hasUnknownApplyBaseline(path) && applied && isDeepStrictEqual(await readDefinitionFiles(path), await readDefinitionFiles(join(path, applied))))
                clearUnknownApplyBaseline(path);
        }
        const files = { 'agent.json': JSON.stringify(d, null, 2) + '\n', 'duties.md': input.duties, 'voice.md': input.voice };
        return { d, path, files, rollbackTarget };
    }
    async function publishSave(input: z.infer<typeof writeInput>, create: boolean,
        prepared: Awaited<ReturnType<typeof prepareSave>>) {
        const { d, path, files } = prepared;
        if (!create && !prepared.rollbackTarget && !appliedDefinitionGeneration(path) && !hasFirstActivation(path)) markUnknownApplyBaseline(path);
        if (create) {
            // Stage creation outside the counted namespace and publish a complete root in one rename.
            // Interrupted stages are inert; a subsequent create may use the unoccupied name.
            const stage = join(o.agentsDir, `.create-${randomUUID()}`);
            mkdirSync(stage, { mode: 0o755 });
            await publishDefinition(stage, files);
            renameSync(stage, path);
            syncDefinitionDirectory(o.agentsDir);
            markFirstActivation(path);
        }
        else
            await publishDefinition(path, files);
        const loaded = { definition: d, dutiesMd: input.duties, voiceMd: input.voice, source: 'definition' as const, dir: path, hash: hashOf({ definition: d, dutiesMd: input.duties, voiceMd: input.voice }) };
        await rememberValid(db() as Pool, loaded);
        await db().query('UPDATE agent_definitions SET retired_folder=NULL WHERE name=$1', [input.name]);
        for (const door of doorsOf(d))
            await db().query(`INSERT INTO agent_doors(agent,kind,enabled,settings) VALUES($1,$2,$3,$4::jsonb)
      ON CONFLICT(agent,kind) DO UPDATE SET enabled=EXCLUDED.enabled,settings=EXCLUDED.settings,updated_at=now()`, [input.name, door.kind, door.enabled, JSON.stringify(d.doors?.find(x => x.kind === door.kind)?.settings ?? {})]);
        await db().query('UPDATE agent_doors SET enabled=false,updated_at=now() WHERE agent=$1 AND NOT(kind=ANY($2::text[]))', [input.name, doorsOf(d).map(x => x.kind)]);
        return loaded;
    }
    async function finishSave(input: z.infer<typeof writeInput>, ctx: ActionContext, create: boolean, d: AgentDefinition,
        loaded: Awaited<ReturnType<typeof publishSave>>) {
        const backedUp = await backup(input.name, ctx, 'Saved definition');
        let runtime:unknown;
        try {
            if (create) await o.compose.create!(input.name, d);
            runtime = create ? await o.compose.status?.(input.name) : await o.compose.saved?.(input.name,d);
        } catch (error) {
            // Disk/cache/backup publication already happened. Never describe a lifecycle precondition
            // discovered here as an effect-free refusal or silently replay the operation.
            // The cause is for the keeper's own log: runAction never audits or transports it.
            throw new Error('Definition published; runtime reconciliation failed. Inspect pending resources.', { cause: error });
        }
        return { name: input.name, hash: loaded.hash, backup: backedUp, runtime };
    }
    /** The description stored for one tool (what the agent last read and the owner has not yet been asked to review), or undefined. */
    async function storedTool(name: string, connection: string, tool: string): Promise<ListedTool | undefined> {
        const stored = await o.pool.query<{ pin_tools: unknown }>('SELECT pin_tools FROM outside_tool_pins WHERE agent=$1 AND tool=$2 AND seen_hash IS NULL', [name, connection]);
        const tools = stored.rows[0]?.pin_tools;
        const found = Array.isArray(tools) ? (tools as Array<{ name?: unknown; description?: unknown; inputSchema?: unknown; readOnly?: unknown; openWorld?: unknown }>).find(t => t.name === tool) : undefined;
        return found && typeof found.name === 'string'
            ? { name: found.name, ...(typeof found.description === 'string' ? { description: found.description } : {}), inputSchema: found.inputSchema,
                ...(found.readOnly === true ? { readOnly: true } : {}), ...(typeof found.openWorld === 'boolean' ? { openWorld: found.openWorld } : {}) } : undefined;
    }
    /** The tool levels. NOTHING a caller sends for them is believed: a saved, imported or agent-authored definition, a card answer and
     *  the console's ordinary connection saves all arrive with whatever list they like and it is thrown away here. What stays is each
     *  entry of the SAVED list that still points at an allowed tool and still matches the description stored for it. Only
     *  `outside.level.set` passes a `change`, and it has already checked that the designated owner's signed-in console session is asking. */
    type LevelGrants = NonNullable<NonNullable<AgentDefinition['outsideTools']>[number]['tools']['levels']>;
    type LevelChange = { connection: string; tool: string; level: 'public-lookup' | 'private-lookup' | 'changes-something'; shown?: ListedTool };
    async function levelsAfter(name: string, entry: NonNullable<AgentDefinition['outsideTools']>[number], applied: LevelGrants,
        changes: ReadonlyArray<LevelChange & { by: string; now: string }>): Promise<LevelGrants> {
        const kept: LevelGrants = [];
        for (const grant of applied) {
            if (!entry.tools.allow.includes(grant.tool)) continue;
            if (changes.some(c => c.connection === entry.name && c.tool === grant.tool)) continue;
            const tool = await storedTool(name, entry.name, grant.tool);
            if (tool && toolPinHash(tool) === grant.pin) kept.push(grant);
        }
        for (const change of changes) {
            if (change.level === 'changes-something' || change.connection !== entry.name) continue;
            if (!entry.tools.allow.includes(change.tool)) refused('A lookup must be a tool the agent may use.');
            const stored = await storedTool(name, entry.name, change.tool);
            // The level the owner confirmed on the connect screen binds to the description they were shown. If the keeper has already stored a
            // description for the tool, it must be that one.
            if (stored && change.shown && toolPinHash(stored) !== toolPinHash(change.shown)) refused('The server describes this tool differently from what you were shown. Nothing was saved. Start again to read the new description.');
            const found = stored ?? change.shown;
            if (!found) refused('This tool cannot be set yet: the agent has not read its description from the server. Start a conversation with the agent first.');
            kept.push({ tool: change.tool, level: change.level, by: change.by, at: change.now, pin: toolPinHash(found!) });
        }
        return kept;
    }
    /** The danger zone. NOTHING a caller sends for it is believed: a saved, imported or agent-authored definition, and the
     *  console's ordinary connection saves, all arrive with whatever list they like and it is thrown away here. What stays is
     *  each applied entry that still points at an allowed tool that changes something and still matches the description stored
     *  for it. Only `outside.danger.set` passes a `change`, and it has already checked who is asking. */
    type DangerGrants = NonNullable<NonNullable<AgentDefinition['outsideTools']>[number]['tools']['danger']>;
    async function dangerAfter(name: string, entry: NonNullable<AgentDefinition['outsideTools']>[number], applied: DangerGrants,
        change: { connection: string; tool: string; on: boolean; by: string; now: string } | undefined, levels: LevelGrants): Promise<DangerGrants> {
        const kept: DangerGrants = [];
        const lookups = new Set(levels.map(g => g.tool));
        for (const grant of applied) {
            if (!entry.tools.allow.includes(grant.tool) || lookups.has(grant.tool)) continue;
            if (change && change.connection === entry.name && change.tool === grant.tool) continue;
            const tool = await storedTool(name, entry.name, grant.tool);
            if (tool && toolPinHash(tool) === grant.pin) kept.push(grant);
        }
        if (change && change.on && change.connection === entry.name) {
            if (!entry.tools.allow.includes(change.tool) || lookups.has(change.tool))
                refused('The danger zone is only for a tool the agent may use that changes something.');
            const found = await storedTool(name, entry.name, change.tool);
            if (!found) refused('This tool cannot be switched on yet: the agent has not read its description from the server. Start a conversation with the agent first.');
            kept.push({ tool: change.tool, by: change.by, at: change.now, pin: toolPinHash(found!) });
        }
        return kept;
    }
    /** The retired `trusted` list, carried over (ADR-0037). Read from the SAVED definition only, never from what a caller sends. An entry becomes a
     *  Private lookup, with its original `by` and `at`, when its tool is still allowed and read-only, is not already a lookup or in the danger
     *  zone, and its pin still matches the description stored for it. Never a Public lookup. Anything else is not carried over and asks again. */
    async function carriedLevels(name: string, entry: NonNullable<AgentDefinition['outsideTools']>[number], before: NonNullable<AgentDefinition['outsideTools']>[number]['tools'] | undefined): Promise<LevelGrants> {
        const carried: LevelGrants = [];
        for (const old of before?.trusted ?? []) {
            if (!entry.tools.allow.includes(old.tool) || !(before?.read ?? []).includes(old.tool)) continue;
            if ((before?.levels ?? []).some(g => g.tool === old.tool) || (before?.danger ?? []).some(g => g.tool === old.tool) || carried.some(g => g.tool === old.tool)) continue;
            const tool = await storedTool(name, entry.name, old.tool);
            if (tool && toolPinHash(tool) === old.pin) carried.push({ tool: old.tool, level: 'private-lookup', by: old.by, at: old.at, pin: old.pin });
        }
        return carried;
    }
    async function restampTrust(name: string, declared: AgentDefinition['outsideTools'], actor: string,
        danger?: { connection: string; tool: string; on: boolean }, levelSet?: readonly LevelChange[],
        onCarried?: (connection: string, tool: string) => void): Promise<NonNullable<AgentDefinition['outsideTools']>> {
        const entries = declared ?? [];
        // Both lists are edited against what is SAVED now, not against what is applied. The edits do not change the definition's identity
        // hash, so nothing else would notice that a switch-off is saved but not yet applied; building from the applied list would bring it back.
        // Every caller is inside the namespace lock, so two edits can never read the same saved list.
        const saved = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: active(name) } }).then(l => l.definition.outsideTools ?? [], () => []);
        const now = new Date().toISOString();
        const change = danger ? { ...danger, by: actor, now } : undefined;
        const levelChange = (levelSet ?? []).map(l => ({ ...l, by: actor, now }));
        const out: NonNullable<AgentDefinition['outsideTools']> = [];
        for (const entry of entries) {
            // `trusted` is retired: it is dropped here, on every save, and only after the saved list has been carried over into `levels`.
            // `levels` and `danger` are rebuilt from the saved lists.
            const { danger: _danger, trusted: _trusted, levels: _levels, ...tools } = entry.tools;
            const before = saved.find(p => p.name === entry.name)?.tools;
            const carried = await carriedLevels(name, entry, before);
            const levelList = await levelsAfter(name, entry, [...(before?.levels ?? []), ...carried], levelChange);
            for (const g of carried) if (levelList.some(k => k.tool === g.tool && k.pin === g.pin)) onCarried?.(entry.name, g.tool);
            const dangerList = await dangerAfter(name, entry, before?.danger ?? [], change, levelList);
            // ONE rule for the read list: it is built here, on every save, from the confirmed levels. A tool is in it only if its confirmed level is a
            // lookup. Nothing a caller sends for it is believed (ADR-0037), so the console never has to keep it in step.
            // The placeholder is ours alone: it counts only as the connection's single provisional entry, and only while no server description is
            // stored under that name. A tool a server advertises with that name is never allowed, never read-listed and never a lookup.
            const provisional = entry.tools.allow.length === 1 && entry.tools.allow[0] === PENDING_OUTSIDE_TOOL && !(await storedTool(name, entry.name, PENDING_OUTSIDE_TOOL));
            const allow = provisional ? entry.tools.allow : entry.tools.allow.filter(t => t !== PENDING_OUTSIDE_TOOL);
            const read = allow.filter(t => (provisional && t === PENDING_OUTSIDE_TOOL) || levelList.some(g => g.tool === t));
            out.push({ ...entry, tools: { ...tools, allow, read, ...(levelList.length > 0 ? { levels: levelList } : {}), ...(dangerList.length > 0 ? { danger: dangerList } : {}) } });
        }
        return out;
    }
    async function auditCarried(ctx: ActionContext, name: string, carried: readonly string[]) {
        if (carried.length === 0) return;
        await ctx.audit({ action: 'definition.carry-over-trusted', actor: ctx.actor, input: { name }, outcome: 'ok', detail: JSON.stringify({ carriedOver: carried, level: 'private-lookup' }) });
    }
    async function restampDefinition(name: string, definition: unknown, ctx: ActionContext): Promise<{ definition: unknown; audit: () => Promise<void> }> {
        const raw = definition as { outsideTools?: unknown } | null;
        if (!raw || typeof raw !== 'object' || !Array.isArray(raw.outsideTools)) return { definition, audit: async () => {} };
        const parsed = z.array(outsideToolSchema).safeParse(raw.outsideTools);
        if (!parsed.success) return { definition, audit: async () => {} };
        // No signed-in member is behind these paths, so only the host or the installation administrator may add a switch here.
        const carried: string[] = [];
        const outsideTools = await restampTrust(name, parsed.data, ctx.actor, undefined, undefined, (c, t) => carried.push(`${c}/${t}`));
        return { definition: { ...raw, outsideTools }, audit: () => auditCarried(ctx, name, carried) };
    }
    async function save(rawInput: z.infer<typeof writeInput>, ctx: ActionContext, create: boolean) {
        const stamped = await restampDefinition(rawInput.name, rawInput.definition, ctx);
        const input = { ...rawInput, definition: stamped.definition };
        const prepared = await prepareSave(input, create);
        const loaded = await publishSave(input, create, prepared);
        // The carry-over is recorded only once the definition is published.
        await stamped.audit();
        return finishSave(input, ctx, create, prepared.d, loaded);
    }
    async function connectionSnapshot(client: PoolClient, input: z.infer<typeof outsideConnectionsReadInput> & Partial<z.infer<typeof outsideConnectionsWriteInput>>, write: boolean) {
        const member = await currentSession(client, input.sessionToken, undefined, { lock: 'share' });
        if (!member) refused('Sign in again to manage this agent.');
        const loaded = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: active(input.name) } });
        const row = await client.query<{ hash: string; status: string; revision: string }>(
            `SELECT d.hash,d.status,a.revision FROM agent_definitions d JOIN agent_access a ON a.agent_name=d.name WHERE d.name=$1 FOR SHARE OF d,a`,
            [input.name]);
        const current = row.rows[0];
        if (!current || current.status !== 'valid' || current.hash !== loaded.hash || !/^\d+$/.test(current.revision))
            refused('Definition changed or is not recorded as valid; refresh before editing connections.');
        const revision = Number(current.revision);
        if (!Number.isSafeInteger(revision) || write && (revision !== input.expectedAccessRevision || loaded.hash !== input.expectedDefinitionHash))
            refused('Definition or access changed; refresh before editing connections.');
        if (!await new PgGrantStore().can(member.id, { kind: 'agent', id: input.name }, 'edit', {
            expectedRevision: revision, db: client as GrantDatabase,
        })) refused('Current agent edit access is required to manage connections.');
        return { member, loaded, revision };
    }
    async function admittedConnectionEdit(input: z.infer<typeof outsideConnectionsReadInput> & Partial<z.infer<typeof outsideConnectionsWriteInput>>, ctx: ActionContext, write: boolean,
        danger?: { connection: string; tool: string; on: boolean }, levelSet?: readonly LevelChange[], acceptDescriptions?: { connection: string; expectedHash: string }) {
        nameOf(input.name);
        // The connect screen sends its confirmed levels with the access it saves; every other caller passes its own level change.
        if (!levelSet?.length && input.levels?.length) levelSet = input.levels.map(l => ({ connection: l.connection, tool: l.tool, level: l.level, shown: l.shown as ListedTool }));
        let dangerPriorPin: string | null = null;
        let priorLevel: { level: string; pin: string } | null = null;
        // The accepted description is written ahead of the levels (a level binds to the accepted description), so it is put back if anything after it fails:
        // the review is all or nothing, and a failed level save can never leave a changed tool accepted while a read-only agent's read list admits it.
        const undoAccept: { run?: () => Promise<void> } = {};
        try { return await locked(async () => {
            const client = connection.getStore();
            if (!client) throw new Error('Connection access requires the definition namespace client.');
            if (!write) {
                await client.query('BEGIN');
                try {
                    const snapshot = await connectionSnapshot(client, input, false);
                    const application = await connectionApplication(client, input.name, snapshot.loaded.definition.outsideTools ?? [], true);
                    await client.query('COMMIT');
                    return { name: input.name, definitionHash: snapshot.loaded.hash, accessRevision: snapshot.revision, connections: snapshot.loaded.definition.outsideTools ?? [], ...application };
                } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
            }
            const initial = await connectionSnapshot(client, input, true);
            if (!input.connections && !danger && !levelSet?.length && !acceptDescriptions) refused('Connection changes are required.');
            if (danger) {
                // The danger zone belongs to the installation's designated owner alone, from this signed-in console session. Another owner of the
                // organisation, a member, an editor, a card answer and a definition save or import all stop here or never reach this code.
                const who = o.designatedOwnerId === initial.member.id
                    ? (await client.query<{ status: string; org_role: string }>('SELECT status,org_role FROM users WHERE id=$1', [initial.member.id])).rows[0] : undefined;
                if (!who || who.status !== 'active' || who.org_role !== 'owner') refused("Only the installation's owner can use the danger zone.");
                const entry = (initial.loaded.definition.outsideTools ?? []).find(c => c.name === danger.connection);
                if (!entry || !entry.tools.allow.includes(danger.tool) || (entry.tools.levels ?? []).some(g => g.tool === danger.tool))
                    refused('The danger zone is only for a tool this agent may use that changes something.');
                dangerPriorPin = (entry.tools.danger ?? []).find(g => g.tool === danger.tool)?.pin ?? null;
                if (initial.loaded.definition.grants.find(g => g.capability === OUTSIDE_CAPABILITY)?.scope === 'read')
                    refused("This agent's outside access is read-only, so a tool that changes something cannot run at all. Widen it first.");
            }
            if (levelSet?.length || acceptDescriptions) {
                // A tool's level belongs to the installation's designated owner alone, from this signed-in console session, like the danger zone.
                // A definition save or import, a card answer and the agent's own output never reach this code.
                const who = o.designatedOwnerId === initial.member.id
                    ? (await client.query<{ status: string; org_role: string }>('SELECT status,org_role FROM users WHERE id=$1', [initial.member.id])).rows[0] : undefined;
                if (!who || who.status !== 'active' || who.org_role !== 'owner') refused("Only the installation's owner can set what level a tool has.");
                for (const one of levelSet ?? []) {
                    const entry = (input.connections ?? initial.loaded.definition.outsideTools ?? []).find(c => c.name === one.connection);
                    if (!entry || !entry.tools.allow.includes(one.tool)) refused('A level can only be set on a tool this agent may use.');
                }
                // On a read-only agent, a tool that changes something cannot run at all: choosing Changes something takes the tool off that agent in this
                // same action (see `removed` below).
                const first = levelSet?.[0];
                const before = first ? ((initial.loaded.definition.outsideTools ?? []).find(c => c.name === first.connection)?.tools.levels ?? []).find(g => g.tool === first.tool) : undefined;
                priorLevel = before ? { level: before.level, pin: before.pin } : null;
            }
            if (acceptDescriptions) {
                const pin = await o.pool.query<{ pin_hash: string | null; pin_tools: unknown; seen_hash: string | null; seen_tools: unknown; seen_at: Date | null; pinned_at: Date | null }>(
                    'SELECT pin_hash, pin_tools, seen_hash, seen_tools, seen_at, pinned_at FROM outside_tool_pins WHERE agent = $1 AND tool = $2', [input.name, acceptDescriptions.connection]);
                const row = pin.rows[0];
                if (!row) refused('This outside tool has no recorded descriptions yet');
                if (row!.seen_hash === null) refused('This outside tool is not locked; there is nothing to accept');
                if (row!.seen_hash !== acceptDescriptions.expectedHash) refused('The tool descriptions changed again since this page was loaded. Reload and review them before accepting');
                // Accepting records the levels shown with the descriptions. With no levels it is only a removal: the server must no longer offer ANY
                // tool this agent may use, so there is nothing left whose level could have been reviewed.
                if (!levelSet?.length) {
                    const entry = (initial.loaded.definition.outsideTools ?? []).find(c => c.name === acceptDescriptions.connection);
                    const offered = new Set(Array.isArray(row!.seen_tools) ? (row!.seen_tools as Array<{ name?: unknown }>).map(t => t.name) : []);
                    if (!entry || entry.tools.allow.some(t => offered.has(t))) refused('Accepting new descriptions needs the levels that were shown with them.');
                }
                await o.pool.query(`UPDATE outside_tool_pins SET pin_hash = seen_hash, pin_tools = seen_tools, seen_hash = NULL, seen_tools = NULL, seen_at = NULL, pinned_at = now()
                    WHERE agent = $1 AND tool = $2 AND seen_hash = $3`, [input.name, acceptDescriptions.connection, acceptDescriptions.expectedHash]);
                const prior = row!;
                undoAccept.run = async () => { await o.pool.query(`UPDATE outside_tool_pins SET pin_hash = $3, pin_tools = $4, seen_hash = $5, seen_tools = $6, seen_at = $7, pinned_at = $8
                    WHERE agent = $1 AND tool = $2`, [input.name, acceptDescriptions.connection, prior.pin_hash, prior.pin_tools === null ? null : JSON.stringify(prior.pin_tools), prior.seen_hash, prior.seen_tools === null ? null : JSON.stringify(prior.seen_tools), prior.seen_at, prior.pinned_at]); };
            }
            // Who switched a tool on, and when, is written here by the keeper, never from the browser.
            if (input.widenOutsideGrant) {
                // Raising what outside tools may do is the owner's decision alone, not an editor's: checked here, against the signed-in session's own member.
                const who = o.designatedOwnerId === initial.member.id
                    ? (await client.query<{ status: string; org_role: string }>('SELECT status,org_role FROM users WHERE id=$1', [initial.member.id])).rows[0] : undefined;
                if (!who || who.status !== 'active' || who.org_role !== 'owner') refused("Only the owner can widen an agent's outside access.");
            }
            const carriedNow: string[] = [];
            const stamped = await restampTrust(input.name, input.connections ?? initial.loaded.definition.outsideTools ?? [], ctx.actor, danger, levelSet, (c, t) => carriedNow.push(`${c}/${t}`));
            if (new Set(stamped.map(connection => connection.name)).size !== stamped.length)
                refused('Connection names must be unique.');
            const definition = { ...initial.loaded.definition } as AgentDefinition & { outsideTools?: AgentDefinition['outsideTools'] };
            let connections = stamped;
            const conflicts: { connection: string; tool: string }[] = [];
            const outsideGrant = definition.grants.find(g => g.capability === OUTSIDE_CAPABILITY);
            if (input.widenOutsideGrant && outsideGrant?.scope === 'read')
                definition.grants = definition.grants.map(g => g === outsideGrant ? { ...g, scope: 'write-with-confirm' as const } : g);
            else if (input.resolveReadOnlyConflicts && outsideGrant?.scope === 'read')
                connections = stamped.map(entry => {
                    const reads = new Set(entry.tools.read), writes = entry.tools.allow.filter(t => !reads.has(t));
                    for (const tool of writes) conflicts.push({ connection: entry.name, tool });
                    return writes.length ? { ...entry, tools: { ...entry.tools, allow: entry.tools.allow.filter(t => reads.has(t)) } } : entry;
                    // A connection left with no tool at all is not saved (an entry needs at least one).
                }).filter(entry => entry.tools.allow.length > 0);
            // A tool that LOST its lookup level (the owner chose Changes something, or its description changed so the level lapsed) cannot stay on a
            // read-only agent: it is taken off here, in the same action, and reported so the console can say so in one plain line.
            const removed: { connection: string; tool: string }[] = [];
            if (!input.widenOutsideGrant && outsideGrant?.scope === 'read')
                connections = connections.map(entry => {
                    const was = (initial.loaded.definition.outsideTools ?? []).find(p => p.name === entry.name)?.tools;
                    const lost = entry.tools.allow.filter(t => !entry.tools.read.includes(t) && was?.allow.includes(t) && was.read.includes(t));
                    for (const tool of lost) removed.push({ connection: entry.name, tool });
                    return lost.length ? { ...entry, tools: { ...entry.tools, allow: entry.tools.allow.filter(t => !lost.includes(t)) } } : entry;
                }).filter(entry => entry.tools.allow.length > 0);
            if (connections.length) definition.outsideTools = connections;
            else delete definition.outsideTools;
            const saveInput = { name: input.name, definition, duties: initial.loaded.dutiesMd, voice: initial.loaded.voiceMd };
            // Lifecycle preflight uses other pool queries. Run it before opening the authority transaction;
            // the signed session and exact edit grant are rechecked and held through file/DB publication below.
            const prepared = await prepareSave(saveInput, false, input.stagingCredentialFor ?? []);
            let loaded: Awaited<ReturnType<typeof publishSave>>;
            let nextRevision: number;
            await client.query('BEGIN');
            try {
                const final = await connectionSnapshot(client, input, true);
                if (final.loaded.hash !== initial.loaded.hash || final.revision !== initial.revision)
                    refused('Definition or access changed; refresh before editing connections.');
                loaded = await publishSave(saveInput, false, prepared);
                const next = await client.query<{ revision: string }>('SELECT revision FROM agent_access WHERE agent_name=$1', [input.name]);
                nextRevision = Number(next.rows[0]?.revision);
                if (!Number.isSafeInteger(nextRevision) || nextRevision <= 0) refused('Connection save could not be confirmed.');
                await client.query('COMMIT');
                // Published: from here the definition (its levels and read list) is the new one, so the accepted description stays with it.
                // Only a failure before this point puts the old description back; a failed runtime step afterwards must not split the two.
                undoAccept.run = undefined;
            } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
            await auditCarried(ctx, input.name, carriedNow);
            const result = await finishSave(saveInput, ctx, false, prepared.d, loaded);
            const application = await connectionApplication(o.pool, input.name, connections);
            return { name: result.name, definitionHash: result.hash, accessRevision: nextRevision, connections, ...application, ...(conflicts.length ? { conflicts } : {}), ...(removed.length ? { removed } : {}), dangerPriorPin, priorLevel };
        }); } catch (error) {
            await undoAccept.run?.().catch(() => {});
            throw error;
        }
    }
    // `leaveOutWaiting`: a refresh applies the definition without an entry still waiting for its key, so a read
    // compares against that same set, or the connection would show "pending" for as long as it waits. A read
    // right after a save does not, so a newly saved entry still shows as waiting to be applied.
    async function connectionApplication(client: Pick<PoolClient, 'query'> | Pick<Pool, 'query'>, name: string, connections: AgentDefinition['outsideTools'], leaveOutWaiting = false) {
        const row = await client.query<{ applied_definition: unknown | null }>('SELECT applied_definition FROM agent_resources WHERE name=$1', [name]);
        const applied = row.rows[0]?.applied_definition;
        if (!applied || typeof applied !== 'object' || Array.isArray(applied))
            return { applicationStatus: 'unavailable' as const, appliedConnections: [] };
        const parsed = z.array(outsideToolSchema).safeParse((applied as Record<string, unknown>).outsideTools ?? []);
        if (!parsed.success) return { applicationStatus: 'unavailable' as const, appliedConnections: [] };
        const waiting = leaveOutWaiting ? await waitingForKey(name, connections) : [];
        const expected = (connections ?? []).filter(t => !waiting.includes(t.name));
        return { applicationStatus: isDeepStrictEqual(parsed.data, expected) ? 'applied' as const : 'pending' as const,
            appliedConnections: parsed.data, ...(waiting.length ? { waitingForKey: waiting } : {}) };
    }
    function runtimeStarted(result: unknown): boolean {
        if (!result || typeof result !== 'object' || !('running' in result)) return true;
        const state = result as { running?: unknown; healthy?: unknown };
        return state.running === true && state.healthy === true;
    }
    function nativeHeld(result: unknown): boolean {
        return !!result && typeof result === 'object' &&
            (result as { running?: unknown; reason?: unknown }).running === false &&
            (result as { reason?: unknown }).reason === 'Native budget activation required';
    }
    function nativeBusy(result: unknown): boolean {
        return !!result && typeof result === 'object' &&
            (result as { running?: unknown }).running === false &&
            (result as { reason?: unknown }).reason === NATIVE_KEY_STORE_BUSY;
    }
    async function applyWithRecovery(name: string, d: AgentDefinition, beforeRecovery?: () => Promise<void>): Promise<unknown> {
        const path = active(name);
        const markedUnknown = hasUnknownApplyBaseline(path), knownApplied = appliedDefinitionGeneration(path);
        const unknownBaseline = markedUnknown && !(knownApplied && isDeepStrictEqual(await readDefinitionFiles(path), await readDefinitionFiles(join(path, knownApplied))));
        if (markedUnknown && !unknownBaseline) clearUnknownApplyBaseline(path);
        if (unknownBaseline) refused('The previous applied definition cannot be verified; runtime was not stopped. Save after a successful runtime start before applying changed files.');
        let rollbackTarget = preservedDefinitionGeneration(path);
        if (!rollbackTarget) {
            const applied = appliedDefinitionGeneration(path);
            if (applied && isDeepStrictEqual(await readDefinitionFiles(path), await readDefinitionFiles(join(path, applied)))) {
                preserveDefinitionGeneration(path, applied);
                rollbackTarget = applied;
            }
        }
        const held = !rollbackTarget ? await o.compose.liveStatus?.(name).catch(() => null) as { reason?: string; running?: boolean | null; pending?: boolean } | null : null;
        // The marker proves this definition has never started, so there is nothing to roll back
        // to. That holds before native activation, after it, and after a first start that failed.
        const firstActivation = hasFirstActivation(path) && typeof held?.running === 'boolean';
        if (!rollbackTarget && !firstActivation)
            refused('The previous complete applied definition is unknown; runtime was not stopped. Restore an owner-verified baseline before applying.');
        let keyStoreBusy = false;
        try {
            const result = await o.compose.reconcile!(name, d);
            if (runtimeStarted(result)) {
                if (rollbackTarget) forgetDefinitionGeneration(path, rollbackTarget);
                clearUnknownApplyBaseline(path);
                return result;
            }
            if (!rollbackTarget && firstActivation && nativeHeld(result)) return result;
            // A busy key store is not a hold: the change stays applied and waiting (the lifecycle marked it pending),
            // and nothing is rolled back. The rollback point is kept for the next Apply.
            if (nativeBusy(result)) keyStoreBusy = true;
            // Only ever a cause: this text goes to the keeper's log, never to the caller.
            else throw new Error(nativeHeld(result) ? 'Runtime held: native budget activation required' : 'Runtime did not start healthy');
        } catch (applyError) {
            await beforeRecovery?.();
            if (!rollbackTarget) {
                await db().query('UPDATE agent_resources SET pending=true,pending_reason=$2,updated_at=now() WHERE name=$1', [name, 'Apply failed; no verified previous full definition is available; runtime recovery required']);
                throw new KeeperFailedError('Apply failed and no verified previous full definition is available; runtime recovery is required.', 'recovery-required', { cause: applyError });
            }
            try {
                const previous = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(path, rollbackTarget) } });
                restoreDefinitionGeneration(path, rollbackTarget);
                await rememberValid(db() as Pool, previous);
                for (const door of doorsOf(previous.definition))
                    await db().query(`INSERT INTO agent_doors(agent,kind,enabled,settings) VALUES($1,$2,$3,$4::jsonb)
                      ON CONFLICT(agent,kind) DO UPDATE SET enabled=EXCLUDED.enabled,settings=EXCLUDED.settings,updated_at=now()`, [name, door.kind, door.enabled, JSON.stringify(previous.definition.doors?.find(x => x.kind === door.kind)?.settings ?? {})]);
                await db().query('UPDATE agent_doors SET enabled=false,updated_at=now() WHERE agent=$1 AND NOT(kind=ANY($2::text[]))', [name, doorsOf(previous.definition).map(x => x.kind)]);
                await db().query('UPDATE agent_resources SET applied_definition=$2::jsonb,pending=false,pending_reason=NULL,updated_at=now() WHERE name=$1', [name, JSON.stringify(previous.definition)]);
                const restored = await o.compose.reconcile!(name, previous.definition);
                if (!runtimeStarted(restored)) throw new Error('Previous runtime did not start healthy');
            } catch (rollbackError) {
                await db().query('UPDATE agent_resources SET pending=true,pending_reason=$2,updated_at=now() WHERE name=$1', [name, 'Apply failed; previous definition restored but runtime recovery failed']);
                throw new KeeperFailedError('Apply failed. The previous saved definition was restored, but runtime recovery failed; explicit recovery is required.', 'restored-stopped', { cause: new AggregateError([applyError, rollbackError], 'apply and rollback both failed') });
            }
            throw new KeeperFailedError('Apply failed. The agent is back on the last definition that had taken effect; the changes that were waiting for Apply were undone. Save them again before retrying.', 'previous-running', { cause: applyError });
        }
        // The console reports any returned result as applied, so the waiting state is said as a refusal.
        if (keyStoreBusy) refused(NATIVE_KEY_STORE_BUSY);
        throw new Error('Apply ended without an outcome');
    }
    registerAction({ name: 'outside.connections.apply', input: outsideConnectionsApplyInput, secretFields: ['sessionToken'],
        run: async (input) => {
            nameOf(input.name);
            return locked(async () => {
                const client = connection.getStore();
                if (!client) throw new Error('Connection access requires the definition namespace client.');
            await client.query('BEGIN');
            let transactionOpen = true;
                try {
                    const snapshot = await connectionSnapshot(client, input, true);
                    if (snapshot.loaded.hash !== input.expectedDefinitionHash || snapshot.revision !== input.expectedAccessRevision)
                        refused('Definition or access changed; refresh before applying connections.');
                    if (!o.compose.reconcile) refused('Runtime reconciliation is not configured');
                    validate({ name: input.name, definition: snapshot.loaded.definition, duties: snapshot.loaded.dutiesMd, voice: snapshot.loaded.voiceMd }, await heldOutsideCredentials(input.name, snapshot.loaded.definition, input.stagingCredentialFor ?? []));
                await applyWithRecovery(input.name, snapshot.loaded.definition, async () => {
                    await client.query('ROLLBACK');
                    transactionOpen = false;
                });
                    const application = await connectionApplication(client, input.name, snapshot.loaded.definition.outsideTools ?? []);
                    await client.query('COMMIT');
                transactionOpen = false;
                    return { name: input.name, definitionHash: snapshot.loaded.hash, accessRevision: snapshot.revision,
                        connections: snapshot.loaded.definition.outsideTools ?? [], ...application };
            } catch (error) { if (transactionOpen) await client.query('ROLLBACK').catch(() => {}); throw error; }
            });
        } });
    registerAction({ name: 'outside.connections.get', input: outsideConnectionsReadInput, secretFields: ['sessionToken'],
        run: (input, ctx) => admittedConnectionEdit(input, ctx, false) });
    registerAction({ name: 'outside.connections.save', input: outsideConnectionsWriteInput, secretFields: ['sessionToken'],
        successDetail: (result: { definitionHash: string; accessRevision: number; connections?: NonNullable<AgentDefinition['outsideTools']>; confirmedLevels?: { connection: string; tool: string; level: string }[] }) =>
            JSON.stringify({ definitionHash: result.definitionHash, accessRevision: result.accessRevision,
                ...(result.confirmedLevels?.length ? { levels: result.confirmedLevels.map(l => ({ connection: l.connection, tool: l.tool, level: l.level,
                    fingerprint: result.connections?.find(c => c.name === l.connection)?.tools.levels?.find(g => g.tool === l.tool)?.pin ?? null })) } : {}) }),
        run: async (input, ctx) => {
            const result = await admittedConnectionEdit(input, ctx, true);
            return { ...result, confirmedLevels: (input.levels ?? []).map(l => ({ connection: l.connection, tool: l.tool, level: l.level })) };
        } });
    // The danger zone: one tool that changes something may run without a card. Designated owner only, from a signed-in console
    // session, one tool at a time, typed name required to switch on. Every on and off is an audit record of who, when, which connection,
    // which tool and the exact description fingerprint it was bound to. The console applies the saved definition afterwards, like any connection edit.
    const outsideDangerInput = outsideConnectionsReadInput.extend({
        expectedDefinitionHash: z.string().regex(/^[a-f0-9]{64}$/), expectedAccessRevision: z.number().int().positive(),
        connection: z.string().regex(OUTSIDE_TOOL_NAME_RE), tool: z.string().min(1).max(200), on: z.boolean(), typedName: z.string().max(200),
    });
    registerAction({ name: 'outside.danger.set', input: outsideDangerInput, secretFields: ['sessionToken'],
        successDetail: (result: { definitionHash: string; accessRevision: number; connections: NonNullable<AgentDefinition['outsideTools']>; danger: { connection: string; tool: string; on: boolean }; dangerPriorPin?: string | null }) =>
            JSON.stringify({ definitionHash: result.definitionHash, accessRevision: result.accessRevision, connection: result.danger.connection, tool: result.danger.tool, on: result.danger.on,
                fingerprint: result.connections.find(c => c.name === result.danger.connection)?.tools.danger?.find(g => g.tool === result.danger.tool)?.pin ?? result.dangerPriorPin ?? null }),
        run: async (input, ctx) => {
            if (input.on && input.typedName !== input.tool) refused("Type the tool's name exactly to switch it on.");
            const danger = { connection: input.connection, tool: input.tool, on: input.on };
            const result = await admittedConnectionEdit({ sessionToken: input.sessionToken, name: input.name, expectedDefinitionHash: input.expectedDefinitionHash, expectedAccessRevision: input.expectedAccessRevision }, ctx, true, danger);
            return { ...result, danger };
        } });
    // A tool's level: the designated owner confirms one tool as a Private or Public lookup, or takes that back.
    // Every change is an audit record of who, when, which connection, which tool, the level and the description fingerprint it was bound to.
    const outsideLevelInput = outsideConnectionsReadInput.extend({
        expectedDefinitionHash: z.string().regex(/^[a-f0-9]{64}$/), expectedAccessRevision: z.number().int().positive(),
        connection: z.string().regex(OUTSIDE_TOOL_NAME_RE), tool: z.string().min(1).max(200), level: z.enum(['public-lookup', 'private-lookup', 'changes-something']),
    });
    registerAction({ name: 'outside.level.set', input: outsideLevelInput, secretFields: ['sessionToken'],
        successDetail: (result: { definitionHash: string; accessRevision: number; connections: NonNullable<AgentDefinition['outsideTools']>; levelSet: LevelChange; priorLevel?: { level: string; pin: string } | null }) =>
            JSON.stringify({ definitionHash: result.definitionHash, accessRevision: result.accessRevision, connection: result.levelSet.connection, tool: result.levelSet.tool, level: result.levelSet.level,
                priorLevel: result.priorLevel?.level ?? 'changes-something',
                fingerprint: result.connections.find(c => c.name === result.levelSet.connection)?.tools.levels?.find(g => g.tool === result.levelSet.tool)?.pin ?? result.priorLevel?.pin ?? null }),
        run: async (input, ctx) => {
            const levelSet: LevelChange = { connection: input.connection, tool: input.tool, level: input.level };
            const result = await admittedConnectionEdit({ sessionToken: input.sessionToken, name: input.name, expectedDefinitionHash: input.expectedDefinitionHash, expectedAccessRevision: input.expectedAccessRevision }, ctx, true, undefined, [levelSet]);
            return { ...result, levelSet };
        } });
    // Several tools of one connection at once: one review accepts every level shown in ONE save, so the read list is rebuilt and a read-only
    // agent is pruned once, after all levels are known (never level by level, which could drop a tool a later level would have kept).
    const outsideLevelsInput = outsideConnectionsReadInput.extend({
        expectedDefinitionHash: z.string().regex(/^[a-f0-9]{64}$/), expectedAccessRevision: z.number().int().positive(),
        connection: z.string().regex(OUTSIDE_TOOL_NAME_RE),
        // Empty only for a removal: the server no longer offers any tool the agent may use (checked against the stored descriptions).
        levels: z.array(z.strictObject({ tool: z.string().min(1).max(200), level: z.enum(['public-lookup', 'private-lookup', 'changes-something']) })).max(200),
        // The fingerprint of the new descriptions the owner was shown. When set, accepting them and saving every shown level is ONE action.
        acceptDescriptions: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    }).refine(v => v.levels.length > 0 || v.acceptDescriptions !== undefined, { message: 'Levels are required.' });
    registerAction({ name: 'outside.levels.set', input: outsideLevelsInput, secretFields: ['sessionToken'],
        successDetail: (result: { definitionHash: string; accessRevision: number; levelsSet: LevelChange[] }) =>
            JSON.stringify({ definitionHash: result.definitionHash, accessRevision: result.accessRevision, connection: result.levelsSet[0]?.connection,
                levels: result.levelsSet.map(l => ({ tool: l.tool, level: l.level })) }),
        run: async (input, ctx) => {
            if (new Set(input.levels.map(l => l.tool)).size !== input.levels.length) refused('A tool can only be listed once.');
            const levelsSet: LevelChange[] = input.levels.map(l => ({ connection: input.connection, tool: l.tool, level: l.level }));
            const result = await admittedConnectionEdit({ sessionToken: input.sessionToken, name: input.name, expectedDefinitionHash: input.expectedDefinitionHash, expectedAccessRevision: input.expectedAccessRevision }, ctx, true, undefined, levelsSet,
                input.acceptDescriptions ? { connection: input.connection, expectedHash: input.acceptDescriptions } : undefined);
            return { ...result, levelsSet };
        } });
    const successDetail = (result: {
        hash: string;
    }) => JSON.stringify({ hash: result.hash });
    registerAction({ name: 'definition.save', input: writeInput, successDetail, run: (input, ctx) => locked(() => save(input, ctx, false)) });
    registerAction({ name: 'definition.create', input: writeInput.extend({ startingPoint: z.enum(ROLES) }), successDetail, run: (input, ctx) => locked(() => {
            if ((input.definition as {
                role?: unknown;
            } | null)?.role !== input.startingPoint)
                refused('starting point and definition role must match');
            return save(input, ctx, true);
        }) });
    // Bringing an existing agent folder onto this installation. Host command only (root on the
    // server), so only the installation's owner can reach it. It is the console's create with a
    // plainer refusal for a retired role: the same validation, never-widen check, name clash,
    // agent limit, role list, publication, record and provisioning. Door tokens are never read
    // from the folder; a door that needs one is refused by the same secret check until it is in
    // the secrets folder.
    registerAction({ name: 'definition.import', hostOnly: true, input: writeInput, successDetail, run: (input, ctx) => locked(() => {
            const role = (input.definition as { role?: unknown } | null)?.role;
            if (isRetiredRole(role))
                refused(`"${role}" is a role this version of Lares no longer runs, so ${input.name} was not imported`);
            // A folder from an older release gets the same conversion a stored definition gets on save.
            return save({ ...input, definition: migrateTrackRoutingDefinition(input.definition) }, ctx, true);
        }) });
    const countActive = () => readdirSync(o.agentsDir, { withFileTypes: true }).filter(e => !e.name.startsWith('.') && (e.isDirectory() || e.isSymbolicLink())).length;
    const mayChange = (ctx: ActionContext) => ctx.host === true || (o.administrator !== undefined && ctx.actor === o.administrator);
    async function capacity(ctx: ActionContext) {
        const value = await o.ceiling();
        const ceiling = Number.isInteger(value) && value >= 0 ? value : null;
        const activeCount = countActive();
        const bytes = (o.memory ?? totalmem)();
        const serverMemoryBytes = Number.isFinite(bytes) && bytes > 0 ? bytes : null;
        const suggestedMax = serverMemoryBytes === null ? null : ceilingFor({ boxMemoryBytes: serverMemoryBytes, stackBytes: STACK_ESTIMATE_BYTES, headroomBytes: HEADROOM_BYTES, perAgentPeakBytes: PER_AGENT_ESTIMATE_BYTES });
        return { ceiling, activeCount, approved: ceiling !== null, creationAvailable: ceiling !== null && activeCount < ceiling, serverMemoryBytes, suggestedMax, canChange: mayChange(ctx) };
    }
    registerAction({ name: 'definition.capacity', input: z.strictObject({}), run: (_input, ctx) => capacity(ctx) });
    registerAction({ name: 'definition.capacity_set', input: z.strictObject({ ceiling: z.number().int().min(0).max(AGENT_LIMIT_MAX) }),
        successDetail: (r: { ceiling: number | null }) => JSON.stringify({ ceiling: r.ceiling }),
        run: ({ ceiling }, ctx) => locked(async () => {
            if (!mayChange(ctx))
                refused("Only the installation's owner can change the agent limit.");
            const count = countActive();
            if (ceiling < count)
                refused(`You have ${count} ${count === 1 ? 'agent' : 'agents'}. Retire one before lowering the limit below ${count}.`);
            await (o.setCeiling ?? ((v, actor) => writeSetting(o.pool, 'agents.ceiling', v, actor)))(ceiling, ctx.actor);
            return capacity(ctx);
        }) });
    const MEETINGS_KEY = 'notion.meetings_data_source';
    const chiefNames = async () => (await db().query("SELECT name FROM agent_definitions WHERE status<>'retired' AND definition->>'role'='chief-of-staff' ORDER BY name")).rows.map(r => String(r.name));
    registerAction({ name: 'settings.notion_meetings_get', input: z.strictObject({}), run: async (_input, ctx) => {
            const stored = await readSetting(o.pool, MEETINGS_KEY);
            const names = await chiefNames();
            const fallback = names.map(n => o.compose.meetingsSourceFallback?.(n)).find(v => !!v);
            const value = typeof stored === 'string' ? (stored || null) : (fallback ?? null);
            return { value, from: typeof stored === 'string' ? 'console' : fallback ? 'installation file' : 'none', canChange: mayChange(ctx), chiefCount: names.length };
        } });
    registerAction({ name: 'settings.notion_meetings_set', input: z.strictObject({ dataSource: z.string().max(200) }),
        successDetail: (r: { value: string | null }) => JSON.stringify({ meetingsSource: r.value ? 'set' : 'cleared' }),
        run: ({ dataSource }, ctx) => locked(async () => {
            if (!mayChange(ctx))
                refused("Only the installation's owner can change the meetings source.");
            const trimmed = dataSource.trim();
            const value = trimmed === '' ? '' : normaliseNotionId(trimmed);
            if (value === null)
                refused('That is not a Notion data source id. It is 32 letters and digits, with or without dashes.');
            await writeSetting(o.pool, MEETINGS_KEY, value, ctx.actor);
            await o.syncChanged?.(ctx.actor);
            const restarted: string[] = [], waiting: string[] = [], stopped: string[] = [];
            for (const name of await chiefNames()) {
                const outcome = await o.compose.applyInstallationSettings?.(name) ?? 'waiting';
                (outcome === 'restarted' ? restarted : outcome === 'stopped' ? stopped : waiting).push(name);
            }
            return { value: value || null, restarted, waiting, stopped };
        }) });
    const rolesOf = async (roles: readonly string[]) => (await db().query("SELECT name FROM agent_definitions WHERE status<>'retired' AND definition->>'role'=ANY($1::text[]) ORDER BY name", [roles])).rows.map(r => String(r.name));
    registerAction({ name: 'settings.agent_environment_get', input: z.strictObject({}), run: async (_input, ctx) => {
            const settings = [];
            for (const entry of CONSOLE_ENVIRONMENT) {
                const stored = await readSetting(o.pool, entry.setting);
                const agents = (await db().query("SELECT name,definition->>'role' AS role FROM agent_definitions WHERE status<>'retired' AND definition->>'role'=ANY($1::text[]) ORDER BY name", [entry.roles])).rows;
                const names = agents.map(r => String(r.name));
                const fallback = agents.map(r => o.compose.environmentFallback?.(String(r.name), entry.key, String(r.role))).find(v => !!v);
                // What the agents get when nothing is saved: shown, so the owner sees what is used.
                const byDefault = o.compose.environmentDefault?.(entry.key);
                const [value, from] = typeof stored === 'string' && stored ? [stored, 'console']
                    : typeof stored === 'string' ? (byDefault ? [byDefault, 'default'] : [null, 'console'])
                    : fallback ? [fallback, 'installation file'] : byDefault ? [byDefault, 'default'] : [null, 'none'];
                settings.push({ key: entry.key, section: entry.section, label: entry.label, description: entry.description,
                    value, from, agentCount: names.length });
            }
            return { settings, canChange: mayChange(ctx) };
        } });
    registerAction({ name: 'settings.agent_environment_set', input: z.strictObject({ key: z.string().max(80), value: z.string().max(4096) }),
        successDetail: (r: { key: string; value: string | null }) => JSON.stringify({ environmentKey: r.key, value: r.value ? 'set' : 'cleared' }),
        run: ({ key, value }, ctx) => locked(async () => {
            if (!mayChange(ctx))
                refused("Only the installation's owner can change agent settings.");
            const entry = CONSOLE_ENVIRONMENT_BY_KEY.get(key);
            if (!entry)
                refused(`${key} cannot be changed in the console.`);
            const trimmed = value.trim();
            let stored = '';
            if (trimmed !== '') {
                const checked = entry!.check(trimmed);
                if ('error' in checked)
                    refused(`${entry!.label}: ${checked.error}`);
                else
                    stored = checked.value;
            }
            await writeSetting(o.pool, entry!.setting, stored, ctx.actor);
            const restarted: string[] = [], waiting: string[] = [], stopped: string[] = [];
            for (const name of await rolesOf(entry!.roles)) {
                const outcome = await o.compose.applyInstallationSettings?.(name) ?? 'waiting';
                (outcome === 'restarted' ? restarted : outcome === 'stopped' ? stopped : waiting).push(name);
            }
            // Saved empty with a default: the agents now use the default, so say which value that is.
            const byDefault = stored ? undefined : o.compose.environmentDefault?.(key);
            return { key, value: stored || byDefault || null, ...(byDefault ? { from: 'default' as const } : {}), restarted, waiting, stopped };
        }) });
    registerAction({ name: 'definition.get', input: nameInput, run: async ({ name }) => {
            roots();
            const files = await readDefinitionFiles(await folder(name));
            return { name, runtime:await (o.compose.liveStatus??o.compose.status)?.call(o.compose,name), definition: files['agent.json'], duties: files['duties.md'], voice: files['voice.md'] };
        } });
    registerAction({ name: 'definition.list', input: z.strictObject({}), run: async () => {
            roots();
            const rows = (await db().query('SELECT name,status,hash,definition,retired_folder FROM agent_definitions')).rows;
            const names = new Set([...readdirSync(o.agentsDir).filter(n => NAME_RE.test(n)), ...rows.filter(r => r.status === 'retired').map(r => r.name)]);
            return Promise.all([...names].sort().map(async (name) => {
                const row = rows.find(r => r.name === name);
                try {
                    const loaded = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: await folder(name) } });
                    return { name, runtime:await o.compose.status?.(name), display: loaded.definition.display ?? name, description: loaded.definition.description ?? '', doors: doorsOf(loaded.definition), status: row?.status ?? 'unvalidated', hash: loaded.hash };
                }
                catch {
                    return { name, display: row?.definition?.display ?? name, description: row?.definition?.description ?? '', doors: [], status: 'invalid', hash: row?.hash ?? null };
                }
            }));
        } });
    // Once at keeper start, before any agent is started: every active agent's saved `trusted` list becomes `levels` through the normal save
    // path (so the stamps and the hash stay right). Safe to run twice: a saved definition without `trusted` is left alone. A definition that
    // cannot be read or rewritten stays as it was, with a line in the keeper's log (it fails closed).
    registerAction({ name:'definition.carry-over-trusted', hostOnly:true, input:z.strictObject({}), run:(_input, ctx)=>locked(async()=>{
        const names=(await db().query("SELECT name FROM agent_definitions WHERE status<>'retired' ORDER BY name")).rows.map(r=>String(r.name));
        const done: string[]=[], failed: string[]=[], afterPublish: string[]=[];
        for(const name of names){
            try{
                const loaded=await loadDefinition({serviceDir:'unused',env:{LARES_DEFINITION_DIR:active(name)}});
                if(!(loaded.definition.outsideTools??[]).some(e=>(e.tools.trusted??[]).length>0)) continue;
                await save({name,definition:loaded.definition,duties:loaded.dutiesMd,voice:loaded.voiceMd}, ctx, false);
                done.push(name);
            }catch{
                // A failure after the definition was published (applying it, for instance) is not "unchanged": the carry-over is in the saved files.
                const published=await loadDefinition({serviceDir:'unused',env:{LARES_DEFINITION_DIR:active(name)}}).then(l=>!(l.definition.outsideTools??[]).some(e=>(e.tools.trusted??[]).length>0),()=>false);
                if(published){
                    afterPublish.push(name);
                    console.error(`keeper: the old "run without asking" choices for agent ${name} were carried over and saved, but finishing the save failed; check the agent's status in the console`);
                    continue;
                }
                failed.push(name);
                console.error(`keeper: could not carry over the old "run without asking" choices for agent ${name}; its definition is unchanged and its tools ask again until confirmed in the console`);
            }
        }
        return { carriedOver: done, unchanged: failed, carriedOverButNotFinished: afterPublish };
    }) });
    registerAction({ name:'definition.reconcile', input:nameInput.extend({hash:z.string().regex(/^[a-f0-9]{64}$/)}), run:({name,hash})=>locked(async()=>{
        if(!o.compose.reconcile) refused('Runtime reconciliation is not configured');
        const loaded=await loadDefinition({serviceDir:'unused',env:{LARES_DEFINITION_DIR:active(name)}});
        if(loaded.hash!==hash) refused('Definition changed; refresh before applying connection changes');
        const row=await db().query("SELECT hash,status FROM agent_definitions WHERE name=$1",[name]);
        if(row.rows[0]?.hash!==hash||row.rows[0]?.status!=='valid') refused('Save a valid definition before reconciliation');
        const apply=await withoutWaiting(name, loaded.definition);
        validate({name,definition:apply.definition,duties:loaded.dutiesMd,voice:loaded.voiceMd}, await heldOutsideCredentials(name, apply.definition));
        const result=await applyWithRecovery(name, apply.definition);
        return apply.leftOut.length&&result&&typeof result==='object' ? { ...result, leftOut:apply.leftOut } : result;
    }) });
    // After an update the keeper renders the new release's role image, but a running agent keeps
    // the image it was started from. This restarts it onto the new one, as Apply would, and only
    // when nothing else would change: an agent with changes waiting is left for its owner.
    registerAction({ name:'definition.refresh-image', hostOnly:true, input:nameInput, run:({name})=>locked(async()=>{
        if(!o.compose.imageState||!o.compose.reconcile) refused('Runtime reconciliation is not configured');
        const state=await o.compose.imageState(name);
        const left={current:'already on this release',stopped:'not running, so it starts on this release next time',
            pending:'has changes waiting to be applied, so it was left alone; open it in the console, choose Edit agent and press Apply connection changes',
            unknown:'the keeper cannot tell which software it runs, so it was left alone'} as const;
        if(state!=='older') return { moved:false, state, reason:left[state] };
        const loaded=await loadDefinition({serviceDir:'unused',env:{LARES_DEFINITION_DIR:active(name)}});
        const row=await db().query("SELECT hash,status FROM agent_definitions WHERE name=$1",[name]);
        if(row.rows[0]?.hash!==loaded.hash||row.rows[0]?.status!=='valid') return { moved:false, state:'pending', reason:left.pending };
        const apply=await withoutWaiting(name, loaded.definition);
        validate({name,definition:apply.definition,duties:loaded.dutiesMd,voice:loaded.voiceMd}, await heldOutsideCredentials(name, apply.definition));
        const result=await applyWithRecovery(name, apply.definition) as Record<string,unknown>;
        return { moved:true, ...result, ...(apply.leftOut.length?{leftOut:apply.leftOut}:{}) };
    }) });
    registerAction({ name: 'definition.retire', input: nameInput, run: ({ name }, ctx) => locked(async () => {
            const path = active(name);
            plainDirectory(path);
            // Refuse before stopping if the current definition has never been recorded.
            if (!await registry(name))
                refused('save this definition before retiring it');
            const archive = `${name}-${new Date().toISOString().replace(/[:.Z]/g, '')}-${randomUUID()}`;
            await o.compose.stop(name);
            // Persist archive identity BEFORE rename. A failed rename is explicitly uncertain, and the
            // row identifies exactly where an operator must inspect; no timestamp guessing on deletion.
            await db().query("UPDATE agent_definitions SET status='retired',retired_folder=$2,checked_at=now() WHERE name=$1", [name, archive]);
            renameSync(path, join(o.retiredDir, archive));
            syncDefinitionDirectory(o.agentsDir);
            syncDefinitionDirectory(o.retiredDir);
            await o.compose.retired?.(name);
            return { name, status: 'retired', archive, backup: await backup(name, ctx, 'Retired definition') };
        }) });
    registerAction({ name: 'definition.delete', input: nameInput.extend({ confirm: z.literal(true) }), run: ({ name }, ctx) => locked(async () => {
            nameOf(name);
            const row = await registry(name);
            if (row?.status !== 'retired' || hasPath(active(name)))
                refused('retire the agent before deleting it');
            // A deletion interrupted after removing its archive may resume only against the exact
            // persisted archive identity; never guess another folder or require resurrecting data.
            if(typeof row.retired_folder!=='string'||!new RegExp(`^${name}-[0-9T-]+-[0-9a-f-]{36}$`).test(row.retired_folder)) refused('Archive identity is missing');
            const path=join(o.retiredDir,row.retired_folder);
            if(hasPath(path)) plainDirectory(path);
            if (!o.storage)
                refused('deletion is unavailable: agent storage ownership has not been configured');
            // Removed only after storage ownership proof and successful owned deletion.
            // Reconcile preserves this file within one incarnation; slug reuse must not.
            const secrets = [...new Set([`${name}-runtime-control`,...(o.compose.ownedSecrets?.(name)??[]),...['slack','telegram'].map(kind=>doorSecretName(name,kind)),...Object.values(DOOR_FILES).flatMap(files=>Object.values(files).map(s=>`${name}-${s}`))])].map(file=>join(o.secretsDir,file));
            for (const path of secrets)
                if (hasPath(path)) {
                    const st = lstatSync(path);
                    if (!st.isFile() && !st.isSymbolicLink())
                        refused('owned secret path is not a file');
                }
            const plan = await o.storage.prepareDelete(name,ctx.actor);
            // The spending keys are switched off before the storage row (which names the incarnation) goes.
            // A ledger failure refuses the delete with nothing lost; a gateway failure does not, the cleanup command finishes it.
            // prepareDelete has verified the ownership token, which names the incarnation even after runtime control was cleared.
            const resource = (await db().query('SELECT ownership_token FROM agent_resources WHERE name=$1', [name])).rows[0];
            const incarnation = resource?.ownership_token ? String(resource.ownership_token) : undefined;
            const spending = o.spendingKeys && incarnation ? await o.spendingKeys.retire(name, incarnation).catch(error => refused(error instanceof KeeperRefusedError ? `The agent was not deleted. ${error.message}` : 'The agent was not deleted: its spending keys could not be switched off in the ledger. Nothing was removed; try again.')) : undefined;
            await plan.delete();
            rmSync(path, { recursive: true, force:true });
            syncDefinitionDirectory(o.retiredDir);
            for (const secret of secrets)
                if (hasPath(secret))
                    unlinkSync(secret);
            syncDefinitionDirectory(o.secretsDir);
            await db().query('DELETE FROM agent_doors WHERE agent=$1', [name]);
            await db().query('DELETE FROM outside_rooms WHERE agent=$1', [name]);
            // The agent's own provider key (row and file) goes with the agent; a retired agent keeps both, inert.
            // The file first: a repeat of an interrupted delete finds it already gone and carries on.
            const providerKey = (await db().query('SELECT revision FROM agent_provider_keys WHERE agent=$1', [name])).rows[0]?.revision as string | undefined;
            if (providerKey) (o.providerKeys ?? new ProviderKeyFiles(o.secretsDir)).remove(providerKey);
            await db().query("DELETE FROM agent_definitions WHERE name=$1 AND status='retired'", [name]);
            await o.compose.deleted?.(name);
            // Backup history is deliberately retained; deletion never calls git rm.
            const spendingKeys = !spending || spending.revoked === 0 && spending.gateway.status === 'complete' ? undefined
                : spending.gateway.status === 'complete' ? `${spending.revoked} spending key(s) switched off`
                : spending.gateway.status === 'pending' ? `${spending.revoked} spending key(s) switched off; ${spending.gateway.remaining ?? 'some'} gateway clean-up item(s) still pending, run the native key cleanup to finish`
                : 'spending keys switched off in the ledger; the gateway clean-up needs inspection, run the native key cleanup and recovery commands';
            return { name, deleted: true, ...(spendingKeys ? { spendingKeys } : {}) };
        }) });
    registerAction({ name: 'door.connect', input: z.discriminatedUnion('kind', [
        z.strictObject({name:z.string().regex(NAME_RE),kind:z.literal('slack'),secret:z.string().regex(/^xoxb-[A-Za-z0-9-]+$/),signingSecret:z.string().regex(/^[a-f0-9]{32}$/)}),
        z.strictObject({name:z.string().regex(NAME_RE),kind:z.literal('telegram'),secret:z.string().regex(/^\d+:[A-Za-z0-9_-]+$/)}),
    ]), secretFields:['secret','signingSecret'], run:input=>locked(async()=>{
        const {name,kind,secret}=input;
        plainDirectory(active(name));
        const loaded=await loadDefinition({serviceDir:'unused',env:{LARES_DEFINITION_DIR:active(name)}});
        const supported:Record<string,string[]>={creative:['slack'],'chief-of-staff':['slack','telegram']};
        if(!supported[loaded.definition.role??'']?.includes(kind))refused('This starting point does not support that door');
        if(!o.compose.prepareSecretChange||!o.compose.secretChanged)refused('Configure resource lifecycle before connecting doors');
        await o.compose.prepareSecretChange(name);
        const files:Record<string,string>={[`${name}-${kind}-token`]:secret};
        if(input.kind==='slack') files[`${name}-slack-signing-secret`]=input.signingSecret;
        else files[`${name}-telegram-webhook-secret`]=randomBytes(32).toString('hex');
        // Preflight EVERY destination before publishing either part of the pair.
        for(const file of Object.keys(files))if(hasPath(join(o.secretsDir,file))){
            const st=lstatSync(join(o.secretsDir,file));
            if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1)refused('Secret path is not a regular single-link file');
        }
        let published=false;
        try {
            // Pending state precedes any credential replacement. Explicit reconciliation applies
            // root:10001 0440 and mounts the new inodes; old runtime is never called Connected.
            await o.compose.secretChanged?.(name);
            for(const [file,value] of Object.entries(files)){
                const temp=join(o.secretsDir,`.secret-${randomUUID()}`),fd=openSync(temp,'wx',0o600);
                try{writeFileSync(fd,value);fsyncSync(fd);}finally{closeSync(fd);}
                renameSync(temp,join(o.secretsDir,file));published=true;
            }
            syncDefinitionDirectory(o.secretsDir);
            await db().query(`INSERT INTO agent_doors(agent,kind,secret_set_at) VALUES($1,$2,now()) ON CONFLICT(agent,kind) DO UPDATE SET secret_set_at=now(),updated_at=now()`,[name,kind]);
            return {name,kind,connected:false,runtime:await o.compose.status?.(name)??{pending:true,reason:'Apply connection changes (restarts agent)'}};
        } catch {
            throw new Error(published?'Credentials may be partially published; inspect pending state before retrying.':'Connection state update failed; inspect current state before retrying.');
        }
    }) });
    /**
     * One-time start-up step: rewrite each active agent's definition from the old CRM capability name to `crm`
     * through the normal save path (validation, never-widen check, new hash, database copy). Safe to run twice:
     * a definition without the old name is not touched. A definition that cannot be rewritten stays in its last
     * valid form (fail closed) and gets a log line.
     */
    async function renameCrmNames(log: (line: string) => void = line => console.error(line)) {
        const rewritten: string[] = [], left: string[] = [];
        await locked(async () => {
            const { rows } = await db().query("SELECT name FROM agent_definitions WHERE status <> 'retired' ORDER BY name");
            for (const { name } of rows as { name: string }[]) {
                try {
                    const path = active(name);
                    if (!hasPath(path)) continue;
                    const files = await readDefinitionFiles(path);
                    const { definition, changed } = renameCrmInDefinition(JSON.parse(files['agent.json']));
                    if (!changed) {
                        // The file may already say `crm` because an earlier run stopped after writing it. If the database copy
                        // still has the old name, finish the job instead of leaving the two out of step.
                        // The same goes for the applied definition of the running agent, if the lifecycle step failed.
                        const stored = (await db().query('SELECT definition FROM agent_definitions WHERE name=$1', [name])).rows[0]?.definition;
                        const applied = (await db().query('SELECT applied_definition FROM agent_resources WHERE name=$1', [name])).rows[0]?.applied_definition;
                        const stale = (value: unknown) => !!value && renameCrmInDefinition(value as never).changed;
                        if (!stale(stored) && !stale(applied)) continue;
                    }
                    const input = { name, definition, duties: files['duties.md'], voice: files['voice.md'] };
                    const prepared = await prepareSave(input, false);
                    await publishSave(input, false, prepared);
                    await backup(name, { actor: 'keeper', audit: async () => { } }, 'Renamed CRM capability to crm');
                    // The normal lifecycle step after a save: records the new definition as applied for the running agent,
                    // so approval checks that read the applied definition see `crm` too.
                    await o.compose.saved?.(name, prepared.d, { neverStop: true });
                    rewritten.push(name);
                    log(`crm rename: ${name} rewritten`);
                } catch (error) {
                    left.push(name);
                    log(`crm rename: ${name} left as it was (${error instanceof Error ? error.message.split('\n')[0] : 'unreadable'})`);
                }
            }
        });
        // The old `twenty` ratchet rows stay while an agent still runs on its old applied definition (a pending change keeps it
        // there), so no permission the owner set is lost. Once an agent has moved, and its definition files and database copy
        // are rewritten, its old rows go. Rows of an agent with no definition at all go too.
        try {
            const { rows: old } = await db().query("SELECT DISTINCT agent FROM ratchet WHERE capability='twenty'");
            const stale = (value: unknown) => !!value && renameCrmInDefinition(value as never).changed;
            for (const { agent } of old as { agent: string }[]) {
                if (left.includes(agent)) continue;
                const stored = (await db().query('SELECT definition FROM agent_definitions WHERE name=$1', [agent])).rows[0]?.definition;
                const applied = (await db().query('SELECT applied_definition FROM agent_resources WHERE name=$1', [agent])).rows[0]?.applied_definition;
                if (stale(stored) || stale(applied)) continue;
                await db().query("DELETE FROM ratchet WHERE agent=$1 AND capability='twenty'", [agent]);
            }
        } catch (error) { log(`crm rename: old permission rows kept (${error instanceof Error ? error.message.split('\n')[0] : 'unreadable'})`); }
        return { rewritten, left };
    }
    return { renameCrmNames };

}
