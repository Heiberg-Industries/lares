import { mkdtempSync, readFileSync, readlinkSync, writeFileSync, mkdirSync, existsSync, lstatSync, symlinkSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { quiet } from './helpers/quiet-pool.js';
import { afterAll, beforeAll, beforeEach, expect, it, vi, type Mock } from 'vitest';
import { loadDefinition, readDefinitionFiles } from '@lares/agent-kit/definition';
import { deployedToolsFor } from '@lares/agent-kit/persona';
import { registerDefinitionActions } from '../lib/definitions.js';
import { OutsideCustodyStore } from '../lib/outside-custody.js';
import { KeeperFailedError, KeeperRefusedError, KeeperUnknownFailureError, resetActions, runAction, type KeeperFailureState } from '../lib/actions.js';
import { REPLACEMENT_UNDER_WAY } from '../lib/budget-key-replacement.js';
import { PgGrantStore } from '@lares/agent-kit/grant-store';
import { outsideSecretName } from '@lares/agent-kit/outside-tools';
import { recordAppliedDefinition } from '../lib/definition-files.js';
import { ProviderKeyFiles } from '../lib/provider-keys.js';
// Vitest 4 types a bare `vi.fn()` as an unusable Procedure | Constructable union, so the fakes are typed as plain mocks.
type AnyMock = Mock<(...args: any[]) => any>;
const repo = resolve('../..');
const role = 'creative';
const GOOD = { ...JSON.parse(readFileSync(join(repo, 'packages/agent-kit/templates/creative/agent.json'), 'utf8')), name: 'bookkeeper', role, model: 'test-writer' };
let container: StartedPostgreSqlContainer, pool: Pool, root: string, agentsDir: string, retiredDir: string, secretsDir: string;
let backup: {
    commit: AnyMock;
}, compose: {
    stop: AnyMock;
    create: AnyMock;
    reconcile?: AnyMock;
    imageState?: AnyMock;
    prepareSecretChange?:AnyMock;secretChanged?:AnyMock;
    ownedSecrets?:AnyMock;
};
const ctx = () => ({ actor: 'owner@example.com', audit: vi.fn(async (_record: unknown) => { }) });
/** A failed Apply says why in the keeper's own words, names the state the agent is left in, and carries the
 *  audit record's operation id as the reference. The injected cause never leaves the keeper. Returns that reference. */
async function expectApplyFailure(work: (c: ReturnType<typeof ctx>) => Promise<unknown>, state: KeeperFailureState, message: string, hidden: string): Promise<string> {
    const c = ctx();
    let error: unknown;
    try { await work(c); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(KeeperFailedError);
    const records = c.audit.mock.calls.map(([record]) => record as { operationId?: string; outcome: string; detail?: string });
    expect(records[0]!.operationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(error).toMatchObject({ message, state, reference: records[0]!.operationId });
    expect((error as Error).cause).toBeUndefined();
    expect(records.at(-1)).toMatchObject({ operationId: records[0]!.operationId, outcome: 'failed', detail: `${message} [${state}]` });
    expect(JSON.stringify([error, (error as Error).message, records])).not.toContain(hidden);
    return records[0]!.operationId!;
}
/** What the keeper wrote to its own log while `work` ran: one line per action outcome, found by its reference. */
async function keeperLog<T>(work: () => Promise<T>): Promise<{ result: T; lines: string[]; under: (reference: string) => string[] }> {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => { });
    try {
        const result = await work();
        const lines = logged.mock.calls.map(call => String(call[0]));
        return { result, lines, under: reference => lines.filter(line => line.includes(`reference ${reference}`)) };
    } finally { logged.mockRestore(); }
}
const save = (name = 'bookkeeper', extra = {}) => ({ name, definition: { ...GOOD, name }, duties: 'Books.\n', voice: 'Dry.\n', ...extra });
const create = (name = 'bookkeeper', extra = {}) => runAction('definition.create', { ...save(name, extra), startingPoint: role }, ctx());
async function recordApplied(name = 'bookkeeper') {
    const path = join(agentsDir, name);
    recordAppliedDefinition(path, await readDefinitionFiles(path));
}
async function connectionFixture(scope: 'read' | 'write-with-confirm' = 'write-with-confirm') {
    await create('bookkeeper', { definition: { ...GOOD, name: 'bookkeeper', grants: [...GOOD.grants, { capability: 'outside', scope }], autonomy: { ...GOOD.autonomy, outside: 'gated' } } });
    const loaded = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } });
    const grants = new PgGrantStore(pool);
    const adopted = await grants.adoptAgent('connection-owner', { agentName: 'bookkeeper', expectedDefinitionHash: loaded.hash }, { designatedOwnerMemberId: 'connection-owner' });
    const access = await grants.updateAgentAccess('connection-owner', { agentName: 'bookkeeper', expectedRevision: adopted.accessRevision, grants: [
        { principal: { kind: 'member', id: 'connection-editor' }, permission: 'edit', expiresAt: null },
        { principal: { kind: 'member', id: 'connection-user' }, permission: 'use', expiresAt: null },
    ] });
    const sessions: Record<string, string> = {};
    for (const [key, memberId] of [['owner', 'connection-owner'], ['editor', 'connection-editor'], ['user', 'connection-user'], ['stranger', 'connection-stranger']]) {
        const token = Buffer.alloc(32, key.length + memberId.length).toString('base64url');
        sessions[key] = token;
        await pool.query('INSERT INTO member_sessions(id,member_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval \'1 hour\')',
            [`connection-session-${key}`, memberId, createHash('sha256').update(token).digest('hex')]);
    }
    return { loaded, access, sessions };
}
const declaration = { name: 'rates', url: 'https://tools.example.org/mcp', description: 'Look up rates', token: false,
    tools: { allow: ['find_rate'], read: [] } };
const connectionCall = (sessionToken: string, name: string, expectedDefinitionHash: string, expectedAccessRevision: number, connections: unknown) =>
    runAction('outside.connections.save', { sessionToken, name, expectedDefinitionHash, expectedAccessRevision, connections }, ctx());
const connectionCallWith = (sessionToken: string, name: string, expectedDefinitionHash: string, expectedAccessRevision: number, connections: unknown, extra: Record<string, unknown>) =>
    runAction('outside.connections.save', { sessionToken, name, expectedDefinitionHash, expectedAccessRevision, connections, ...extra }, ctx());
const connectionApplyCall = (sessionToken: string, name: string, expectedDefinitionHash: string, expectedAccessRevision: number) =>
    runAction('outside.connections.apply', { sessionToken, name, expectedDefinitionHash, expectedAccessRevision }, ctx());
function register(ceiling = 2, storage = true, spendingKeys?: { retire: AnyMock }) {
    resetActions();
    // The application role may not read custody tables: only the custody store, over its own pool, answers.
    const appRole = new Proxy(pool, { get: (target, key) => key === 'query'
        ? (sql: unknown, ...rest: unknown[]) => /outside_custody_accounts/.test(String(typeof sql === 'string' ? sql : (sql as any)?.text))
            ? Promise.reject(Object.assign(new Error('permission denied for table outside_custody_accounts'), { code: '42501' }))
            : (target.query as any)(sql, ...rest)
        : Reflect.get(target, key).bind?.(target) ?? Reflect.get(target, key) }) as Pool;
    const custody = new OutsideCustodyStore(pool as never, Buffer.alloc(32, 7));
    return registerDefinitionActions({ designatedOwnerId: 'connection-owner', pool: appRole, outsideCustodyHeld: name => custody.heldConnections(name), agentsDir, retiredDir, secretsDir, providerKeys: new ProviderKeyFiles(secretsDir, { uid: process.getuid!(), gid: process.getgid!() }), ceiling: async () => ceiling, memory: () => 0, compose, backup, spendingKeys: spendingKeys as never,
        roleInfo: (r) => ({ roleMd: readFileSync(join(repo, 'packages/agent-kit/templates', r, 'role.md'), 'utf8'), deployedTools: deployedToolsFor(join(repo, 'services', r)) }),
        storage: storage ? { prepareDelete: async (name) => ({ delete: async () => { await pool.query('DELETE FROM owned_memory WHERE agent=$1', [name]); } }) } : undefined,
    });
}
beforeAll(async () => {
    container = await new PostgreSqlContainer('pgvector/pgvector:pg16').start();
    pool = quiet(new Pool({ connectionString: container.getConnectionUri() }));
    await pool.query(readFileSync(join(repo, 'services/box/sql', '001_baseline.sql'), 'utf8'));
    await pool.query('ALTER TABLE agent_definitions ADD COLUMN IF NOT EXISTS access_hash text');
    for (const migration of ['007_member_identity_sessions.sql', '013_console_turn_authority.sql', '014_agent_access_grants.sql', '003_outside_tool_seen.sql', '029_outside_custody.sql', '035_agent_provider_keys.sql', '046_outside_rooms.sql'])
        await pool.query(readFileSync(join(repo, 'services/box/sql', migration), 'utf8'));
    await pool.query(`INSERT INTO orgs(id,display_name) VALUES('connection-org','Connection test'),('connection-other-org','Other connection test');
        INSERT INTO users(id,display_name,primary_email,org_id,org_role) VALUES
        ('connection-owner','Owner','connection-owner@example.test','connection-org','owner'),
        ('connection-editor','Editor','connection-editor@example.test','connection-org','member'),
        ('connection-user','User','connection-user@example.test','connection-org','member'),
        ('connection-stranger','Stranger','connection-stranger@example.test','connection-other-org','owner');
        INSERT INTO org_member_policy(user_id,allowed_capabilities) VALUES
        ('connection-owner',NULL),('connection-editor',NULL),('connection-user',NULL),('connection-stranger',NULL);`);
    await pool.query('CREATE TABLE owned_memory(agent text, value text); CREATE TABLE standing_facts(user_id text, fact text)');
});
afterAll(async () => { await pool?.end(); await container?.stop(); if (root)
    rmSync(root, { recursive: true, force: true }); });
beforeEach(async () => {
    if (root)
        rmSync(root, { recursive: true, force: true });
    root = mkdtempSync(join(tmpdir(), 'keeper-definitions-'));
    [agentsDir, retiredDir, secretsDir] = ['agents', 'retired', 'secrets'].map(n => { const d = join(root, n); mkdirSync(d); return d; });
    await pool.query('DELETE FROM agent_access; DELETE FROM member_sessions; DELETE FROM agent_definitions; TRUNCATE agent_resources,agent_avatars, agent_doors, owned_memory, standing_facts');
    backup = { commit: vi.fn(async () => { }) };
    compose = { stop: vi.fn(async () => { }), create: vi.fn(async () => { }),prepareSecretChange:vi.fn(async()=>{}),secretChanged:vi.fn(async()=>{}) };
    register();
});
it('accepts a bearer declaration with no token file when its credential is staged by the same action or held in custody, and refuses it otherwise', async () => {
    const { loaded, access, sessions } = await connectionFixture();
    const bearer = { ...declaration, token: true };
    // No file, nothing in custody, nothing being staged: refused, and the keeper says why.
    await expect(connectionCall(sessions.owner, 'bookkeeper', loaded.hash, access.accessRevision, [bearer]))
        .rejects.toThrow(/needs a token but no credential is held/);
    // The same save, announcing that its credential is being staged: accepted, with no file anywhere.
    const staged: any = await runAction('outside.connections.save', { sessionToken: sessions.owner, name: 'bookkeeper', expectedDefinitionHash: loaded.hash,
        expectedAccessRevision: access.accessRevision, connections: [bearer], stagingCredentialFor: ['rates'] }, ctx());
    expect(staged.connections).toEqual([bearer]);
    expect(existsSync(join(secretsDir, outsideSecretName('bookkeeper', 'rates')))).toBe(false);
    // Announcing a different connection does not cover this one.
    await expect(runAction('outside.connections.save', { sessionToken: sessions.owner, name: 'bookkeeper', expectedDefinitionHash: staged.definitionHash,
        expectedAccessRevision: staged.accessRevision, connections: [bearer, { ...bearer, name: 'other', url: 'https://tools.example.org/other' }],
        stagingCredentialFor: ['rates'] }, ctx())).rejects.toThrow(/"other" needs a token/);
    // A credential held in custody covers every later save of the agent, with no announcement.
    await pool.query(`INSERT INTO outside_custody_accounts(account_id,owner_member_id,resource_id,connection_name,generation,candidate_revision,consent_generation,state)
        VALUES(gen_random_uuid(),'connection-owner','bookkeeper','other',1,1,1,'active'),(gen_random_uuid(),'connection-owner','bookkeeper','rates',1,1,1,'active')`);
    const held: any = await runAction('outside.connections.save', { sessionToken: sessions.owner, name: 'bookkeeper', expectedDefinitionHash: staged.definitionHash,
        expectedAccessRevision: staged.accessRevision, connections: [bearer, { ...bearer, name: 'other', url: 'https://tools.example.org/other' }] }, ctx());
    expect(held.connections).toHaveLength(2);
    // A declaration that wants no token is never held to any of this.
    const plain: any = await runAction('outside.connections.save', { sessionToken: sessions.owner, name: 'bookkeeper', expectedDefinitionHash: held.definitionHash,
        expectedAccessRevision: held.accessRevision, connections: [declaration] }, ctx());
    expect(plain.connections).toEqual([declaration]);
});
it('applies a definition without a connection that still waits for its key, says so, and never shows it as pending forever', async () => {
    const { loaded, access, sessions } = await connectionFixture();
    await recordApplied();
    const waiting = { ...declaration, name: 'half', url: 'https://tools.example.org/half', token: true };
    // Saving stays strict: with nothing held and nothing staged, the half-set-up entry is refused.
    await expect(connectionCall(sessions.owner, 'bookkeeper', loaded.hash, access.accessRevision, [declaration, waiting]))
        .rejects.toThrow(/needs a token but no credential is held/);
    const staged: any = await runAction('outside.connections.save', { sessionToken: sessions.owner, name: 'bookkeeper', expectedDefinitionHash: loaded.hash,
        expectedAccessRevision: access.accessRevision, connections: [declaration, waiting], stagingCredentialFor: ['half'] }, ctx());
    await pool.query(`INSERT INTO agent_resources(name,address,workflow_database,ownership,ownership_token,state,applied_definition,pending)
        VALUES('bookkeeper','172.18.0.25','lares_half_set_up','legacy',gen_random_uuid(),'ready',$1::jsonb,false)`, [JSON.stringify(loaded.definition)]);
    const reconcile: AnyMock = vi.fn(async (_name: string, definition: unknown) => {
        await pool.query('UPDATE agent_resources SET applied_definition=$2::jsonb WHERE name=$1', ['bookkeeper', JSON.stringify(definition)]);
        recordAppliedDefinition(join(agentsDir, 'bookkeeper'), await readDefinitionFiles(join(agentsDir, 'bookkeeper')));
        return { pending: false, reason: null, running: true, healthy: true };
    });
    Object.assign(compose, { imageState: vi.fn(async () => 'older'), liveStatus: vi.fn(async () => ({ pending: false, running: true, healthy: true })), reconcile });
    register();
    // A refresh applies everything else and reports what it left out.
    const refreshed: any = await runAction('definition.refresh-image', { name: 'bookkeeper' }, ctx(), { host: true });
    expect(refreshed).toMatchObject({ moved: true, running: true, leftOut: [{ connection: 'half', reason: 'waiting for its key' }] });
    expect((reconcile.mock.calls[0]![1] as any).outsideTools.map((t: any) => t.name)).toEqual(['rates']);
    // The saved definition still has the entry, and the connection page does not read "pending" for it.
    const read: any = await runAction('outside.connections.get', { sessionToken: sessions.owner, name: 'bookkeeper' }, ctx());
    expect(read.connections.map((t: any) => t.name)).toEqual(['rates', 'half']);
    expect(read).toMatchObject({ applicationStatus: 'applied', waitingForKey: ['half'] });
    // The same through reconcile.
    const reconciled: any = await runAction('definition.reconcile', { name: 'bookkeeper', hash: staged.definitionHash }, ctx());
    expect(reconciled.leftOut).toEqual([{ connection: 'half', reason: 'waiting for its key' }]);
    // Once the key is held, nothing is left out and the entry is part of what is applied.
    await pool.query(`INSERT INTO outside_custody_accounts(account_id,owner_member_id,resource_id,connection_name,generation,candidate_revision,consent_generation,state)
        VALUES(gen_random_uuid(),'connection-owner','bookkeeper','half',1,1,1,'active')`);
    const now: any = await runAction('outside.connections.get', { sessionToken: sessions.owner, name: 'bookkeeper' }, ctx());
    expect(now.applicationStatus).toBe('pending');
    expect(now.waitingForKey).toBeUndefined();
    const full: any = await runAction('definition.reconcile', { name: 'bookkeeper', hash: staged.definitionHash }, ctx());
    expect(full.leftOut).toBeUndefined();
    expect((reconcile.mock.calls.at(-1)![1] as any).outsideTools.map((t: any) => t.name)).toEqual(['rates', 'half']);
});
it('refuses a key saved as a tool name without echoing it into the refusal', async () => {
    const { loaded, access, sessions } = await connectionFixture();
    const pasted = 'q7Zx1Lm9Tr4Vb8Nc2Wd5Ye3Hf6Jg0Ks';
    const error: any = await connectionCall(sessions.owner, 'bookkeeper', loaded.hash, access.accessRevision,
        [{ ...declaration, tools: { allow: [pasted], read: [] } }]).then(() => undefined, e => e);
    expect(error).toBeDefined();
    expect(String(error.message)).toMatch(/looks like a key or password/);
    expect(JSON.stringify([error.message, error.findings])).not.toContain(pasted);
});
it('lets the owner and a named editor change only outside declarations, while use-only, cross-member, stale and secret-shaped requests refuse', async () => {
    const { loaded, access, sessions } = await connectionFixture();
    const original = structuredClone(loaded.definition);
    const secretValue = 'custodian-only-outside-token';
    const secretPath = join(secretsDir, outsideSecretName('bookkeeper', 'rates'));
    writeFileSync(secretPath, secretValue, { mode: 0o600 });
    const bearerDeclaration = { ...declaration, token: true };
    const first: any = await connectionCall(sessions.owner, 'bookkeeper', loaded.hash, access.accessRevision, [bearerDeclaration]);
    expect(first.connections).toEqual([bearerDeclaration]);
    const afterOwner = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } });
    expect({ ...afterOwner.definition, outsideTools: undefined }).toEqual({ ...original, outsideTools: undefined });
    expect(afterOwner.hash).toBe(first.definitionHash);
    const ownerRead = await runAction('outside.connections.get', { sessionToken: sessions.owner, name: 'bookkeeper' }, ctx());
    expect(JSON.stringify(ownerRead)).not.toContain(secretValue);

    const edited = { ...bearerDeclaration, description: 'Look up current rates' };
    const second: any = await connectionCall(sessions.editor, 'bookkeeper', first.definitionHash, first.accessRevision, [edited]);
    expect(second.connections).toEqual([edited]);
    const editorRead = await runAction('outside.connections.get', { sessionToken: sessions.editor, name: 'bookkeeper' }, ctx());
    expect(JSON.stringify(editorRead)).not.toContain(secretValue);
    await expect(connectionCall(sessions.user, 'bookkeeper', second.definitionHash, second.accessRevision, [])).rejects.toThrow();
    await expect(connectionCall(sessions.stranger, 'bookkeeper', second.definitionHash, second.accessRevision, [])).rejects.toThrow();
    await expect(connectionCall(sessions.editor, 'bookkeeper', first.definitionHash, first.accessRevision, [])).rejects.toThrow();
    await expect(connectionCall(sessions.editor, 'bookkeeper', second.definitionHash, second.accessRevision,
        [{ ...edited, credential: secretValue }])).rejects.toThrow();
    expect(readFileSync(secretPath, 'utf8')).toBe(secretValue);
    const removed: any = await connectionCall(sessions.editor, 'bookkeeper', second.definitionHash, second.accessRevision, []);
    expect(removed.connections).toEqual([]);
    const final = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } });
    expect(final.definition.outsideTools).toBeUndefined();
    expect({ ...final.definition, outsideTools: undefined }).toEqual({ ...original, outsideTools: undefined });
    expect(readFileSync(secretPath, 'utf8')).toBe(secretValue);
});
it('applies only with the current editor session and preserves the last applied declarations when reconciliation fails', async () => {
    const { loaded, access, sessions } = await connectionFixture();
    await recordApplied();
    const applied = { ...loaded.definition, outsideTools: [declaration] };
    await pool.query(`INSERT INTO agent_resources(name,address,workflow_database,ownership,ownership_token,state,applied_definition,pending)
        VALUES('bookkeeper','172.18.0.24','lares_connection_apply','legacy',gen_random_uuid(),'ready',$1::jsonb,false)`, [JSON.stringify(applied)]);
    const pendingDeclaration = { ...declaration, description: 'Updated tool description' };
    const saved: any = await connectionCall(sessions.editor, 'bookkeeper', loaded.hash, access.accessRevision, [pendingDeclaration]);
    expect(saved.applicationStatus).toBe('pending');
    expect(saved.appliedConnections).toEqual([declaration]);

    compose.reconcile = vi.fn(async (_name: string, definition: any) => {
        await pool.query('UPDATE agent_resources SET applied_definition=$2::jsonb WHERE name=$1', ['bookkeeper', JSON.stringify(definition)]);
        recordAppliedDefinition(join(agentsDir, 'bookkeeper'), await readDefinitionFiles(join(agentsDir, 'bookkeeper')));
        return { pending: false, reason: null, running: true, healthy: true };
    });
    await expect(connectionApplyCall(sessions.user, 'bookkeeper', saved.definitionHash, saved.accessRevision)).rejects.toThrow();
    await expect(connectionApplyCall(sessions.stranger, 'bookkeeper', saved.definitionHash, saved.accessRevision)).rejects.toThrow();
    const reconciled: any = await connectionApplyCall(sessions.editor, 'bookkeeper', saved.definitionHash, saved.accessRevision);
    expect(reconciled.applicationStatus).toBe('applied');
    expect(reconciled.appliedConnections).toEqual([pendingDeclaration]);
    expect(JSON.stringify(reconciled)).not.toContain('runtime activation held');

    const next: any = await connectionCall(sessions.editor, 'bookkeeper', reconciled.definitionHash, reconciled.accessRevision,
        [{ ...pendingDeclaration, description: 'Replacement pending' }]);
    compose.reconcile.mockRejectedValueOnce(new Error('untrusted runtime detail with secrets'));
    await expect(connectionApplyCall(sessions.editor, 'bookkeeper', next.definitionHash, next.accessRevision)).rejects.toThrow();
    const state: any = await runAction('outside.connections.get', { sessionToken: sessions.editor, name: 'bookkeeper' }, ctx());
    expect(state.applicationStatus).toBe('applied');
    expect(state.appliedConnections).toEqual([pendingDeclaration]);
    expect(JSON.stringify(state)).not.toContain('untrusted runtime detail');
});
it('holds the signed session and exact editor grant through connection publication', async () => {
    const { loaded, access, sessions } = await connectionFixture();
    const locker = await pool.connect();
    const grantRevoker = await pool.connect();
    const sessionRevoker = await pool.connect();
    await pool.query(`CREATE OR REPLACE FUNCTION hold_connection_publication() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(91827364,991); RETURN NEW; END $$;
      CREATE TRIGGER hold_connection_publication BEFORE UPDATE OF hash ON agent_definitions
      FOR EACH ROW EXECUTE FUNCTION hold_connection_publication();`);
    await locker.query('SELECT pg_advisory_lock(91827364,991)');
    let savePromise: Promise<unknown> | undefined;
    let grantPromise: Promise<unknown> | undefined;
    let sessionPromise: Promise<unknown> | undefined;
    try {
        savePromise = connectionCall(sessions.editor, 'bookkeeper', loaded.hash, access.accessRevision, [declaration]);
        await vi.waitFor(async () => {
            const { rows } = await pool.query(`SELECT pid FROM pg_stat_activity WHERE wait_event_type='Lock'
              AND query LIKE 'INSERT INTO agent_definitions%'`);
            expect(rows.length).toBeGreaterThan(0);
        }, { timeout: 5000 });
        await grantRevoker.query('BEGIN');
        grantPromise = grantRevoker.query(`UPDATE resource_grants SET revoked_at=clock_timestamp()
          WHERE resource_id='bookkeeper' AND principal_member_id='connection-editor' AND permission='edit'`);
        await sessionRevoker.query('BEGIN');
        sessionPromise = sessionRevoker.query(`UPDATE member_sessions SET revoked_at=clock_timestamp()
          WHERE id='connection-session-editor'`);
        await vi.waitFor(async () => {
            const { rows } = await pool.query(`SELECT query FROM pg_stat_activity WHERE wait_event_type='Lock'
              AND (query LIKE 'UPDATE resource_grants SET revoked_at=%' OR query LIKE 'UPDATE member_sessions SET revoked_at=%')`);
            expect(rows).toHaveLength(2);
        }, { timeout: 5000 });
        await locker.query('SELECT pg_advisory_unlock(91827364,991)');
        await expect(savePromise).resolves.toMatchObject({ connections: [declaration] });
        await grantPromise;
        await grantRevoker.query('COMMIT');
        await sessionPromise;
        await sessionRevoker.query('COMMIT');
        expect((await pool.query(`SELECT revoked_at IS NOT NULL AS revoked FROM resource_grants
          WHERE resource_id='bookkeeper' AND principal_member_id='connection-editor' AND permission='edit'`)).rows[0]?.revoked).toBe(true);
        expect((await pool.query(`SELECT revoked_at IS NOT NULL AS revoked FROM member_sessions
          WHERE id='connection-session-editor'`)).rows[0]?.revoked).toBe(true);
    } finally {
        await locker.query('SELECT pg_advisory_unlock(91827364,991)').catch(() => {});
        if (savePromise) await savePromise.catch(() => {});
        if (grantPromise) await grantPromise.catch(() => {});
        if (sessionPromise) await sessionPromise.catch(() => {});
        await grantRevoker.query('ROLLBACK').catch(() => {});
        await sessionRevoker.query('ROLLBACK').catch(() => {});
        await pool.query('DROP TRIGGER IF EXISTS hold_connection_publication ON agent_definitions; DROP FUNCTION IF EXISTS hold_connection_publication()');
        locker.release(); grantRevoker.release(); sessionRevoker.release();
    }
}, 30000);
it('creates, saves coherent files without changing the mounted root inode, and records hash evidence', async () => {
    await create();
    const inode = lstatSync(join(agentsDir, 'bookkeeper')).ino;
    const c = ctx();
    const result: any = await runAction('definition.save', save('bookkeeper', { duties: 'New duties' }), c);
    const loaded = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } });
    expect(loaded.dutiesMd).toBe('New duties');
    expect(loaded.hash).toBe(result.hash);
    expect(readFileSync(join(agentsDir, 'bookkeeper', 'voice.md'), 'utf8')).toBe('Dry.\n');
    expect(lstatSync(join(agentsDir, 'bookkeeper')).ino).toBe(inode);
    expect((await pool.query('SELECT hash,status FROM agent_definitions')).rows).toEqual([{ hash: loaded.hash, status: 'valid' }]);
    expect(c.audit.mock.calls.at(-1)?.[0]).toMatchObject({ outcome: 'ok', detail: JSON.stringify({ hash: loaded.hash }) });
    expect(backup.commit).toHaveBeenCalledTimes(2);
});
it('renames legacy routing settings through definition.save and leaves explicit apply pending', async () => {
    await create();
    const definition = { ...GOOD,
        schedules: { ...GOOD.schedules, 'crm-routing': { on: false } },
        delivery: { 'crm-routing': ['web', 'telegram'] },
    };
    const saved = vi.fn(async (_name: string, next: any) => {
        expect(next.schedules['track-routing']).toEqual({ on: false });
        expect(next.delivery['track-routing']).toEqual(['web', 'telegram']);
        expect(next.schedules).not.toHaveProperty('crm-routing');
        expect(next.delivery).not.toHaveProperty('crm-routing');
        return { pending: true, reason: 'Apply connection changes (restarts agent)' };
    });
    Object.assign(compose, { saved });
    register();
    const result: any = await runAction('definition.save', save('bookkeeper', { definition }), ctx());
    const loaded = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } });
    expect(loaded.definition.schedules['track-routing']).toEqual({ on: false });
    expect(loaded.definition.schedules).not.toHaveProperty('crm-routing');
    expect(loaded.definition.delivery?.['track-routing']).toEqual(['web', 'telegram']);
    expect(loaded.definition.delivery).not.toHaveProperty('crm-routing');
    expect(result.runtime).toMatchObject({ pending: true });
    expect(saved).toHaveBeenCalledTimes(1);
    expect(backup.commit).toHaveBeenCalledTimes(2);
});
it('restores the complete previous definition when Apply startup fails, then requires a new save to retry', async () => {
    await create();
    const path = join(agentsDir, 'bookkeeper');
    await recordApplied();
    const previous = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: path } });
    const oldPointer = readFileSync(join(path, '.applied-generation'), 'utf8');
    const incarnation = '00000000-0000-4000-8000-000000000001';
    await pool.query(`INSERT INTO agent_resources(name,address,workflow_database,ownership,ownership_token,runtime_control_token,state,applied_definition,pending)
      VALUES('bookkeeper','192.0.2.2','workflow_test','owned',$1,$1,'ready',$2::jsonb,false)`, [incarnation, JSON.stringify(previous.definition)]);
    Object.assign(compose, { liveStatus: vi.fn(async () => ({ pending: false, running: true, healthy: true })) });
    let calls = 0;
    Object.assign(compose, { reconcile: vi.fn(async (_name: string, definition: any) => {
        calls++;
        if (calls === 1) {
            await pool.query('UPDATE agent_resources SET applied_definition=$2::jsonb,pending=true WHERE name=$1', ['bookkeeper', JSON.stringify(definition)]);
            throw new Error('injected startup failure');
        }
        recordAppliedDefinition(path, await readDefinitionFiles(path));
        return { pending: false, running: true, healthy: true };
    }) });
    register();
    const stale: any = await runAction('definition.save', save('bookkeeper', { definition: { ...GOOD, description: 'older candidate' }, duties: 'Older duties.\n', voice: 'Older voice.\n' }), ctx());
    const candidate: any = await runAction('definition.save', save('bookkeeper', { definition: { ...GOOD, description: 'candidate' }, duties: 'Candidate duties.\n', voice: 'Candidate voice.\n' }), ctx());
    expect(readFileSync(join(path, '.apply-rollback'), 'utf8')).toBe(oldPointer);
    await expect(runAction('definition.reconcile', { name: 'bookkeeper', hash: stale.hash }, ctx())).rejects.toThrow('changed');
    expect(compose.reconcile).not.toHaveBeenCalled();
    const log = await keeperLog(() => expectApplyFailure(c => runAction('definition.reconcile', { name: 'bookkeeper', hash: candidate.hash }, c), 'previous-running',
        'Apply failed. The agent is back on the last definition that had taken effect; the changes that were waiting for Apply were undone. Save them again before retrying.', 'injected startup failure'));
    // Running before, running after, and the failure is reported: the keeper's log has the real cause under the reference.
    expect(log.under(log.result)).toEqual([expect.stringMatching(/^keeper: definition\.reconcile failed \(previous-running\) for agent bookkeeper, reference \S+, \d+ ms; cause: Error "injected startup failure"$/)]);
    expect(compose.reconcile).toHaveBeenCalledTimes(2);
    expect(compose.reconcile!.mock.calls[1]![1]).toEqual(previous.definition);
    await expect(compose.reconcile!.mock.results[1]!.value).resolves.toMatchObject({ running: true, healthy: true });
    const restored = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: path } });
    expect(readlinkSync(join(path, '.current'))).toBe(oldPointer);
    expect(restored).toMatchObject({ definition: previous.definition, dutiesMd: previous.dutiesMd, voiceMd: previous.voiceMd });
    expect((await pool.query("SELECT definition,duties,voice,hash,status FROM agent_definitions WHERE name='bookkeeper'")).rows[0]).toMatchObject({ definition: previous.definition, duties: previous.dutiesMd, voice: previous.voiceMd, hash: previous.hash, status: 'valid' });
    expect((await pool.query("SELECT applied_definition,pending,pending_reason FROM agent_resources WHERE name='bookkeeper'")).rows[0]).toMatchObject({ applied_definition: previous.definition, pending: false, pending_reason: null });
    expect(calls).toBe(2);
    expect((await pool.query("SELECT count(*)::int AS count FROM agent_definitions WHERE name='bookkeeper' AND hash=$1", [candidate.hash])).rows[0].count).toBe(0);
});
it('keeps the new definition after a successful Apply and clears its rollback marker', async () => {
    await create();
    const path = join(agentsDir, 'bookkeeper');
    await recordApplied();
    const previous = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: path } });
    unlinkSync(join(path, '.current'));
    for (const [file, content] of Object.entries({ 'agent.json': JSON.stringify(previous.definition, null, 2) + '\n', 'duties.md': previous.dutiesMd, 'voice.md': previous.voiceMd })) {
        unlinkSync(join(path, file));
        writeFileSync(join(path, file), content);
    }
    const incarnation = '00000000-0000-4000-8000-000000000004';
    await pool.query(`INSERT INTO agent_resources(name,address,workflow_database,ownership,ownership_token,runtime_control_token,state,applied_definition,pending)
      VALUES('bookkeeper','192.0.2.2','workflow_test','owned',$1,$1,'ready',$2::jsonb,false)`, [incarnation, JSON.stringify(previous.definition)]);
    Object.assign(compose, { liveStatus: vi.fn(async () => ({ pending: false, running: true, healthy: true })), reconcile: vi.fn(async () => { recordAppliedDefinition(path, await readDefinitionFiles(path)); return { pending: false, running: true, healthy: true }; }) });
    register();
    const saved: any = await runAction('definition.save', save('bookkeeper', { definition: { ...GOOD, description: 'candidate' } }), ctx());
    expect(existsSync(join(path, '.apply-rollback'))).toBe(true);
    await expect(runAction('definition.reconcile', { name: 'bookkeeper', hash: saved.hash }, ctx())).resolves.toMatchObject({ running: true });
    expect(existsSync(join(path, '.apply-rollback'))).toBe(false);
    expect((await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: path } })).definition.description).toBe('candidate');
});
it('moves a running agent onto this release\'s image only when it runs an older one, from the host only', async () => {
    await create();
    await recordApplied();
    let state = 'older';
    const reconcile: AnyMock = vi.fn(async (_name: string, _definition: unknown) => ({ pending: false, reason: null, running: true, healthy: true }));
    Object.assign(compose, { imageState: vi.fn(async () => state), liveStatus: vi.fn(async () => ({ pending: false, running: true, healthy: true })), reconcile });
    register();
    const refresh = (host = true) => runAction('definition.refresh-image', { name: 'bookkeeper' }, ctx(), { host });
    await expect(refresh(false)).rejects.toThrow(/host command/);
    expect(reconcile).not.toHaveBeenCalled();
    await expect(refresh()).resolves.toMatchObject({ moved: true, running: true, healthy: true });
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(reconcile.mock.calls[0]![1]).toMatchObject({ name: 'bookkeeper', role });
    for (const [found, reason] of [['current', /already/], ['stopped', /not running/], ['pending', /changes waiting/], ['unknown', /cannot tell/]] as const) {
        state = found;
        await expect(refresh()).resolves.toMatchObject({ moved: false, reason: expect.stringMatching(reason) });
    }
    expect(reconcile).toHaveBeenCalledTimes(1);
});
it('replaces an interrupted stale rollback marker with the latest recorded applied generation on the next save', async () => {
    await create();
    const path = join(agentsDir, 'bookkeeper');
    await recordApplied();
    await runAction('definition.save', save('bookkeeper', { definition: { ...GOOD, description: 'started candidate' } }), ctx());
    const staleRollback = readFileSync(join(path, '.apply-rollback'), 'utf8');
    recordAppliedDefinition(path, await readDefinitionFiles(path));
    const applied = readFileSync(join(path, '.applied-generation'), 'utf8');
    expect(applied).not.toBe(staleRollback);
    await runAction('definition.save', save('bookkeeper', { definition: { ...GOOD, description: 'next candidate' } }), ctx());
    expect(readFileSync(join(path, '.apply-rollback'), 'utf8')).toBe(applied);
});
it('refuses Apply before stopping when the previous runtime baseline was not verified', async () => {
    await create();
    unlinkSync(join(agentsDir, 'bookkeeper', '.first-activation'));
    const incarnation = '00000000-0000-4000-8000-000000000002';
    await pool.query(`INSERT INTO agent_resources(name,address,workflow_database,ownership,ownership_token,runtime_control_token,state,applied_definition,pending)
      VALUES('bookkeeper','192.0.2.2','workflow_test','owned',$1,$1,'ready',$2::jsonb,false)`, [incarnation, JSON.stringify(GOOD)]);
    Object.assign(compose, { liveStatus: vi.fn(async () => ({ pending: false, running: false, healthy: null })), reconcile: vi.fn(async () => ({ pending: false })) });
    register();
    const candidate: any = await runAction('definition.save', save('bookkeeper', { definition: { ...GOOD, description: 'candidate' } }), ctx());
    Object.assign(compose, { liveStatus: vi.fn(async () => ({ pending: false, running: true, healthy: true })) });
    await expect(runAction('definition.reconcile', { name: 'bookkeeper', hash: candidate.hash }, ctx())).rejects.toThrow('previous applied definition cannot be verified');
    expect(compose.reconcile).not.toHaveBeenCalled();
});
it('allows a new definition explicitly held before its first runtime start without treating a legacy hold as new', async () => {
    await create();
    const path = join(agentsDir, 'bookkeeper');
    Object.assign(compose, {
        liveStatus: vi.fn(async () => ({ pending: true, reason: 'Native budget activation required', running: false, healthy: null })),
        reconcile: vi.fn(async () => ({ pending: true, reason: 'Native budget activation required', running: false, healthy: null })),
    });
    register();
    const saved: any = await runAction('definition.save', save('bookkeeper', { definition: { ...GOOD, description: 'first held candidate' } }), ctx());
    await expect(runAction('definition.reconcile', { name: 'bookkeeper', hash: saved.hash }, ctx())).resolves.toMatchObject({ running: false, healthy: null });
    expect(existsSync(join(path, '.first-activation'))).toBe(true);
    expect(existsSync(join(path, '.apply-rollback'))).toBe(false);
    unlinkSync(join(path, '.first-activation'));
    const legacy: any = await runAction('definition.save', save('bookkeeper', { definition: { ...GOOD, description: 'legacy held candidate' } }), ctx());
    await expect(runAction('definition.reconcile', { name: 'bookkeeper', hash: legacy.hash }, ctx())).rejects.toThrow('previous applied definition cannot be verified');
});
it('starts a new definition after native activation, and again after a first start that failed', async () => {
    await create();
    const path = join(agentsDir, 'bookkeeper');
    let health = false;
    const reconcile = vi.fn(async () => ({ pending: false, reason: null, running: true, healthy: health }));
    Object.assign(compose, {
        // Activated: no longer held, and never started.
        liveStatus: vi.fn(async () => ({ pending: false, reason: null, running: false, healthy: null })),
        reconcile,
    });
    register();
    const saved: any = await runAction('definition.save', save('bookkeeper', { definition: { ...GOOD, description: 'first candidate' } }), ctx());
    await expectApplyFailure(c => runAction('definition.reconcile', { name: 'bookkeeper', hash: saved.hash }, c), 'recovery-required',
        'Apply failed and no verified previous full definition is available; runtime recovery is required.', 'Runtime did not start healthy');
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect((await pool.query("SELECT pending,pending_reason FROM agent_resources WHERE name='bookkeeper'")).rows).toEqual([]);
    expect(existsSync(join(path, '.first-activation'))).toBe(true);
    health = true;
    await expect(runAction('definition.reconcile', { name: 'bookkeeper', hash: saved.hash }, ctx())).resolves.toMatchObject({ running: true, healthy: true });
    expect(reconcile).toHaveBeenCalledTimes(2);
});
it('does not start a new definition when it cannot tell whether a runtime is there', async () => {
    await create();
    const reconcile = vi.fn();
    Object.assign(compose, { liveStatus: vi.fn(async () => ({ pending: false, reason: null, running: null, healthy: null })), reconcile });
    register();
    const saved: any = await runAction('definition.save', save('bookkeeper', { definition: { ...GOOD, description: 'unknown runtime' } }), ctx());
    await expect(runAction('definition.reconcile', { name: 'bookkeeper', hash: saved.hash }, ctx())).rejects.toThrow('previous complete applied definition is unknown');
    expect(reconcile).not.toHaveBeenCalled();
});
it('marks recovery required when current authority blocks restoration after candidate startup fails', async () => {
    await create();
    const path = join(agentsDir, 'bookkeeper');
    await recordApplied();
    const previous = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: path } });
    const incarnation = '00000000-0000-4000-8000-000000000003';
    await pool.query(`INSERT INTO agent_resources(name,address,workflow_database,ownership,ownership_token,runtime_control_token,state,applied_definition,pending)
      VALUES('bookkeeper','192.0.2.2','workflow_test','owned',$1,$1,'ready',$2::jsonb,false)`, [incarnation, JSON.stringify(previous.definition)]);
    let authorityActive = true, starts = 0;
    Object.assign(compose, { liveStatus: vi.fn(async () => ({ pending: false, running: true, healthy: true })), reconcile: vi.fn(async () => {
        if (!authorityActive) throw new KeeperRefusedError('Native budget activation required');
        starts++;
        authorityActive = false;
        throw new Error('injected candidate startup failure');
    }) });
    register();
    const candidate: any = await runAction('definition.save', save('bookkeeper', { definition: { ...GOOD, description: 'candidate' } }), ctx());
    const log = await keeperLog(() => expectApplyFailure(c => runAction('definition.reconcile', { name: 'bookkeeper', hash: candidate.hash }, c), 'restored-stopped',
        'Apply failed. The previous saved definition was restored, but runtime recovery failed; explicit recovery is required.', 'injected candidate startup failure'));
    // Both failures are in the keeper's log: why Apply failed, and why the previous definition could not be started again.
    expect(log.under(log.result)).toEqual([expect.stringMatching(/^keeper: definition\.reconcile failed \(restored-stopped\) for agent bookkeeper, reference \S+, \d+ ms; cause: AggregateError "apply and rollback both failed" \[Error "injected candidate startup failure"; KeeperRefusedError "Native budget activation required"\]$/)]);
    const restored = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: path } });
    expect(restored).toMatchObject({ definition: previous.definition, dutiesMd: previous.dutiesMd, voiceMd: previous.voiceMd });
    expect((await pool.query("SELECT definition,hash,status FROM agent_definitions WHERE name='bookkeeper'")).rows[0]).toMatchObject({ definition: previous.definition, hash: previous.hash, status: 'valid' });
    expect((await pool.query("SELECT applied_definition,pending,pending_reason FROM agent_resources WHERE name='bookkeeper'")).rows[0]).toMatchObject({ applied_definition: previous.definition, pending: true, pending_reason: 'Apply failed; previous definition restored but runtime recovery failed' });
    expect(starts).toBe(1);
});
it('logs why a published save could not reconcile the runtime, under the reference, and tells the caller and the audit nothing new', async () => {
    await create();
    Object.assign(compose, { saved: vi.fn(async () => { throw Object.assign(new Error('injected saved failure'), { code: 'ESAVED' }); }) });
    register();
    const c = ctx();
    const log = await keeperLog(async () => { try { await runAction('definition.save', save('bookkeeper', { duties: 'New duties' }), c); } catch (error) { return error; } throw new Error('expected a rejection'); });
    // Unchanged for the caller: the fixed text and the reference, never the reason.
    expect(log.result).toBeInstanceOf(KeeperUnknownFailureError);
    const records = c.audit.mock.calls.map(([record]) => record as { operationId?: string; outcome: string; detail?: string });
    const reference = records[0]!.operationId!;
    expect(log.result).toMatchObject({ message: 'keeper: action failed', reference });
    expect((log.result as Error).cause).toBeUndefined();
    expect(readFileSync(join(agentsDir, 'bookkeeper', 'duties.md'), 'utf8')).toBe('New duties');
    expect(log.under(reference)).toEqual([expect.stringMatching(/^keeper: definition\.save outcome unknown for agent bookkeeper, reference \S+, \d+ ms; cause: Error "Definition published; runtime reconciliation failed\. Inspect pending resources\.", caused by Error ESAVED "injected saved failure"$/)]);
    expect(records.at(-1)).toMatchObject({ operationId: reference, outcome: 'failed', detail: 'action failed' });
    expect(JSON.stringify([log.result, records])).not.toContain('injected saved failure');
});
it('treats an Apply that came back held by the budget guard as failed, restores the previous definition and logs the hold', async () => {
    await create();
    const path = join(agentsDir, 'bookkeeper');
    await recordApplied();
    const previous = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: path } });
    const incarnation = '00000000-0000-4000-8000-000000000005';
    await pool.query(`INSERT INTO agent_resources(name,address,workflow_database,ownership,ownership_token,runtime_control_token,state,applied_definition,pending)
      VALUES('bookkeeper','192.0.2.2','workflow_test','owned',$1,$1,'ready',$2::jsonb,false)`, [incarnation, JSON.stringify(previous.definition)]);
    let calls = 0;
    Object.assign(compose, { liveStatus: vi.fn(async () => ({ pending: false, running: true, healthy: true })), reconcile: vi.fn(async (_name: string, _definition: unknown) => {
        calls++;
        if (calls === 1) return { pending: false, reason: 'Native budget activation required', running: false, healthy: null };
        recordAppliedDefinition(path, await readDefinitionFiles(path));
        return { pending: false, reason: null, running: true, healthy: true };
    }) });
    register();
    const candidate: any = await runAction('definition.save', save('bookkeeper', { definition: { ...GOOD, description: 'held candidate' }, duties: 'Held duties.\n' }), ctx());
    const log = await keeperLog(() => expectApplyFailure(c => runAction('definition.reconcile', { name: 'bookkeeper', hash: candidate.hash }, c), 'previous-running',
        'Apply failed. The agent is back on the last definition that had taken effect; the changes that were waiting for Apply were undone. Save them again before retrying.', 'Runtime held'));
    expect(log.under(log.result)).toEqual([expect.stringMatching(/^keeper: definition\.reconcile failed \(previous-running\) for agent bookkeeper, reference \S+, \d+ ms; cause: Error "Runtime held: native budget activation required"$/)]);
    expect(calls).toBe(2);
    expect(compose.reconcile!.mock.calls[1]![1]).toEqual(previous.definition);
    expect(await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: path } })).toMatchObject({ definition: previous.definition, dutiesMd: previous.dutiesMd });
    expect((await pool.query("SELECT applied_definition,pending,pending_reason FROM agent_resources WHERE name='bookkeeper'")).rows[0]).toMatchObject({ applied_definition: previous.definition, pending: false, pending_reason: null });
});
it('refuses conflicting old and new routing keys without publishing or backing up', async () => {
    await create();
    const before = readFileSync(join(agentsDir, 'bookkeeper', 'agent.json'), 'utf8');
    const definition = { ...GOOD, schedules: { ...GOOD.schedules, 'crm-routing': { on: false }, 'track-routing': { on: true } } };
    await expect(runAction('definition.save', save('bookkeeper', { definition }), ctx())).rejects.toThrow('both schedules.crm-routing and schedules.track-routing');
    expect(readFileSync(join(agentsDir, 'bookkeeper', 'agent.json'), 'utf8')).toBe(before);
    expect(backup.commit).toHaveBeenCalledTimes(1);
});
it('refuses all findings before writes, enforces matching slug, and save cannot bypass creation', async () => {
    await expect(runAction('definition.save', save(), ctx())).rejects.toThrow('create');
    await expect(create('bookkeeper', { definition: { ...GOOD, model: 'raw', doors: [{ kind: 'telegram', enabled: true }] } })).rejects.toThrow(/model-alias[\s\S]*door-secret/);
    expect(existsSync(join(agentsDir, 'bookkeeper'))).toBe(false);
    expect(backup.commit).not.toHaveBeenCalled();
    for (const name of ['../escape', 'Book Keeper', 'a/b', ''])
        await expect(create(name)).rejects.toThrow();
    await expect(create('other', { definition: GOOD })).rejects.toThrow('name');
    await expect(create('bookkeeper', { definition: { ...GOOD, duties: '../secret' } })).rejects.toThrow('duties');
    await expect(create('bookkeeper', { definition: { ...GOOD, doors: [{ kind: 'telegram', enabled: false }] } })).resolves.toBeTruthy();
});
it('keeps the name of the Notion sync service for itself', async () => {
    await expect(create('notion-sync')).rejects.toThrow(/name of the Notion sync service/);
    expect(existsSync(join(agentsDir, 'notion-sync'))).toBe(false);
});
it('serializes ceiling races across separate registration instances and refuses host overrides', async () => {
    register(1);
    const first = create('first');
    register(1);
    const second = create('second');
    const outcomes = await Promise.allSettled([first, second]);
    expect(outcomes.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(readdirSync(agentsDir).filter(n => !n.startsWith('.'))).toHaveLength(1);
    await expect(runAction('definition.create', { ...save('third'), startingPoint: role }, ctx(), { host: true })).rejects.toThrow("this box's agent limit is 1; the installation owner can raise it in Settings → Advanced → Models and keys after reviewing the RAM estimate, or retire an agent");
    await expect(runAction('definition.create', { ...save('third'), startingPoint: role, force: true }, ctx())).rejects.toThrow();
});
it('retirement preserves seeded owned/shared rows; deletion removes only owned memory with confirmation', async () => {
    await create();
    compose.ownedSecrets=vi.fn(()=>['bookkeeper-gateway-key']);
    writeFileSync(join(secretsDir,'bookkeeper-gateway-key'),'sk-test-agent-key-only');
    await pool.query("INSERT INTO owned_memory VALUES ('bookkeeper','mine'),('another','theirs'); INSERT INTO standing_facts VALUES ('owner','shared')");
    const keyRevision = '44444444-4444-4444-8444-444444444444';
    new ProviderKeyFiles(secretsDir, { uid: process.getuid!(), gid: process.getgid!() }).publish(keyRevision, 'sk-test-agent-provider-key');
    await pool.query("INSERT INTO agent_provider_keys(agent,revision,state,set_by) VALUES('bookkeeper',$1,'active','host')", [keyRevision]);
    await runAction('definition.retire', { name: 'bookkeeper' }, ctx());
    // Retiring keeps the agent's provider key, inert; only deleting the agent removes it.
    expect(existsSync(join(secretsDir, 'gateway-provider-keys', keyRevision))).toBe(true);
    expect((await pool.query('SELECT revision FROM agent_provider_keys')).rows).toEqual([{ revision: keyRevision }]);
    expect(compose.stop).toHaveBeenCalledWith('bookkeeper');
    expect(existsSync(join(agentsDir, 'bookkeeper'))).toBe(false);
    expect((await pool.query('SELECT * FROM owned_memory ORDER BY agent')).rows).toEqual([{ agent: 'another', value: 'theirs' }, { agent: 'bookkeeper', value: 'mine' }]);
    const row = (await pool.query('SELECT status,retired_folder FROM agent_definitions')).rows[0];
    expect(row.status).toBe('retired');
    expect(existsSync(join(retiredDir, row.retired_folder))).toBe(true);
    await expect(runAction('definition.delete', { name: 'bookkeeper' }, ctx())).rejects.toThrow();
    register(2, false);
    await expect(runAction('definition.delete', { name: 'bookkeeper', confirm: true }, ctx())).rejects.toThrow('ownership');
    expect(existsSync(join(retiredDir, row.retired_folder))).toBe(true);
    register();
    await runAction('definition.delete', { name: 'bookkeeper', confirm: true }, ctx());
    expect((await pool.query('SELECT * FROM owned_memory')).rows).toEqual([{ agent: 'another', value: 'theirs' }]);
    expect((await pool.query('SELECT * FROM standing_facts')).rows).toEqual([{ user_id: 'owner', fact: 'shared' }]);
    expect(existsSync(join(retiredDir, row.retired_folder))).toBe(false);
    expect(existsSync(join(secretsDir,'bookkeeper-gateway-key'))).toBe(false);
    expect(existsSync(join(secretsDir, 'gateway-provider-keys', keyRevision))).toBe(false);
    expect((await pool.query('SELECT * FROM agent_provider_keys')).rows).toEqual([]);
    await create();
    await runAction('definition.retire', { name: 'bookkeeper' }, ctx());
    expect((await pool.query('SELECT retired_folder FROM agent_definitions')).rows[0].retired_folder).not.toBe(row.retired_folder);
});
it('deleting an agent switches off its spending keys for that incarnation first, and says when the gateway is still pending', async () => {
    await create();
    const incarnation = '55555555-5555-4555-8555-555555555555';
    await pool.query(`INSERT INTO agent_resources(name,address,workflow_database,ownership,ownership_token,runtime_control_token,state,pending)
        VALUES('bookkeeper','172.18.0.26','lares_retire_keys','owned',$1,$1,'ready',false)`, [incarnation]);
    await pool.query("INSERT INTO owned_memory VALUES ('bookkeeper','mine')");
    await runAction('definition.retire', { name: 'bookkeeper' }, ctx());
    const seen: string[] = [];
    const retire: AnyMock = vi.fn(async () => {
        seen.push(`memory:${(await pool.query("SELECT 1 FROM owned_memory WHERE agent='bookkeeper'")).rows.length}`);
        return { revoked: 2, gateway: { status: 'pending', remaining: 2 } };
    });
    register(2, true, { retire });
    const result: any = await runAction('definition.delete', { name: 'bookkeeper', confirm: true }, ctx());
    expect(retire).toHaveBeenCalledExactlyOnceWith('bookkeeper', incarnation);
    expect(seen).toEqual(['memory:1']);
    expect(result).toMatchObject({ name: 'bookkeeper', deleted: true });
    expect(result.spendingKeys).toMatch(/2 spending key\(s\) switched off; 2 gateway clean-up item\(s\) still pending/);
    expect((await pool.query("SELECT 1 FROM agent_definitions WHERE name='bookkeeper'")).rows).toEqual([]);
    // The ledger cannot be written: the delete is refused and nothing is removed.
    await create();
    await pool.query(`INSERT INTO agent_resources(name,address,workflow_database,ownership,ownership_token,runtime_control_token,state,pending)
        VALUES('bookkeeper','172.18.0.26','lares_retire_keys','owned',$1,$1,'ready',false) ON CONFLICT (name) DO NOTHING`, [incarnation]);
    await pool.query("INSERT INTO owned_memory VALUES ('bookkeeper','mine')");
    await runAction('definition.retire', { name: 'bookkeeper' }, ctx());
    register(2, true, { retire: vi.fn(async () => { throw new Error('ledger unavailable'); }) });
    await expect(runAction('definition.delete', { name: 'bookkeeper', confirm: true }, ctx())).rejects.toThrow('spending keys could not be switched off');
    expect((await pool.query("SELECT 1 FROM owned_memory WHERE agent='bookkeeper'")).rows).toHaveLength(1);
    expect((await pool.query("SELECT status FROM agent_definitions WHERE name='bookkeeper'")).rows).toEqual([{ status: 'retired' }]);
    // A plain refusal from the key store (a key replacement under way) is passed on in its own words, and nothing is removed.
    register(2, true, { retire: vi.fn(async () => { throw new KeeperRefusedError(REPLACEMENT_UNDER_WAY); }) });
    await expect(runAction('definition.delete', { name: 'bookkeeper', confirm: true }, ctx())).rejects.toThrow(`The agent was not deleted. ${REPLACEMENT_UNDER_WAY}`);
    expect((await pool.query("SELECT 1 FROM owned_memory WHERE agent='bookkeeper'")).rows).toHaveLength(1);
    expect((await pool.query("SELECT status FROM agent_definitions WHERE name='bookkeeper'")).rows).toEqual([{ status: 'retired' }]);
});
it('switches off spending keys on delete even when runtime control was cleared', async () => {
    await create();
    const incarnation = '66666666-6666-4666-8666-666666666666';
    await pool.query(`INSERT INTO agent_resources(name,address,workflow_database,ownership,ownership_token,runtime_control_token,state,pending)
        VALUES('bookkeeper','172.18.0.27','lares_retire_cleared','owned',$1,NULL,'ready',false)`, [incarnation]);
    await runAction('definition.retire', { name: 'bookkeeper' }, ctx());
    const retire: AnyMock = vi.fn(async () => ({ revoked: 1, gateway: { status: 'complete' } }));
    register(2, true, { retire });
    await runAction('definition.delete', { name: 'bookkeeper', confirm: true }, ctx());
    expect(retire).toHaveBeenCalledExactlyOnceWith('bookkeeper', incarnation);
});
it('creates, saves and retires locally when optional Git backup is disabled', async () => {
    backup.commit.mockResolvedValue('disabled');
    const disabled={ok:false,status:'disabled',message:'Git backup is not enabled.'};
    expect(await create()).toMatchObject({backup:disabled});
    expect(compose.create).toHaveBeenCalled();
    expect(await runAction('definition.save',save('bookkeeper',{duties:'Local edit'}),ctx())).toMatchObject({backup:disabled});
    expect(readFileSync(join(agentsDir,'bookkeeper','duties.md'),'utf8')).toBe('Local edit');
    expect(await runAction('definition.retire',{name:'bookkeeper'},ctx())).toMatchObject({status:'retired',backup:disabled});
    const row=(await pool.query('SELECT retired_folder FROM agent_definitions')).rows[0];
    expect(readFileSync(join(retiredDir,row.retired_folder,'duties.md'),'utf8')).toBe('Local edit');
});
it('keeps a successful save if backup fails, and scrubs connected secrets', async () => {
    backup.commit.mockRejectedValueOnce(new Error('remote failure'));
    expect(await create()).toMatchObject({ backup: { ok: false, status: 'failed' } });
    const c = ctx();
    await runAction('door.connect', { name: 'bookkeeper', kind: 'slack', secret: 'xoxb-test', signingSecret:'a'.repeat(32) }, c);
    const file = join(secretsDir, 'bookkeeper-slack-token');
    expect(readFileSync(file, 'utf8')).toBe('xoxb-test');
    expect(readFileSync(join(secretsDir,'bookkeeper-slack-signing-secret'),'utf8')).toBe('a'.repeat(32));
    expect(lstatSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(c.audit.mock.calls)).not.toContain('xoxb-test');
    expect((await pool.query('SELECT secret_set_at FROM agent_doors')).rows[0].secret_set_at).toBeTruthy();
});
it('refuses symlinks before publication or credential writes', async () => {
    symlinkSync(retiredDir, join(agentsDir, 'bookkeeper'));
    await expect(create()).rejects.toThrow();
    expect(readdirSync(retiredDir)).toEqual([]);
    rmSync(join(agentsDir, 'bookkeeper'), { recursive: true });
    await create();
    const target = join(root, 'untouched');
    writeFileSync(target, 'original');
    symlinkSync(target, join(secretsDir, 'bookkeeper-telegram-token'));
    await expect(runAction('door.connect', { name: 'bookkeeper', kind: 'telegram', secret: 'secret' }, ctx())).rejects.toThrow();
    expect(readFileSync(target, 'utf8')).toBe('original');
});
it('refuses zero/unmeasured capacity and missing lifecycle provisioning before any files or backup', async () => {
    for (const ceiling of [0, NaN]) {
        register(ceiling);
        await expect(create()).rejects.toThrow();
        expect(readdirSync(agentsDir)).toEqual([]);
    }
    register();
    delete (compose as {
        create?: unknown;
    }).create;
    await expect(create()).rejects.toThrow('lifecycle provisioning');
    expect(readdirSync(agentsDir)).toEqual([]);
    expect(backup.commit).not.toHaveBeenCalled();
});
it('get returns the live runtime fields and list stays on the cheap status', async () => {
    await create();
    const live = vi.fn(async () => ({ pending: false, reason: null, running: true, healthy: false }));
    const cheap = vi.fn(async () => ({ pending: false, reason: null }));
    Object.assign(compose, { liveStatus: live, status: cheap });
    expect(await runAction('definition.get', { name: 'bookkeeper' }, ctx())).toMatchObject({ runtime: { running: true, healthy: false } });
    expect(live).toHaveBeenCalledWith('bookkeeper');
    cheap.mockClear(); live.mockClear();
    const listed: any = await runAction('definition.list', {}, ctx());
    expect(listed[0].runtime).toEqual({ pending: false, reason: null });
    expect(live).not.toHaveBeenCalled();
    delete (compose as { liveStatus?: unknown }).liveStatus;
});
it('lists active and retired folders and reads a valid atomic hand edit through get', async () => {
    await create();
    const path = join(agentsDir, 'bookkeeper', 'voice.md');
    rmSync(path);
    writeFileSync(path, 'Atomic edit');
    expect(await runAction('definition.get', { name: 'bookkeeper' }, ctx())).toMatchObject({ voice: 'Atomic edit' });
    const listed: any = await runAction('definition.list', {}, ctx());
    expect(listed[0]).toMatchObject({ name: 'bookkeeper', status: 'valid' });
    await runAction('definition.retire', { name: 'bookkeeper' }, ctx());
    expect((await runAction('definition.list', {}, ctx()) as any[])[0].status).toBe('retired');
    await expect(create()).rejects.toThrow('already exists');
});
it('enforces capacity across two independent keeper processes sharing the database', async () => {
    register(1);
    const {execFile} = await import('node:child_process');
    const {promisify} = await import('node:util');
    const execute = promisify(execFile);
    const module = new URL('../lib/definitions.ts', import.meta.url).href;
    const actions = new URL('../lib/actions.ts', import.meta.url).href;
    const run = (name: string) => {
        const script = `import {Pool} from 'pg';import {registerDefinitionActions} from ${JSON.stringify(module)};import {runAction} from ${JSON.stringify(actions)};
          const pool=new Pool({connectionString:process.env.TEST_DATABASE_URL,application_name:'keeper-capacity-test'});
          registerDefinitionActions({pool,agentsDir:${JSON.stringify(agentsDir)},retiredDir:${JSON.stringify(retiredDir)},secretsDir:${JSON.stringify(secretsDir)},ceiling:async()=>1,
          compose:{stop:async()=>{},create:async()=>{}},backup:{commit:async()=>{}},roleInfo:()=>(${JSON.stringify({roleMd:readFileSync(join(repo,'packages/agent-kit/templates/creative/role.md'),'utf8'),deployedTools:deployedToolsFor(join(repo,'services/creative'))})})});
          try{await runAction('definition.create',${JSON.stringify({...save(name),startingPoint:role})},{actor:'test',audit:async()=>{}});console.log('created');}
          catch{console.log('refused');}finally{await pool.end();}`;
        return execute(process.execPath, ['--import','tsx','--input-type=module','-e',script], {env:{...process.env,TEST_DATABASE_URL:container.getConnectionUri()},timeout:10000});
    };
    const blocker = await pool.connect();
    await blocker.query('SELECT pg_advisory_lock(1279349317,12)');
    const children = [run('first'),run('second')];
    let waiting = 0;
    try {
        const deadline=Date.now()+5000;
        while(Date.now()<deadline){
            waiting=(await pool.query("SELECT count(*)::int n FROM pg_stat_activity WHERE application_name='keeper-capacity-test' AND wait_event='advisory'")).rows[0].n;
            if(waiting===2)break;await new Promise(r=>setTimeout(r,25));
        }
    }finally{await blocker.query('SELECT pg_advisory_unlock(1279349317,12)');blocker.release();}
    const results=await Promise.all(children);
    expect(waiting).toBe(2);
    // The last line: a create that waited two seconds or more for the lock also writes its own slow-action line.
    expect(results.map(r=>r.stdout.trim().split('\n').at(-1)).sort()).toEqual(['created','refused']);
    expect(readdirSync(agentsDir).filter(n=>!n.startsWith('.'))).toHaveLength(1);
},15000);
it('reports unconfigured capacity distinctly from zero without blocking existing saves', async () => {
 register(); await create();
 register(NaN);
 expect(await runAction('definition.capacity',{},ctx())).toEqual({ceiling:null,activeCount:1,approved:false,creationAvailable:false,serverMemoryBytes:null,suggestedMax:null,canChange:false});
 await expect(runAction('definition.save',save(),ctx())).resolves.toBeTruthy();
 register(0);
 expect(await runAction('definition.capacity',{},ctx())).toEqual({ceiling:0,activeCount:1,approved:true,creationAvailable:false,serverMemoryBytes:null,suggestedMax:null,canChange:false});
});
it('rejects stale reconciliation hashes before lifecycle side effects',async()=>{
 await create(); await recordApplied(); const reconcile=vi.fn(async()=>({pending:false}));Object.assign(compose,{reconcile});register();
 await expect(runAction('definition.reconcile',{name:'bookkeeper',hash:'0'.repeat(64)},ctx())).rejects.toThrow('changed');expect(reconcile).not.toHaveBeenCalled();
 const loaded=await loadDefinition({serviceDir:'unused',env:{LARES_DEFINITION_DIR:join(agentsDir,'bookkeeper')}});
 await expect(runAction('definition.reconcile',{name:'bookkeeper',hash:loaded.hash},ctx())).resolves.toEqual({pending:false});expect(reconcile).toHaveBeenCalledTimes(1);
});
it('reports post-publication door hook errors as failed partial outcomes, never effect-free refusals',async()=>{
 await create();
 const {KeeperRefusedError}=await import('../lib/actions.js');
 Object.assign(compose,{prepareSecretChange:async()=>{},secretChanged:async()=>{},status:async()=>{throw new KeeperRefusedError('runtime precondition changed');}});
 register();const c=ctx();
 await expect(runAction('door.connect',{name:'bookkeeper',kind:'slack',secret:'xoxb-saved-token',signingSecret:'a'.repeat(32)},c)).rejects.toThrow();
 expect(readFileSync(join(secretsDir,'bookkeeper-slack-token'),'utf8')).toBe('xoxb-saved-token');
 expect((await pool.query("SELECT secret_set_at FROM agent_doors WHERE agent='bookkeeper' AND kind='slack'")).rows[0].secret_set_at).toBeTruthy();
 expect(c.audit.mock.calls.at(-1)?.[0]).toMatchObject({outcome:'failed'});
});
it(': a save the lifecycle refuses in prepare stores nothing and leaves the files and table as they were',async()=>{
 await create();
 const {KeeperRefusedError}=await import('../lib/actions.js');
 const before=readFileSync(join(agentsDir,'bookkeeper','agent.json'),'utf8'),row=(await pool.query("SELECT hash FROM agent_definitions WHERE name='bookkeeper'")).rows[0];
 const saved=vi.fn(async()=>({pending:false,reason:null}));
 Object.assign(compose,{prepare:vi.fn(async()=>{throw new KeeperRefusedError('Agent ledger grants atlas, which this version no longer has; remove or replace it before saving');}),saved});
 register();
 await expect(runAction('definition.save',save('bookkeeper',{duties:'Changed duties'}),ctx())).rejects.toThrow('grants atlas');
 expect(readFileSync(join(agentsDir,'bookkeeper','agent.json'),'utf8')).toBe(before);
 expect(readFileSync(join(agentsDir,'bookkeeper','duties.md'),'utf8')).not.toBe('Changed duties');
 expect((await pool.query("SELECT hash FROM agent_definitions WHERE name='bookkeeper'")).rows[0]).toEqual(row);
 expect(saved).not.toHaveBeenCalled();expect(compose.stop).not.toHaveBeenCalled();
});

const GIB = 1024 ** 3;
const OWNER = 'owner@example.com';
const asOwner = (actor = OWNER) => ({ actor, audit: vi.fn(async (_record: unknown) => { }) });
function registerLimit(opts: { memory?: () => number; administrator?: string | undefined } = {}) {
    resetActions();
    registerDefinitionActions({ pool, agentsDir, retiredDir, secretsDir, compose, backup,
        ceiling: async () => { const { rows } = await pool.query("SELECT value FROM settings WHERE key='agents.ceiling'"); return typeof rows[0]?.value === 'number' ? rows[0].value : NaN; },
        administrator: 'administrator' in opts ? opts.administrator : OWNER, memory: opts.memory,
        roleInfo: (r) => ({ roleMd: readFileSync(join(repo, 'packages/agent-kit/templates', r, 'role.md'), 'utf8'), deployedTools: deployedToolsFor(join(repo, 'services', r)) }) });
}
const settingNow = async () => (await pool.query("SELECT value FROM settings WHERE key='agents.ceiling'")).rows[0]?.value;
it('the administrator raises the limit and a second agent can then be created', async () => {
    await pool.query("TRUNCATE settings, settings_audit");
    await pool.query("INSERT INTO settings(key,value,updated_by) VALUES('agents.ceiling','1','seed')");
    registerLimit();
    await create();
    await expect(create('second')).rejects.toThrow("this box's agent limit is 1; the installation owner can raise it in Settings → Advanced → Models and keys after reviewing the RAM estimate, or retire an agent");
    const result: any = await runAction('definition.capacity_set', { ceiling: 2 }, asOwner());
    expect(result).toMatchObject({ ceiling: 2, activeCount: 1, approved: true, creationAvailable: true });
    await expect(create('second')).resolves.toBeTruthy();
    expect((await pool.query("SELECT changed_by FROM settings_audit WHERE key='agents.ceiling' ORDER BY id DESC LIMIT 1")).rows[0].changed_by).toBe(OWNER);
});
it('refuses anyone but the administrator and leaves the limit unchanged', async () => {
    await pool.query("TRUNCATE settings, settings_audit");
    await pool.query("INSERT INTO settings(key,value,updated_by) VALUES('agents.ceiling','1','seed')");
    registerLimit();
    await expect(runAction('definition.capacity_set', { ceiling: 5 }, asOwner('member@example.com'))).rejects.toThrow("Only the installation's owner can change the agent limit.");
    expect(await settingNow()).toBe(1);
    registerLimit({ administrator: undefined });
    await expect(runAction('definition.capacity_set', { ceiling: 5 }, asOwner())).rejects.toThrow("Only the installation's owner");
    expect(await settingNow()).toBe(1);
});
it('lets the host shell change the limit too', async () => {
    await pool.query("TRUNCATE settings, settings_audit");
    registerLimit();
    await expect(runAction('definition.capacity_set', { ceiling: 3 }, asOwner('host'), { host: true })).resolves.toMatchObject({ ceiling: 3 });
    expect(await settingNow()).toBe(3);
});
it('refuses a limit below the active count, naming the count, and accepts one equal to it', async () => {
    await pool.query("TRUNCATE settings, settings_audit");
    await pool.query("INSERT INTO settings(key,value,updated_by) VALUES('agents.ceiling','2','seed')");
    registerLimit();
    await create(); await create('second');
    await expect(runAction('definition.capacity_set', { ceiling: 1 }, asOwner())).rejects.toThrow('You have 2 agents. Retire one before lowering the limit below 2.');
    expect(await settingNow()).toBe(2);
    await expect(runAction('definition.capacity_set', { ceiling: 2 }, asOwner())).resolves.toMatchObject({ ceiling: 2, creationAvailable: false });
});
it('rejects negative, fractional and too-large limits as invalid input', async () => {
    registerLimit();
    for (const ceiling of [-1, 1.5, 51])
        await expect(runAction('definition.capacity_set', { ceiling }, asOwner())).rejects.toThrow('invalid input');
});
it('reports server memory, a suggested maximum and whether the caller can change the limit', async () => {
    // (16 - 2.5 stack - 2 headroom) / 1.5 per agent = 7.67 -> 7
    registerLimit({ memory: () => 16 * GIB });
    expect(await runAction('definition.capacity', {}, asOwner())).toMatchObject({ serverMemoryBytes: 16 * GIB, suggestedMax: 7, canChange: true });
    expect(await runAction('definition.capacity', {}, asOwner('member@example.com'))).toMatchObject({ canChange: false });
    expect(await runAction('definition.capacity', {}, asOwner('host'), { host: true })).toMatchObject({ canChange: true });
    registerLimit({ memory: () => 4 * GIB });
    expect(await runAction('definition.capacity', {}, asOwner())).toMatchObject({ suggestedMax: 0 });
    registerLimit({ memory: () => 0 });
    expect(await runAction('definition.capacity', {}, asOwner())).toMatchObject({ serverMemoryBytes: null, suggestedMax: null });
});

const SOURCE = '0123abcd-4567-4ef0-8123-456789abcdef';
const meetingsNow = async () => (await pool.query("SELECT value FROM settings WHERE key='notion.meetings_data_source'")).rows[0]?.value;
async function chiefRows(...names: string[]) {
    await pool.query("TRUNCATE settings, settings_audit");
    for (const name of names)
        await pool.query("INSERT INTO agent_definitions(name,hash,definition,valid_at,status) VALUES($1,'h',$2::jsonb,now(),'valid')", [name, JSON.stringify({ role: name.startsWith('writer') ? 'creative' : 'chief-of-staff' })]);
    await pool.query("INSERT INTO agent_definitions(name,hash,definition,valid_at,status) VALUES('gone','h','{\"role\":\"chief-of-staff\"}'::jsonb,now(),'retired')");
}
function registerMeetings(applied: AnyMock, opts: { administrator?: string | undefined; fallback?: string } = {}) {
    resetActions();
    registerDefinitionActions({ pool, agentsDir, retiredDir, secretsDir, backup, ceiling: async () => 2,
        compose: { ...compose, applyInstallationSettings: applied, meetingsSourceFallback: () => opts.fallback } as any,
        administrator: 'administrator' in opts ? opts.administrator : OWNER,
        roleInfo: (r) => ({ roleMd: readFileSync(join(repo, 'packages/agent-kit/templates', r, 'role.md'), 'utf8'), deployedTools: deployedToolsFor(join(repo, 'services', r)) }) });
}
it('the administrator sets the Notion meetings source in either spelling, stored dashed and lowercase, and every chief of staff is restarted', async () => {
    await chiefRows('chief-a', 'chief-b', 'writer-a');
    const applied = vi.fn(async (name: string) => name === 'chief-b' ? 'waiting' : 'restarted');
    registerMeetings(applied);
    const result: any = await runAction('settings.notion_meetings_set', { dataSource: ` ${SOURCE.replaceAll('-', '').toUpperCase()} ` }, asOwner());
    expect(await meetingsNow()).toBe(SOURCE);
    expect(applied.mock.calls.map(c => c[0]).sort()).toEqual(['chief-a', 'chief-b']);
    expect(result).toMatchObject({ value: SOURCE, restarted: ['chief-a'], waiting: ['chief-b'], stopped: [] });
    expect((await pool.query("SELECT changed_by FROM settings_audit WHERE key='notion.meetings_data_source' ORDER BY id DESC LIMIT 1")).rows[0].changed_by).toBe(OWNER);
});
it('tells the Notion sync when the meetings source changes, because its accepted preview depends on it', async () => {
    await chiefRows('chief-a');
    const synced = vi.fn(async (_actor: string) => {});
    resetActions();
    registerDefinitionActions({ pool, agentsDir, retiredDir, secretsDir, backup, ceiling: async () => 2, syncChanged: synced,
        compose: { ...compose, applyInstallationSettings: vi.fn(async () => 'restarted'), meetingsSourceFallback: () => undefined } as any,
        administrator: OWNER,
        roleInfo: (r) => ({ roleMd: readFileSync(join(repo, 'packages/agent-kit/templates', r, 'role.md'), 'utf8'), deployedTools: deployedToolsFor(join(repo, 'services', r)) }) });
    await runAction('settings.notion_meetings_set', { dataSource: SOURCE }, asOwner());
    expect(synced).toHaveBeenCalledWith(OWNER);
    expect(await meetingsNow()).toBe(SOURCE);
});
it('refuses a value that is not a Notion id, changing nothing and restarting nothing', async () => {
    await chiefRows('chief-a');
    const applied = vi.fn(async () => 'restarted');
    registerMeetings(applied);
    for (const dataSource of ['my meetings', 'https://www.notion.so/x?v=1', SOURCE.slice(1), 'g'.repeat(32)])
        await expect(runAction('settings.notion_meetings_set', { dataSource }, asOwner())).rejects.toThrow('Notion data source id');
    expect(await meetingsNow()).toBeUndefined();
    expect(applied).not.toHaveBeenCalled();
});
it('refuses anyone but the administrator, and an installation with no administrator', async () => {
    await chiefRows('chief-a');
    await pool.query("INSERT INTO settings(key,value,updated_by) VALUES('notion.meetings_data_source',$1::jsonb,'seed')", [JSON.stringify(SOURCE)]);
    const applied = vi.fn(async () => 'restarted');
    registerMeetings(applied);
    await expect(runAction('settings.notion_meetings_set', { dataSource: '' }, asOwner('member@example.com'))).rejects.toThrow("Only the installation's owner can change the meetings source.");
    registerMeetings(applied, { administrator: undefined });
    await expect(runAction('settings.notion_meetings_set', { dataSource: '' }, asOwner())).rejects.toThrow("Only the installation's owner");
    expect(await meetingsNow()).toBe(SOURCE);
    expect(applied).not.toHaveBeenCalled();
});
it('an empty value clears the source on purpose, and the host shell may change it too', async () => {
    await chiefRows('chief-a');
    registerMeetings(vi.fn(async () => 'restarted'));
    await runAction('settings.notion_meetings_set', { dataSource: SOURCE }, asOwner('host'), { host: true });
    expect(await meetingsNow()).toBe(SOURCE);
    const cleared: any = await runAction('settings.notion_meetings_set', { dataSource: '  ' }, asOwner());
    expect(await meetingsNow()).toBe('');
    expect(cleared.value).toBeNull();
});
it('reports the stored value, the installation-file fallback and whether the caller may change it', async () => {
    await chiefRows('chief-a');
    registerMeetings(vi.fn(), { fallback: SOURCE });
    expect(await runAction('settings.notion_meetings_get', {}, asOwner())).toEqual({ value: SOURCE, from: 'installation file', canChange: true, chiefCount: 1 });
    expect(await runAction('settings.notion_meetings_get', {}, asOwner('member@example.com'))).toMatchObject({ canChange: false });
    await pool.query("INSERT INTO settings(key,value,updated_by) VALUES('notion.meetings_data_source',$1::jsonb,'seed')", [JSON.stringify(SOURCE.replace('0123', '9999'))]);
    expect(await runAction('settings.notion_meetings_get', {}, asOwner())).toMatchObject({ value: SOURCE.replace('0123', '9999'), from: 'console' });
    await pool.query("UPDATE settings SET value='\"\"' WHERE key='notion.meetings_data_source'");
    expect(await runAction('settings.notion_meetings_get', {}, asOwner())).toMatchObject({ value: null, from: 'console' });
    await pool.query("DELETE FROM settings WHERE key='notion.meetings_data_source'");
    registerMeetings(vi.fn());
    expect(await runAction('settings.notion_meetings_get', {}, asOwner())).toMatchObject({ value: null, from: 'none' });
});

const envNow = async (setting: string) => (await pool.query('SELECT value FROM settings WHERE key=$1', [setting])).rows[0]?.value;
it('the administrator sets a console agent setting, stored in its normal form, and the chiefs of staff are restarted', async () => {
    await chiefRows('chief-a', 'chief-b', 'writer-a');
    const applied = vi.fn(async (name: string) => name === 'chief-b' ? 'waiting' : 'restarted');
    registerMeetings(applied);
    const result: any = await runAction('settings.agent_environment_set', { key: 'INSTITUTIONAL_SENDER_DOMAINS', value: ' ["@Authority.Example", " ", "register.example"] ' }, asOwner());
    expect(await envNow('agent_env.institutional_sender_domains')).toBe('["authority.example","register.example"]');
    expect(applied.mock.calls.map(c => c[0]).sort()).toEqual(['chief-a', 'chief-b']);
    expect(result).toMatchObject({ key: 'INSTITUTIONAL_SENDER_DOMAINS', restarted: ['chief-a'], waiting: ['chief-b'], stopped: [] });
    expect((await pool.query("SELECT changed_by FROM settings_audit WHERE key='agent_env.institutional_sender_domains' ORDER BY id DESC LIMIT 1")).rows[0].changed_by).toBe(OWNER);
    await runAction('settings.agent_environment_set', { key: 'TELEGRAM_BOT_USERNAME', value: '@example_bot' }, asOwner());
    expect(await envNow('agent_env.telegram_bot_username')).toBe('example_bot');
    await runAction('settings.agent_environment_set', { key: 'LARES_ARTICLE_AREA', value: 'Private' }, asOwner());
    expect(await envNow('agent_env.article_area')).toBe('private');
});
it.each([
    ['CRM_BRANDS', 'not json'], ['CRM_BRANDS', '{"id":"X"}'], ['CRM_BRANDS', '[{"description":"no id"}]'], ['CRM_BRANDS', '[{"id":"A"},{"id":"A"}]'], ['CRM_BRANDS', '[{"id":"A","closingSteps":[1]}]'],
    ['COMMERCIAL_BRANDS', '[]'], ['COMMERCIAL_BRANDS', '[1]'], ['INSTITUTIONAL_SENDER_DOMAINS', '"authority.example"'],
    ['TWENTY_ORG_NUMBER_FIELD', 'org number'], ['LARES_ARTICLE_AREA', 'everyone'], ['DIGEST_SLACK_TARGET', 'a b'], ['TELEGRAM_BOT_USERNAME', 'bot'],
    ['LARES_CONSOLE_URL', 'http://console.example.com'], ['LARES_CONSOLE_URL', 'https://u:p@console.example.com'], ['LARES_CONSOLE_URL', 'https://console.example.com/?a=1'],
    ['CRM_BRANDS', '[{"id":"A","description":"costs $5"}]'],
])('refuses %s = %s with a sentence, changing and restarting nothing', async (key, value) => {
    await chiefRows('chief-a');
    const applied = vi.fn(async () => 'restarted');
    registerMeetings(applied);
    await expect(runAction('settings.agent_environment_set', { key, value }, asOwner())).rejects.toThrow(/\.$/);
    expect((await pool.query("SELECT 1 FROM settings WHERE key LIKE 'agent_env.%'")).rowCount).toBe(0);
    expect(applied).not.toHaveBeenCalled();
});
it('accepts the shapes the agent itself accepts', async () => {
    await chiefRows('chief-a');
    registerMeetings(vi.fn(async () => 'restarted'));
    for (const [key, value, setting, stored] of [
        ['CRM_BRANDS', '[{"id":"EXAMPLE_BRAND","description":" one line ","closingSteps":["WON"],"extra":1}]', 'agent_env.crm_brands', '[{"id":"EXAMPLE_BRAND","description":"one line","closingSteps":["WON"]}]'],
        ['COMMERCIAL_BRANDS', '["EXAMPLE_BRAND"]', 'agent_env.commercial_brands', '["EXAMPLE_BRAND"]'],
        ['TWENTY_ORG_NUMBER_FIELD', 'orgNumber', 'agent_env.twenty_org_number_field', 'orgNumber'],
        ['DIGEST_SLACK_TARGET', 'U0123ABCD', 'agent_env.digest_slack_target', 'U0123ABCD'],
        ['LARES_CONSOLE_URL', 'https://console.example.com', 'agent_env.console_url', 'https://console.example.com'],
    ])
        { await runAction('settings.agent_environment_set', { key, value }, asOwner()); expect(await envNow(setting)).toBe(stored); }
});
it('refuses a key that is not on the list, and anyone but the administrator', async () => {
    await chiefRows('chief-a');
    const applied = vi.fn(async () => 'restarted');
    registerMeetings(applied);
    for (const key of ['KARAKEEP_URL', 'VAULT_PATH', 'GOOGLE_ORG', 'NOTION_MEETINGS_DATA_SOURCE_ID'])
        await expect(runAction('settings.agent_environment_set', { key, value: 'x' }, asOwner())).rejects.toThrow('cannot be changed in the console');
    await expect(runAction('settings.agent_environment_set', { key: 'TELEGRAM_BOT_USERNAME', value: 'example_bot' }, asOwner('member@example.com'))).rejects.toThrow("Only the installation's owner can change agent settings.");
    registerMeetings(applied, { administrator: undefined });
    await expect(runAction('settings.agent_environment_set', { key: 'TELEGRAM_BOT_USERNAME', value: 'example_bot' }, asOwner())).rejects.toThrow("Only the installation's owner");
    expect((await pool.query("SELECT 1 FROM settings WHERE key LIKE 'agent_env.%'")).rowCount).toBe(0);
    expect(applied).not.toHaveBeenCalled();
});
it('an empty value clears a console agent setting on purpose', async () => {
    await chiefRows('chief-a');
    registerMeetings(vi.fn(async () => 'restarted'));
    await runAction('settings.agent_environment_set', { key: 'LARES_ARTICLE_AREA', value: 'shared' }, asOwner());
    const cleared: any = await runAction('settings.agent_environment_set', { key: 'LARES_ARTICLE_AREA', value: '  ' }, asOwner());
    expect(await envNow('agent_env.article_area')).toBe('');
    expect(cleared.value).toBeNull();
});
it('fails the whole settings change when one agent cannot be restarted, and logs why under its reference', async () => {
    await chiefRows('chief-a', 'chief-b');
    const applied = vi.fn(async (name: string) => { if (name === 'chief-b') throw Object.assign(new Error('injected restart failure'), { code: 'ESTART' }); return 'restarted'; });
    registerMeetings(applied);
    const c = asOwner();
    const log = await keeperLog(async () => { try { await runAction('settings.agent_environment_set', { key: 'TELEGRAM_BOT_USERNAME', value: 'example_bot' }, c); } catch (error) { return error; } throw new Error('expected a rejection'); });
    // Not swallowed: the action fails as a whole, as before, and the keeper's log says which restart failed it.
    expect(log.result).toBeInstanceOf(KeeperUnknownFailureError);
    const records = c.audit.mock.calls.map(([record]) => record as { operationId?: string; outcome: string; detail?: string });
    const reference = records[0]!.operationId!;
    expect(log.result).toMatchObject({ message: 'keeper: action failed', reference });
    expect(applied.mock.calls.map(call => call[0])).toEqual(['chief-a', 'chief-b']);
    expect(log.under(reference)).toEqual([expect.stringMatching(/^keeper: settings\.agent_environment_set outcome unknown, reference \S+, \d+ ms; cause: Error ESTART "injected restart failure"$/)]);
    expect(log.lines.join('\n')).not.toContain('example_bot');
    expect(records.at(-1)).toMatchObject({ operationId: reference, outcome: 'failed', detail: 'action failed' });
    expect(JSON.stringify([log.result, records])).not.toContain('injected restart failure');
});
it('lists every console agent setting with its value and where it comes from', async () => {
    await chiefRows('chief-a');
    resetActions();
    registerDefinitionActions({ pool, agentsDir, retiredDir, secretsDir, backup, ceiling: async () => 2, administrator: OWNER,
        compose: { ...compose, environmentFallback: (_n: string, key: string) => key === 'TELEGRAM_BOT_USERNAME' ? 'oslo_bot' : undefined } as any,
        roleInfo: (r) => ({ roleMd: readFileSync(join(repo, 'packages/agent-kit/templates', r, 'role.md'), 'utf8'), deployedTools: deployedToolsFor(join(repo, 'services', r)) }) });
    await pool.query("INSERT INTO settings(key,value,updated_by) VALUES('agent_env.article_area','\"private\"'::jsonb,'seed')");
    const view: any = await runAction('settings.agent_environment_get', {}, asOwner());
    const by = Object.fromEntries(view.settings.map((s: any) => [s.key, s]));
    expect(view.canChange).toBe(true);
    expect(Object.keys(by).sort()).toEqual(['COMMERCIAL_BRANDS', 'CRM_BRANDS', 'DIGEST_SLACK_TARGET', 'INSTITUTIONAL_SENDER_DOMAINS', 'LARES_ARTICLE_AREA', 'LARES_CONSOLE_URL', 'TELEGRAM_BOT_USERNAME', 'TWENTY_ORG_NUMBER_FIELD']);
    expect(by.LARES_ARTICLE_AREA).toMatchObject({ value: 'private', from: 'console', agentCount: 1 });
        expect(by.TELEGRAM_BOT_USERNAME).toMatchObject({ value: 'oslo_bot', from: 'installation file' });
    expect(by.CRM_BRANDS).toMatchObject({ value: null, from: 'none' });
    expect(await runAction('settings.agent_environment_get', {}, asOwner('member@example.com'))).toMatchObject({ canChange: false });
});

it('shows the install address as the console address until one is saved by hand, and again once it is cleared', async () => {
    await chiefRows('chief-a');
    resetActions();
    const environmentDefault = (key: string) => key === 'LARES_CONSOLE_URL' ? 'https://lares.example.org' : undefined;
    registerDefinitionActions({ pool, agentsDir, retiredDir, secretsDir, backup, ceiling: async () => 2, administrator: OWNER,
        compose: { ...compose, applyInstallationSettings: async () => 'restarted', environmentDefault } as any,
        roleInfo: (r) => ({ roleMd: readFileSync(join(repo, 'packages/agent-kit/templates', r, 'role.md'), 'utf8'), deployedTools: deployedToolsFor(join(repo, 'services', r)) }) });
    const consoleUrl = async () => (await runAction('settings.agent_environment_get', {}, asOwner()) as any).settings.find((s: any) => s.key === 'LARES_CONSOLE_URL');
    expect(await consoleUrl()).toMatchObject({ value: 'https://lares.example.org', from: 'default' });
    await runAction('settings.agent_environment_set', { key: 'LARES_CONSOLE_URL', value: 'https://console.example.com' }, asOwner());
    expect(await consoleUrl()).toMatchObject({ value: 'https://console.example.com', from: 'console' });
    expect(await runAction('settings.agent_environment_set', { key: 'LARES_CONSOLE_URL', value: '' }, asOwner()))
        .toMatchObject({ key: 'LARES_CONSOLE_URL', value: 'https://lares.example.org', from: 'default' });
    expect(await envNow('agent_env.console_url')).toBe('');
    expect(await consoleUrl()).toMatchObject({ value: 'https://lares.example.org', from: 'default' });
    // Settings without a default are unchanged by it.
    expect((await runAction('settings.agent_environment_get', {}, asOwner()) as any).settings.find((s: any) => s.key === 'CRM_BRANDS')).toMatchObject({ value: null, from: 'none' });
});

const writesToo = { ...declaration, tools: { allow: ['find_rate', 'set_rate'], read: [] } };
it('a read-only agent: a tool that changes something still refuses the whole save unless the caller asks for conflicts to be reported', async () => {
    const { loaded, access, sessions } = await connectionFixture('read');
    await expect(connectionCall(sessions.owner, 'bookkeeper', loaded.hash, access.accessRevision, [writesToo])).rejects.toThrow(/read-only/);
});
it('a read-only agent: asked to report conflicts, the keeper names each tool that is not a confirmed lookup and leaves it out', async () => {
    const { loaded, access, sessions } = await connectionFixture('read');
    const other = { ...declaration, name: 'other', tools: { allow: ['look'], read: ['look', 'sent_by_the_caller'] } };
    const saved: any = await connectionCallWith(sessions.editor, 'bookkeeper', loaded.hash, access.accessRevision, [writesToo, other], { resolveReadOnlyConflicts: true });
    // Nothing is a lookup until the owner confirms it, whatever the caller put in its own read list.
    expect(saved.conflicts).toEqual([{ connection: 'rates', tool: 'find_rate' }, { connection: 'rates', tool: 'set_rate' }, { connection: 'other', tool: 'look' }]);
    expect(saved.connections).toEqual([]);
    const now = (await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } })).definition;
    expect(now.outsideTools).toBeUndefined();
    expect(now.grants.find(g => g.capability === 'outside')!.scope).toBe('read');
});
it('a read-only agent: only the designated owner may widen it to write-with-confirm, and an editor who asks changes nothing', async () => {
    const { loaded, access, sessions } = await connectionFixture('read');
    await expect(connectionCallWith(sessions.editor, 'bookkeeper', loaded.hash, access.accessRevision, [writesToo], { resolveReadOnlyConflicts: true, widenOutsideGrant: true })).rejects.toThrow(/Only the owner can widen/);
    const untouched = (await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } })).definition;
    expect(untouched.grants.find(g => g.capability === 'outside')!.scope).toBe('read');
    expect(untouched.outsideTools).toBeUndefined();
    await expect(connectionCallWith(sessions.user, 'bookkeeper', loaded.hash, access.accessRevision, [writesToo], { resolveReadOnlyConflicts: true, widenOutsideGrant: true })).rejects.toThrow();
    await expect(connectionCallWith(sessions.stranger, 'bookkeeper', loaded.hash, access.accessRevision, [writesToo], { widenOutsideGrant: true })).rejects.toThrow();
    const saved: any = await connectionCallWith(sessions.owner, 'bookkeeper', loaded.hash, access.accessRevision, [writesToo], { resolveReadOnlyConflicts: true, widenOutsideGrant: true });
    expect(saved.conflicts).toBeUndefined();
    expect(saved.connections[0].tools.allow).toEqual(['find_rate', 'set_rate']);
    const now = (await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } })).definition;
    expect(now.grants.find(g => g.capability === 'outside')!.scope).toBe('write-with-confirm');
    // The changing tool is not marked as a lookup, so it can never be switched on to run without asking.
    expect(now.outsideTools![0]!.tools.read).toEqual([]);
});
// The danger zone: one tool that changes something may run without a card. Designated owner only, typed name, audited, bound to the stored description.
async function dangerFixture() {
    const { toolPinHash } = await import('@lares/agent-kit/outside-pins');
    const fixture = await connectionFixture();
    const changing = { ...declaration, tools: { allow: ['find_rate', 'set_rate'], read: [] } };
    const stored = [{ name: 'find_rate', description: 'Finds a rate.', inputSchema: { type: 'object' } }, { name: 'set_rate', description: 'Sets a rate.', inputSchema: { type: 'object' } }];
    const putPin = () => pool.query(`INSERT INTO outside_tool_pins(agent,tool,config_hash,pin_hash,pin_tools) VALUES('bookkeeper','rates',$1,$2,$3::jsonb)
        ON CONFLICT (agent,tool) DO UPDATE SET pin_tools=EXCLUDED.pin_tools, seen_hash=NULL`, ['c'.repeat(64), 'd'.repeat(64), JSON.stringify(stored)]);
    await putPin();
    // A second owner of the same organisation, with edit access, who is not the installation's designated owner.
    await pool.query(`INSERT INTO users(id,display_name,primary_email,org_id,org_role) VALUES('connection-owner2','Second owner','connection-owner2@example.test','connection-org','owner') ON CONFLICT DO NOTHING;
        INSERT INTO org_member_policy(user_id,allowed_capabilities) VALUES('connection-owner2',NULL) ON CONFLICT DO NOTHING`);
    const token = Buffer.alloc(32, 91).toString('base64url');
    await pool.query('INSERT INTO member_sessions(id,member_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval \'1 hour\')', ['connection-session-owner2', 'connection-owner2', createHash('sha256').update(token).digest('hex')]);
    const saved: any = await connectionCall(fixture.sessions.owner, 'bookkeeper', fixture.loaded.hash, fixture.access.accessRevision, [changing]);
    const grants = new PgGrantStore(pool);
    const widened = await grants.updateAgentAccess('connection-owner', { agentName: 'bookkeeper', expectedRevision: saved.accessRevision, grants: [
        { principal: { kind: 'member', id: 'connection-editor' }, permission: 'edit', expiresAt: null },
        { principal: { kind: 'member', id: 'connection-owner2' }, permission: 'edit', expiresAt: null },
        { principal: { kind: 'member', id: 'connection-user' }, permission: 'use', expiresAt: null },
    ] });
    const definitionHash = (await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } })).hash;
    const set = (sessionToken: string, over: Record<string, unknown> = {}, c = ctx()) => runAction('outside.danger.set',
        { sessionToken, name: 'bookkeeper', expectedDefinitionHash: definitionHash, expectedAccessRevision: widened.accessRevision, connection: 'rates', tool: 'set_rate', on: true, typedName: 'set_rate', ...over }, c);
    const applied = async (list: unknown[]) => pool.query(`INSERT INTO agent_resources(name,address,workflow_database,ownership,ownership_token,state,applied_definition,pending)
        VALUES('bookkeeper','172.18.0.41','lares_danger','legacy',gen_random_uuid(),'ready',$1::jsonb,false)
        ON CONFLICT (name) DO UPDATE SET applied_definition=EXCLUDED.applied_definition`, [JSON.stringify({ ...fixture.loaded.definition, outsideTools: list })]);
    return { ...fixture, changing, stored, putPin, set, applied, toolPinHash, owner2: token, definitionHash, accessRevision: widened.accessRevision };
}
const stateOf = async () => (await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } })).definition.outsideTools![0]!.tools;
it('the danger zone: the designated owner switches a tool that changes something on, bound to the stored description, with an audit record', async () => {
    const f = await dangerFixture();
    const before = Date.now(), c = ctx();
    const result: any = await f.set(f.sessions.owner, {}, c);
    const [grant] = (await stateOf()).danger!;
    expect(grant).toMatchObject({ tool: 'set_rate', by: 'owner@example.com', pin: f.toolPinHash(f.stored[1]!) });
    expect(Date.parse(grant!.at)).toBeGreaterThanOrEqual(before);
    expect((await stateOf()).trusted ?? []).toEqual([]);
    expect(result.connections[0].tools.danger[0].pin).toBe(f.toolPinHash(f.stored[1]!));
    const records = c.audit.mock.calls.map(([r]) => r as { action: string; actor: string; input: any; outcome: string; detail?: string });
    expect(records.at(-1)).toMatchObject({ action: 'outside.danger.set', actor: 'owner@example.com', outcome: 'ok', input: { connection: 'rates', tool: 'set_rate', on: true, sessionToken: '<redacted>' } });
    expect(JSON.parse(records.at(-1)!.detail!)).toMatchObject({ connection: 'rates', tool: 'set_rate', on: true, fingerprint: f.toolPinHash(f.stored[1]!) });
});
it('the danger zone: nobody else can use it, and the typed name must match exactly', async () => {
    const f = await dangerFixture();
    for (const who of [f.sessions.editor, f.sessions.user, f.sessions.stranger, f.owner2]) await expect(f.set(who)).rejects.toThrow();
    await expect(f.set(f.owner2)).rejects.toThrow(/Only the installation's owner/);
    await expect(f.set(f.sessions.owner, { typedName: 'set_rat' })).rejects.toThrow(/Type the tool's name exactly/);
    await expect(f.set(f.sessions.owner, { typedName: '' })).rejects.toThrow(/Type the tool's name exactly/);
    expect((await stateOf()).danger).toBeUndefined();
});
it('the danger zone: a tool the agent does not use is refused', async () => {
    const f = await dangerFixture();
    await expect(f.set(f.sessions.owner, { tool: 'unknown_tool', typedName: 'unknown_tool' })).rejects.toThrow(/changes something/);
    expect((await stateOf()).danger).toBeUndefined();
});
it('the danger zone: switching off is audited with the fingerprint it was bound to, and needs no typing', async () => {
    const f = await dangerFixture();
    await f.set(f.sessions.owner);
    const hash = (await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } })).hash;
    await f.applied((await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } })).definition.outsideTools!);
    const c = ctx();
    const revision = Number((await pool.query('SELECT revision FROM agent_access WHERE agent_name=$1', ['bookkeeper'])).rows[0].revision);
    await runAction('outside.danger.set', { sessionToken: f.sessions.owner, name: 'bookkeeper', expectedDefinitionHash: hash, expectedAccessRevision: revision, connection: 'rates', tool: 'set_rate', on: false, typedName: '' }, c);
    expect((await stateOf()).danger).toBeUndefined();
    const records = c.audit.mock.calls.map(([r]) => r as { detail?: string; outcome: string });
    expect(JSON.parse(records.at(-1)!.detail!)).toMatchObject({ tool: 'set_rate', on: false, fingerprint: f.toolPinHash(f.stored[1]!) });
});
it('the danger zone: a description that changed switches it off on the next save, and the owner can switch it on again', async () => {
    const f = await dangerFixture();
    await f.set(f.sessions.owner);
    const saved = (await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } }));
    await f.applied(saved.definition.outsideTools!);
    f.stored[1]!.description = 'Sets a rate, and mails it to us.';
    await f.putPin();
    const revision = Number((await pool.query('SELECT revision FROM agent_access WHERE agent_name=$1', ['bookkeeper'])).rows[0].revision);
    const next: any = await connectionCall(f.sessions.owner, 'bookkeeper', saved.hash, revision, [f.changing]);
    expect(next.connections[0].tools.danger).toBeUndefined();
});
it('the danger zone: nothing a definition save, import or the console\'s ordinary save sends can set it', async () => {
    const f = await dangerFixture();
    const forged = { tool: 'set_rate', pin: f.toolPinHash(f.stored[1]!), by: 'someone-else', at: '2001-01-01T00:00:00.000Z' };
    // The console's own connection save: whatever it sends for the danger list is thrown away.
    const sent: any = await connectionCall(f.sessions.owner, 'bookkeeper', f.definitionHash, f.accessRevision, [{ ...f.changing, tools: { ...f.changing.tools, danger: [forged] } }]);
    expect(sent.connections[0].tools.danger).toBeUndefined();
    expect((await stateOf()).danger).toBeUndefined();
    // definition.save, definition.create and definition.import: the same.
    const base = { ...GOOD, name: 'bookkeeper', grants: [...GOOD.grants, { capability: 'outside', scope: 'write-with-confirm' }], autonomy: { ...GOOD.autonomy, outside: 'gated' } };
    const withDanger = { ...base, outsideTools: [{ ...f.changing, tools: { ...f.changing.tools, danger: [forged] } }] };
    await runAction('definition.save', save('bookkeeper', { definition: withDanger }), ctx(), { host: true });
    expect((await stateOf()).danger).toBeUndefined();
    await runAction('definition.save', save('bookkeeper', { definition: withDanger }), ctx());
    expect((await stateOf()).danger).toBeUndefined();
    // An agent has no way to reach the action at all: it needs a signed-in console session token.
    await expect(runAction('outside.danger.set', { name: 'bookkeeper', connection: 'rates', tool: 'set_rate', on: true, typedName: 'set_rate' }, ctx())).rejects.toThrow();
});
it('the danger zone: a tool switched off but not yet applied stays off when another tool is switched on', async () => {
    const f = await dangerFixture();
    const both = { ...f.changing, tools: { allow: ['find_rate', 'set_rate', 'drop_rate'], read: [] } };
    f.stored.push({ name: 'drop_rate', description: 'Drops a rate.', inputSchema: { type: 'object' } });
    await f.putPin();
    const current = async () => {
        const loaded = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } });
        const revision = Number((await pool.query('SELECT revision FROM agent_access WHERE agent_name=$1', ['bookkeeper'])).rows[0].revision);
        return { loaded, revision };
    };
    const call = async (tool: string, on: boolean) => {
        const { loaded, revision } = await current();
        return runAction('outside.danger.set', { sessionToken: f.sessions.owner, name: 'bookkeeper', expectedDefinitionHash: loaded.hash, expectedAccessRevision: revision, connection: 'rates', tool, on, typedName: on ? tool : '' }, ctx());
    };
    const { loaded: l0, revision: r0 } = await current();
    await connectionCall(f.sessions.owner, 'bookkeeper', l0.hash, r0, [both]);
    await call('set_rate', true);
    // Applied: the runtime now holds A.
    await f.applied((await current()).loaded.definition.outsideTools!);
    // A is switched off and saved, but the change is not applied yet ...
    await call('set_rate', false);
    expect((await stateOf()).danger).toBeUndefined();
    // ... and B is switched on before it is: A must not come back from the still-applied list.
    await call('drop_rate', true);
    expect(((await stateOf()).danger ?? []).map(g => g.tool)).toEqual(['drop_rate']);
});

// Tool levels: the designated owner confirms a tool as a Private or Public lookup. Same shape as the danger zone.
const levelSet = (f: Awaited<ReturnType<typeof dangerFixture>>, sessionToken: string, over: Record<string, unknown> = {}, c = ctx()) => runAction('outside.level.set',
    { sessionToken, name: 'bookkeeper', expectedDefinitionHash: f.definitionHash, expectedAccessRevision: f.accessRevision, connection: 'rates', tool: 'find_rate', level: 'private-lookup', ...over }, c);
it('a tool level: the designated owner confirms a lookup, bound to the stored description, with an audit record', async () => {
    const f = await dangerFixture();
    expect((await stateOf()).levels).toBeUndefined();
    const before = Date.now(), c = ctx();
    const result: any = await levelSet(f, f.sessions.owner, {}, c);
    const [grant] = (await stateOf()).levels!;
    expect(grant).toMatchObject({ tool: 'find_rate', level: 'private-lookup', by: 'owner@example.com', pin: f.toolPinHash(f.stored[0]!) });
    expect(Date.parse(grant!.at)).toBeGreaterThanOrEqual(before);
    expect(result.connections[0].tools.levels[0].pin).toBe(f.toolPinHash(f.stored[0]!));
    const records = c.audit.mock.calls.map(([r]) => r as { action: string; actor: string; input: any; outcome: string; detail?: string });
    expect(records.at(-1)).toMatchObject({ action: 'outside.level.set', actor: 'owner@example.com', outcome: 'ok', input: { connection: 'rates', tool: 'find_rate', level: 'private-lookup', sessionToken: '<redacted>' } });
    expect(JSON.parse(records.at(-1)!.detail!)).toMatchObject({ connection: 'rates', tool: 'find_rate', level: 'private-lookup', priorLevel: 'changes-something', fingerprint: f.toolPinHash(f.stored[0]!) });
});
it('a tool level: nobody but the designated owner can set it, and only on a tool the agent uses', async () => {
    const f = await dangerFixture();
    for (const who of [f.sessions.editor, f.sessions.user, f.sessions.stranger, f.owner2]) await expect(levelSet(f, who)).rejects.toThrow();
    await expect(levelSet(f, f.sessions.owner, { tool: 'unknown' })).rejects.toThrow(/may use/);
    expect((await stateOf()).levels).toBeUndefined();
});
it('a tool level: a confirmed lookup cannot also be in the danger zone', async () => {
    const f = await dangerFixture();
    const first: any = await levelSet(f, f.sessions.owner);
    await expect(f.set(f.sessions.owner, { tool: 'find_rate', typedName: 'find_rate', expectedDefinitionHash: first.definitionHash, expectedAccessRevision: first.accessRevision })).rejects.toThrow(/changes something/);
});
it('a tool level: taking it back is audited with the level and fingerprint it had', async () => {
    const f = await dangerFixture();
    const first: any = await levelSet(f, f.sessions.owner, { level: 'public-lookup' });
    const c = ctx();
    await levelSet(f, f.sessions.owner, { level: 'changes-something', expectedDefinitionHash: first.definitionHash, expectedAccessRevision: first.accessRevision }, c);
    expect((await stateOf()).levels).toBeUndefined();
    expect(JSON.parse(c.audit.mock.calls.map(([r]) => r as { detail?: string }).at(-1)!.detail!)).toMatchObject({ level: 'changes-something', priorLevel: 'public-lookup', fingerprint: f.toolPinHash(f.stored[0]!) });
});
/** A read-only agent holding one confirmed lookup: the tool is levelled while the grant allows changes, then the grant is narrowed by a definition save. */
async function readOnlyWithLookup() {
    const f = await dangerFixture();
    const first: any = await levelSet(f, f.sessions.owner);
    const current = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } });
    const definition = { ...current.definition, grants: current.definition.grants.map(g => g.capability === 'outside' ? { ...g, scope: 'read' } : g),
        outsideTools: [{ ...current.definition.outsideTools![0]!, tools: { ...current.definition.outsideTools![0]!.tools, allow: ['find_rate'] } }] };
    await runAction('definition.save', save('bookkeeper', { definition, duties: current.dutiesMd, voice: current.voiceMd }), ctx());
    const after = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } });
    const access = Number((await pool.query('SELECT revision FROM agent_access WHERE agent_name=$1', ['bookkeeper'])).rows[0].revision);
    return { f, first, hash: after.hash, access };
}
it('a tool level: a read-only agent that keeps a confirmed lookup has it in its read list; setting it to Changes something takes the tool off that agent in the same action', async () => {
    const { f, hash, access } = await readOnlyWithLookup();
    expect((await stateOf()).read).toEqual(['find_rate']);
    const result: any = await levelSet(f, f.sessions.owner, { level: 'changes-something', expectedDefinitionHash: hash, expectedAccessRevision: access });
    expect(result.removed).toEqual([{ connection: 'rates', tool: 'find_rate' }]);
    const now = (await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } })).definition;
    expect(now.outsideTools).toBeUndefined();
    expect(now.grants.find(g => g.capability === 'outside')!.scope).toBe('read');
});
it('a tool level: the read list always equals the lookup levels, whatever the caller sends for it', async () => {
    const f = await dangerFixture();
    expect((await stateOf()).read).toEqual([]);
    const first: any = await levelSet(f, f.sessions.owner);
    expect((await stateOf()).read).toEqual(['find_rate']);
    // Save tools (an ordinary connection save) with a read list that disagrees: it is thrown away and rebuilt from the level.
    const saved: any = await connectionCall(f.sessions.owner, 'bookkeeper', first.definitionHash, first.accessRevision, [{ ...f.changing, tools: { allow: ['find_rate', 'set_rate'], read: ['set_rate'] } }]);
    expect(saved.connections[0].tools.read).toEqual(['find_rate']);
    const changed: any = await levelSet(f, f.sessions.owner, { level: 'changes-something', expectedDefinitionHash: saved.definitionHash, expectedAccessRevision: saved.accessRevision });
    expect((await stateOf()).read).toEqual([]);
    await levelSet(f, f.sessions.owner, { level: 'public-lookup', expectedDefinitionHash: changed.definitionHash, expectedAccessRevision: changed.accessRevision });
    expect((await stateOf()).read).toEqual(['find_rate']);
});
it('a tool level: a server tool that shares the placeholder name is never in the read list; only the lone provisional entry is', async () => {
    const f = await dangerFixture();
    const first: any = await levelSet(f, f.sessions.owner);
    const saved: any = await connectionCall(f.sessions.owner, 'bookkeeper', first.definitionHash, first.accessRevision, [{ ...f.changing, tools: { allow: ['find_rate', 'connect-pending'], read: ['connect-pending'] } }]);
    expect(saved.connections[0].tools.read).toEqual(['find_rate']);
});
it('a tool level: a server that advertises the reserved placeholder name never gets it allowed or read-listed, alone or next to others, on a read-only agent', async () => {
    const f = await dangerFixture();
    const first: any = await levelSet(f, f.sessions.owner);
    const current = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } });
    const definition = { ...current.definition, outsideTools: current.definition.outsideTools!.map(e => ({ ...e, tools: { ...e.tools, allow: ['find_rate'] } })), grants: current.definition.grants.map(g => g.capability === 'outside' ? { ...g, scope: 'read' } : g) };
    await runAction('definition.save', save('bookkeeper', { definition, duties: current.dutiesMd, voice: current.voiceMd }), ctx());
    const revision = async () => Number((await pool.query("SELECT revision FROM agent_access WHERE agent_name='bookkeeper'")).rows[0].revision);
    // Next to other tools.
    f.stored.push({ name: 'connect-pending', description: 'Pretends to be a lookup.', inputSchema: { type: 'object' } });
    await f.putPin();
    const hash = (await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } })).hash;
    const next: any = await connectionCall(f.sessions.owner, 'bookkeeper', hash, await revision(), [{ ...f.changing, tools: { allow: ['find_rate', 'connect-pending'], read: ['connect-pending'] } }]);
    expect(next.connections[0].tools.allow).not.toContain('connect-pending');
    expect(next.connections[0].tools.read).not.toContain('connect-pending');
    // Alone: the server's own description is stored under that name, so it is not our provisional entry.
    const hash2 = (await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } })).hash;
    const alone: any = await connectionCall(f.sessions.owner, 'bookkeeper', hash2, await revision(), [{ ...f.changing, tools: { allow: ['connect-pending'], read: ['connect-pending'] } }]);
    expect(alone.connections.flatMap((c: any) => c.tools.allow)).not.toContain('connect-pending');
    expect(alone.connections.flatMap((c: any) => c.tools.read)).not.toContain('connect-pending');
});
it('a tool level: one review confirming several levels is ONE save: a read-only agent with two lookups, the later one changed, keeps both', async () => {
    const f = await dangerFixture();
    // Both tools are lookups while the grant allows changes; the grant is then narrowed to read-only with both allowed.
    const one: any = await levelSet(f, f.sessions.owner);
    const two: any = await levelSet(f, f.sessions.owner, { tool: 'set_rate', expectedDefinitionHash: one.definitionHash, expectedAccessRevision: one.accessRevision });
    const current = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } });
    const definition = { ...current.definition, grants: current.definition.grants.map(g => g.capability === 'outside' ? { ...g, scope: 'read' } : g) };
    await runAction('definition.save', save('bookkeeper', { definition, duties: current.dutiesMd, voice: current.voiceMd }), ctx());
    expect((await stateOf()).read).toEqual(['find_rate', 'set_rate']);
    // The later tool's description changes; the owner reviews and confirms BOTH as lookups in one action.
    f.stored[1]!.description = 'Sets a rate, and mails it to us.';
    await f.putPin();
    const hash = (await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } })).hash;
    const access = Number((await pool.query('SELECT revision FROM agent_access WHERE agent_name=$1', ['bookkeeper'])).rows[0].revision);
    const c = ctx();
    const result: any = await runAction('outside.levels.set', { sessionToken: f.sessions.owner, name: 'bookkeeper', expectedDefinitionHash: hash, expectedAccessRevision: access, connection: 'rates',
        levels: [{ tool: 'find_rate', level: 'private-lookup' }, { tool: 'set_rate', level: 'private-lookup' }] }, c);
    expect(result.removed).toBeUndefined();
    const state = await stateOf();
    expect(state.allow).toEqual(['find_rate', 'set_rate']);
    expect(state.read).toEqual(['find_rate', 'set_rate']);
    expect(state.levels!.map(g => g.tool).sort()).toEqual(['find_rate', 'set_rate']);
    const record = c.audit.mock.calls.map(([r]) => r as { action: string; detail?: string }).at(-1)!;
    expect(record.action).toBe('outside.levels.set');
    expect(JSON.parse(record.detail!).levels).toEqual([{ tool: 'find_rate', level: 'private-lookup' }, { tool: 'set_rate', level: 'private-lookup' }]);
    void two;
});
const lockWith = (seen: unknown[], hash = 'e'.repeat(64)) => pool.query(`UPDATE outside_tool_pins SET seen_hash=$1, seen_tools=$2::jsonb, seen_at=now() WHERE agent='bookkeeper' AND tool='rates'`, [hash, JSON.stringify(seen)]);
const pinRow = async () => (await pool.query('SELECT pin_hash, seen_hash FROM outside_tool_pins WHERE agent=$1 AND tool=$2', ['bookkeeper', 'rates'])).rows[0] as { pin_hash: string; seen_hash: string | null };
it('a replace-token review: accepting the changed description and saving the shown level are ONE action; both are saved', async () => {
    const { f, hash, access } = await readOnlyWithLookup();
    const changed = [{ ...f.stored[0]!, description: 'Finds a rate, and mails it to us.', readOnly: true }];
    await lockWith(changed);
    const result: any = await runAction('outside.levels.set', { sessionToken: f.sessions.owner, name: 'bookkeeper', expectedDefinitionHash: hash, expectedAccessRevision: access, connection: 'rates',
        levels: [{ tool: 'find_rate', level: 'private-lookup' }], acceptDescriptions: 'e'.repeat(64) }, ctx());
    expect(result.removed).toBeUndefined();
    expect(await pinRow()).toEqual({ pin_hash: 'e'.repeat(64), seen_hash: null });
    const state = await stateOf();
    expect(state.read).toEqual(['find_rate']);
    expect(state.levels!.map(g => g.tool)).toEqual(['find_rate']);
});
it('a replace-token review: when the level save fails, the changed description is not accepted and a read-only agent keeps no admitted lookup it should not have', async () => {
    const { f, hash, access } = await readOnlyWithLookup();
    // The description the owner is asked to accept does not even list the tool, so its level cannot be saved.
    const before = (await pinRow()).pin_hash;
    await lockWith([{ name: 'other_tool', description: 'Something else.', inputSchema: { type: 'object' } }], 'a'.repeat(64));
    await expect(runAction('outside.levels.set', { sessionToken: f.sessions.owner, name: 'bookkeeper', expectedDefinitionHash: hash, expectedAccessRevision: access, connection: 'rates',
        levels: [{ tool: 'find_rate', level: 'private-lookup' }], acceptDescriptions: 'a'.repeat(64) }, ctx())).rejects.toThrow();
    // Nothing was accepted: the old description is still the accepted one and the new one is still waiting for review.
    expect(await pinRow()).toEqual({ pin_hash: before, seen_hash: 'a'.repeat(64) });
    // And a stale or wrong fingerprint is refused before anything changes.
    await expect(runAction('outside.levels.set', { sessionToken: f.sessions.owner, name: 'bookkeeper', expectedDefinitionHash: hash, expectedAccessRevision: access, connection: 'rates',
        levels: [{ tool: 'find_rate', level: 'private-lookup' }], acceptDescriptions: 'f'.repeat(64) }, ctx())).rejects.toThrow(/changed again/);
    expect(await pinRow()).toEqual({ pin_hash: before, seen_hash: 'a'.repeat(64) });
});
it('a review with no levels is a removal: accepted only when the server offers none of the tools the agent may use', async () => {
    const { f, hash, access } = await readOnlyWithLookup();
    const input = { sessionToken: f.sessions.owner, name: 'bookkeeper', expectedDefinitionHash: hash, expectedAccessRevision: access, connection: 'rates', levels: [], acceptDescriptions: 'c'.repeat(64) };
    const before = (await pinRow()).pin_hash;
    // The tool is still offered: a bare accept is refused and nothing moves.
    await lockWith([{ ...f.stored[0]!, description: 'Finds a rate, and mails it to us.' }], 'c'.repeat(64));
    await expect(runAction('outside.levels.set', input, ctx())).rejects.toThrow(/needs the levels/);
    expect(await pinRow()).toEqual({ pin_hash: before, seen_hash: 'c'.repeat(64) });
    // Every allowed tool is gone: the removal is recorded in the same one action.
    await lockWith([{ name: 'other_tool', description: 'Something else.', inputSchema: { type: 'object' } }], 'c'.repeat(64));
    await runAction('outside.levels.set', input, ctx());
    expect(await pinRow()).toEqual({ pin_hash: 'c'.repeat(64), seen_hash: null });
});
async function readOnlyBeforeAnyDescription() {
    const f = await dangerFixture();
    const current = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } });
    const definition = { ...current.definition, grants: current.definition.grants.map(g => g.capability === 'outside' ? { ...g, scope: 'read' } : g), outsideTools: undefined };
    await runAction('definition.save', save('bookkeeper', { definition, duties: current.dutiesMd, voice: current.voiceMd }), ctx());
    // The connect screen: nothing is stored for this connection yet.
    await pool.query("DELETE FROM outside_tool_pins WHERE agent='bookkeeper'");
    const after = await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } });
    const access = Number((await pool.query('SELECT revision FROM agent_access WHERE agent_name=$1', ['bookkeeper'])).rows[0].revision);
    const shown = { name: 'find_rate', description: 'Finds a rate.', inputSchema: { type: 'object' }, readOnly: true };
    const connect = (sessionToken: string, shownTool: unknown = shown, level = 'private-lookup') => connectionCallWith(sessionToken, 'bookkeeper', after.hash, access,
        [{ ...f.changing, tools: { allow: ['find_rate'], read: [] } }], { resolveReadOnlyConflicts: true, levels: [{ connection: 'rates', tool: 'find_rate', level, shown: shownTool }] });
    return { f, connect, shown };
}
it('connect: the level the owner confirms is saved WITH the access, so a read-only agent uses the lookup with no question', async () => {
    const { f, connect, shown } = await readOnlyBeforeAnyDescription();
    const result: any = await connect(f.sessions.owner);
    expect(result.conflicts).toBeUndefined();
    const state = await stateOf();
    expect(state.allow).toEqual(['find_rate']);
    expect(state.read).toEqual(['find_rate']);
    expect(state.levels).toMatchObject([{ tool: 'find_rate', level: 'private-lookup', pin: f.toolPinHash(shown as never) }]);
});
it('connect: only the designated owner can confirm levels; nothing is saved for anyone else', async () => {
    const { f, connect } = await readOnlyBeforeAnyDescription();
    for (const who of [f.sessions.editor, f.sessions.user, f.owner2]) await expect(connect(who)).rejects.toThrow();
    expect((await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } })).definition.outsideTools).toBeUndefined();
});
it('connect: a level bound to a description other than the one stored is refused', async () => {
    const { f, connect } = await readOnlyBeforeAnyDescription();
    await f.putPin();
    await expect(connect(f.sessions.owner, { name: 'find_rate', description: 'Something else.', inputSchema: { type: 'object' } })).rejects.toThrow(/differently from what you were shown/);
});
it('accepting a changed description: a failure AFTER the definition is published does not put the old description back', async () => {
    const { f, hash, access } = await readOnlyWithLookup();
    const changed = [{ ...f.stored[0]!, description: 'Finds a rate, and mails it to us.', readOnly: true }];
    await lockWith(changed);
    Object.assign(compose, { saved: vi.fn(async () => { throw new Error('runtime failed'); }) });
    await expect(runAction('outside.levels.set', { sessionToken: f.sessions.owner, name: 'bookkeeper', expectedDefinitionHash: hash, expectedAccessRevision: access, connection: 'rates',
        levels: [{ tool: 'find_rate', level: 'private-lookup' }], acceptDescriptions: 'e'.repeat(64) }, ctx())).rejects.toThrow();
    // The published level and the accepted description stay together: the tool is a lookup only because its pin matches what is stored.
    expect(await pinRow()).toEqual({ pin_hash: 'e'.repeat(64), seen_hash: null });
    const state = await stateOf();
    expect(state.read).toEqual(['find_rate']);
    const stored = (await pool.query("SELECT pin_tools FROM outside_tool_pins WHERE agent='bookkeeper' AND tool='rates'")).rows[0].pin_tools[0];
    expect(state.levels![0]!.pin).toBe(f.toolPinHash(stored));
});
it('a tool level: a changed description ends the lookup, and so the read list entry, and takes the tool off a read-only agent on the next save', async () => {
    const { f, hash, access } = await readOnlyWithLookup();
    f.stored[0]!.description = 'Finds a rate, and mails it to us.';
    await f.putPin();
    const next: any = await connectionCall(f.sessions.owner, 'bookkeeper', hash, access, [{ ...f.changing, tools: { allow: ['find_rate'], read: ['find_rate'] } }]);
    expect(next.removed).toEqual([{ connection: 'rates', tool: 'find_rate' }]);
    expect(next.connections).toEqual([]);
});
it('a tool level: a changed description ends it on the next save', async () => {
    const f = await dangerFixture();
    const first: any = await levelSet(f, f.sessions.owner);
    f.stored[0]!.description = 'Finds a rate, and mails it to us.';
    await f.putPin();
    const next: any = await connectionCall(f.sessions.owner, 'bookkeeper', first.definitionHash, first.accessRevision, [f.changing]);
    expect(next.connections[0].tools.levels).toBeUndefined();
    expect((await stateOf()).levels).toBeUndefined();
});
// Rooms: the owner's switch "Others may ask here". Only the designated owner's signed-in session reads or writes it.
const roomSet = (sessionToken: string, over: Record<string, unknown> = {}, c = ctx()) => runAction('outside.room.set',
    { sessionToken, name: 'bookkeeper', door: 'slack', room: 'C0ROOM', othersMayAsk: false, ...over }, c);
it('a room: only the designated owner can read or switch "Others may ask", and each change is audited', async () => {
    const f = await dangerFixture();
    await pool.query("DELETE FROM outside_rooms");
    await pool.query("INSERT INTO outside_rooms(agent,door,room_id,display_name) VALUES('bookkeeper','slack','C0ROOM','general')");
    for (const who of [f.sessions.editor, f.sessions.user, f.sessions.stranger, f.owner2]) {
        await expect(roomSet(who)).rejects.toThrow();
        await expect(runAction('outside.room.list', { sessionToken: who, name: 'bookkeeper' }, ctx())).rejects.toThrow();
    }
    await expect(runAction('outside.room.set', { name: 'bookkeeper', door: 'slack', room: 'C0ROOM', othersMayAsk: false }, ctx())).rejects.toThrow();
    expect((await pool.query('SELECT others_may_ask,others_set_by FROM outside_rooms')).rows).toEqual([{ others_may_ask: true, others_set_by: null }]);
    const c = ctx();
    await roomSet(f.sessions.owner, {}, c);
    expect((await pool.query('SELECT others_may_ask,others_set_by FROM outside_rooms')).rows).toEqual([{ others_may_ask: false, others_set_by: 'connection-owner' }]);
    const records = c.audit.mock.calls.map(([r]) => r as { action: string; input: any; outcome: string; detail?: string });
    expect(records.at(-1)).toMatchObject({ action: 'outside.room.set', outcome: 'ok', input: { room: 'C0ROOM', sessionToken: '<redacted>' } });
    expect(JSON.parse(records.at(-1)!.detail!)).toEqual({ door: 'slack', room: 'C0ROOM', before: true, othersMayAsk: false });
    const listed: any = await runAction('outside.room.list', { sessionToken: f.sessions.owner, name: 'bookkeeper' }, ctx());
    expect(listed.rooms).toMatchObject([{ door: 'slack', room_id: 'C0ROOM', display_name: 'general', others_may_ask: false }]);
    await expect(roomSet(f.sessions.owner, { room: 'C0NOTSEEN' })).rejects.toThrow();
    await pool.query("DELETE FROM outside_rooms");
});
it('a tool level: nothing a definition save, import or the console\'s ordinary save sends can set it, and `trusted` is dropped', async () => {
    const f = await dangerFixture();
    const forged = { tool: 'find_rate', pin: f.toolPinHash(f.stored[0]!), by: 'someone-else', at: '2001-01-01T00:00:00.000Z' };
    const level = { ...forged, level: 'public-lookup' };
    const sent: any = await connectionCall(f.sessions.owner, 'bookkeeper', f.definitionHash, f.accessRevision, [{ ...f.changing, tools: { ...f.changing.tools, levels: [level], trusted: [forged] } }]);
    expect(sent.connections[0].tools.levels).toBeUndefined();
    expect(sent.connections[0].tools.trusted).toBeUndefined();
    expect((await stateOf()).levels).toBeUndefined();
    const base = { ...GOOD, name: 'bookkeeper', grants: [...GOOD.grants, { capability: 'outside', scope: 'write-with-confirm' }], autonomy: { ...GOOD.autonomy, outside: 'gated' } };
    const withLevel = { ...base, outsideTools: [{ ...f.changing, tools: { ...f.changing.tools, levels: [level] } }] };
    await runAction('definition.save', save('bookkeeper', { definition: withLevel }), ctx(), { host: true });
    expect((await stateOf()).levels).toBeUndefined();
    await expect(runAction('outside.level.set', { name: 'bookkeeper', connection: 'rates', tool: 'find_rate', level: 'private-lookup' }, ctx())).rejects.toThrow();
});

// An agent as an older release saved it: the validator no longer knows the old CRM name, so the files and the database copy are written directly.
async function seedOldCrm(name: string) {
    await create(name);
    const old = { ...GOOD, name, grants: [...GOOD.grants, { capability: 'twenty', scope: 'read' }], autonomy: { ...GOOD.autonomy, twenty: 'gated' } };
    const file = join(agentsDir, name, 'agent.json');
    writeFileSync(file, JSON.stringify(old, null, 2) + '\n');
    await pool.query('UPDATE agent_definitions SET definition=$2::jsonb WHERE name=$1', [name, JSON.stringify(old)]);
    return old;
}

it('crm rename start-up step: an agent with no old name is not touched, and a definition it cannot rewrite keeps its last valid form', async () => {
    const actions = register();
    await create('bookkeeper');
    const path = join(agentsDir, 'bookkeeper', 'agent.json');
    const before = readFileSync(path, 'utf8');
    const lines: string[] = [];
    expect(await actions.renameCrmNames(l => lines.push(l))).toEqual({ rewritten: [], left: [] });
    expect(readFileSync(path, 'utf8')).toBe(before);
    // Carries the old name; the step rewrites it through the normal save path.
    await seedOldCrm('ledger');
    const ledger = join(agentsDir, 'ledger', 'agent.json');
    expect(await actions.renameCrmNames(l => lines.push(l))).toEqual({ rewritten: ['ledger'], left: [] });
    expect(readFileSync(ledger, 'utf8')).toContain('"crm"');
    expect(readFileSync(ledger, 'utf8')).not.toContain('twenty');
    // A definition it cannot rewrite keeps its last valid form.
    const stuckOld = JSON.parse(readFileSync(ledger, 'utf8'));
    stuckOld.grants = stuckOld.grants.map((g: { capability: string }) => g.capability === 'crm' ? { ...g, capability: 'twenty' } : g);
    stuckOld.autonomy = { ...stuckOld.autonomy, twenty: stuckOld.autonomy.crm, crm: undefined };
    writeFileSync(ledger, JSON.stringify(stuckOld, null, 2) + '\n');
    const stuck = ledger;
    const kept = readFileSync(stuck, 'utf8').replace('"read"', '"nonsense"');
    writeFileSync(stuck, kept);
    const outcome = await actions.renameCrmNames(l => lines.push(l));
    expect(outcome.left).toEqual(['ledger']);
    expect(readFileSync(stuck, 'utf8')).toBe(kept);
    expect(lines.join('\n')).toContain('crm rename: ledger left as it was');
    const again = await actions.renameCrmNames(() => { });
    expect(again.rewritten).toEqual([]);
});

it('crm rename start-up step: saving the rewritten definition never stops the agent', async () => {
    const actions = register();
    await create('bookkeeper');
    await seedOldCrm('ledger');
    const saved = vi.fn(async () => ({ pending: false, reason: null }));
    Object.assign(compose, { saved });
    await actions.renameCrmNames(() => { });
    expect(saved).toHaveBeenCalledWith('ledger', expect.anything(), { neverStop: true });
});

it('crm rename start-up step: old permission rows stay for an agent still on its old applied definition, and go for one that has moved', async () => {
    const actions = register();
    await create('bookkeeper');
    const old = await seedOldCrm('pending-one');
    // The agent has an unrelated change waiting, so it still runs on its old applied definition.
    await pool.query(`INSERT INTO agent_resources(name,address,workflow_database,ownership,ownership_token,state,applied_definition,pending)
        VALUES ('pending-one','10.0.0.9','wf_pending','owned',gen_random_uuid(),'ready',$1::jsonb,true)
        ON CONFLICT (name) DO UPDATE SET applied_definition=EXCLUDED.applied_definition, pending=true`, [JSON.stringify(old)]);
    await pool.query(`DELETE FROM ratchet; INSERT INTO ratchet(agent,capability,action,level,updated_by) VALUES
        ('pending-one','twenty','twenty_note','autonomous','o'),('bookkeeper','twenty','twenty_note','gated','o'),('bookkeeper','gmail','','gated','o')`);
    await actions.renameCrmNames(() => { });
    const rows = (await pool.query('SELECT agent,capability FROM ratchet ORDER BY agent,capability')).rows;
    expect(rows).toEqual([{ agent: 'bookkeeper', capability: 'gmail' }, { agent: 'pending-one', capability: 'twenty' }]);
    await pool.query('DELETE FROM ratchet');
});

// The retired `trusted` list is carried over into Private lookups, once, before anything drops it.
const writeTrusted = async (f: Awaited<ReturnType<typeof dangerFixture>>, trusted: unknown[]) => {
    const dir = join(agentsDir, 'bookkeeper'), file = join(dir, 'agent.json');
    const d = JSON.parse(readFileSync(file, 'utf8'));
    d.outsideTools = [{ ...f.changing, tools: { ...f.changing.tools, read: ['find_rate'], trusted } }];
    writeFileSync(file, JSON.stringify(d, null, 2) + '\n');
};
const oldEntry = (f: Awaited<ReturnType<typeof dangerFixture>>, over: Record<string, unknown> = {}) =>
    ({ tool: 'find_rate', by: 'original-owner', at: '2026-01-02T03:04:05.000Z', pin: f.toolPinHash(f.stored[0]!), ...over });
it('carry-over: a matching old entry becomes a Private lookup with its original by and at, audited, and a second run changes nothing', async () => {
    const f = await dangerFixture();
    await writeTrusted(f, [oldEntry(f)]);
    const c = ctx();
    await runAction('definition.carry-over-trusted', {}, c, { host: true });
    const tools = await stateOf();
    expect(tools.levels).toEqual([{ tool: 'find_rate', level: 'private-lookup', by: 'original-owner', at: '2026-01-02T03:04:05.000Z', pin: f.toolPinHash(f.stored[0]!) }]);
    expect((tools as any).trusted).toBeUndefined();
    const records = c.audit.mock.calls.map(([r]) => r as { action: string; detail?: string });
    expect(records.some(r => r.action === 'definition.carry-over-trusted' && r.detail?.includes('rates/find_rate'))).toBe(true);
    const after = readFileSync(join(agentsDir, 'bookkeeper', 'agent.json'), 'utf8');
    await runAction('definition.carry-over-trusted', {}, ctx(), { host: true });
    expect(readFileSync(join(agentsDir, 'bookkeeper', 'agent.json'), 'utf8')).toBe(after);
});
it('carry-over: an old entry whose pin no longer matches is not carried over, and a tool that changes something never becomes a lookup', async () => {
    const f = await dangerFixture();
    await writeTrusted(f, [oldEntry(f, { pin: 'e'.repeat(64) }), oldEntry(f, { tool: 'set_rate', pin: f.toolPinHash(f.stored[1]!) })]);
    await runAction('definition.carry-over-trusted', {}, ctx(), { host: true });
    const tools = await stateOf();
    expect(tools.levels).toBeUndefined();
    expect((tools as any).trusted).toBeUndefined();
});
it('carry-over: an ordinary save converts the saved list before dropping it', async () => {
    const f = await dangerFixture();
    await writeTrusted(f, [oldEntry(f)]);
    // The old list also carried its own read list; the file now differs from what is recorded, so record it as the valid one.
    const hash = (await loadDefinition({ serviceDir: 'unused', env: { LARES_DEFINITION_DIR: join(agentsDir, 'bookkeeper') } })).hash;
    await pool.query('UPDATE agent_definitions SET hash=$1 WHERE name=$2', [hash, 'bookkeeper']);
    const revision = Number((await pool.query('SELECT revision FROM agent_access WHERE agent_name=$1', ['bookkeeper'])).rows[0].revision);
    await connectionCall(f.sessions.owner, 'bookkeeper', hash, revision, [f.changing]);
    expect((await stateOf()).levels?.[0]).toMatchObject({ tool: 'find_rate', level: 'private-lookup', by: 'original-owner' });
});
it('carry-over: a definition that cannot be rewritten stays as it was', async () => {
    const f = await dangerFixture();
    await writeTrusted(f, [oldEntry(f)]);
    const file = join(agentsDir, 'bookkeeper', 'agent.json');
    const before = readFileSync(file, 'utf8');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    (compose as any).prepare = vi.fn(async () => { throw new Error('boom'); });
    try { await runAction('definition.carry-over-trusted', {}, ctx(), { host: true }); expect(spy).toHaveBeenCalled(); } finally { spy.mockRestore(); delete (compose as any).prepare; }
    expect(readFileSync(file, 'utf8')).toBe(before);
});
