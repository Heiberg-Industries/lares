// A Notion grant change with one agent, through the real credential runtime, activation, lifecycle and
// definition lock on a real database. Docker is faked as in lifecycle.test.ts, but it answers from the
// compose file the lifecycle wrote, so what it reports is what the keeper rendered.
//
// The grant runs inside the credential lock and restarts the agent through the lifecycle, which takes the
// same definition lock again. The two must share one database connection: on separate connections the
// inner wait never ends, the agent stays stopped and the journal stays half-way.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { parse } from 'yaml';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { loadDefinition } from '@lares/agent-kit/definition';
import { quiet } from './helpers/quiet-pool.js';
import { AgentLifecycle } from '../lib/lifecycle.js';
import type { LifecycleConfig } from '../lib/lifecycle-config.js';
import type { WorkflowDatabaseConnections, WorkflowPrivilegeContract } from '../lib/workflow-storage.js';
import type { DockerBoundary } from '../lib/docker.js';
import type { KeeperConfig } from '../lib/config.js';
import { CredentialActivation } from '../lib/credential-activation.js';
import { CredentialFiles } from '../lib/credential-files.js';
import { OwnedCredentialRuntime } from '../lib/credential-runtime.js';
import { PgCredentialStore } from '../lib/credential-store.js';
import { credentialConsumers } from '../lib/credential-consumers.js';
import { CREDENTIAL_SLOT, initialCredentialRecord } from '../lib/credential-state.js';
import { Credentials, registerCredentialActions } from '../lib/credentials.js';
import { resetActions, runAction } from '../lib/actions.js';

const repo = resolve('../..'), image = 'example/image@sha256:' + 'a'.repeat(64);
const admin = 'admin@example.invalid', revision = '33333333-3333-4333-8333-333333333333', agent = 'helper';
// Longer than a healthy grant takes here (well under a second), far shorter than the test's own limit.
const FINISHES_WITHIN_MS = 15_000;
let pg: StartedPostgreSqlContainer, pool: Pool, adminPool: Pool, root: string, config: LifecycleConfig, keeper: KeeperConfig;
// One fake container per agent: what compose said when it was (re)created, and whether it runs. Like Docker, a
// stopped container keeps the image and labels it was created with until it is created again.
let containers: Map<string, { running: boolean; service: any }>, events: string[];
// Set by a test to hold the Nth stop of an agent open, as a keeper that stops mid-change leaves it.
let holdStop: { at: number; gate: Promise<void> } | undefined, stops: number;
const running = (name: string) => containers.get(name)?.running === true;

const testWorkflowConnections: WorkflowDatabaseConnections = {
  provisioner: database => { const url = new URL(pg.getConnectionUri()); url.username = 'lares_workflow_provisioner'; url.password = 'test-only-provisioner'; url.pathname = `/${database}`; return quiet(new Pool({ connectionString: url.toString() })); },
  runtime: database => { const url = new URL(pg.getConnectionUri()); url.username = 'lares_workflow'; url.password = 'test-only-workflow'; url.pathname = `/${database}`; return quiet(new Pool({ connectionString: url.toString() })); },
};
const testWorkflowPrivileges: WorkflowPrivilegeContract = { apply: async () => {}, verify: async () => {}, assertProvisioner: async () => {}, assertRuntime: async () => {} };

const service = (name: string) => existsSync(config.composeFile) ? parse(readFileSync(config.composeFile, 'utf8')).services?.[`lares-${name}`] : undefined;
const mountsKey = (s: any) => !!s?.environment?.NOTION_TOKEN_FILE;
const notionMounted = (name: string) => mountsKey(containers.get(name)?.service);
const docker: DockerBoundary = {
  inventory: async () => ['172.18.0.1'],
  config: async () => { events.push('config'); },
  start: async name => { events.push('start:' + name); containers.set(name, { running: true, service: structuredClone(service(name)) }); },
  stop: async name => {
    events.push('stop:' + name); const c = containers.get(name); if (c) c.running = false;
    if (holdStop && ++stops === holdStop.at) await holdStop.gate;
  },
  remove: async name => { events.push('remove:' + name); containers.delete(name); },
  validateSquid: async () => {}, reloadSquid: async () => {}, firewall: async () => {},
  healthy: async () => true,
  inspect: async name => {
    const c = containers.get(name), s = c?.service;
    return { id: 'b'.repeat(64), running: c?.running === true, incarnation: s?.labels?.['lares.incarnation'] ?? null,
      notionRevision: s?.labels?.['lares.notion-revision'] ?? null, image: String(s?.image),
      mounts: mountsKey(s) ? [{ source: join(root, 'secrets', 'notion-token'), destination: '/run/secrets/notion-token' }] : [],
      addresses: c?.running ? [String(s?.networks?.[config.network]?.ipv4_address)] : [] };
  },
  credentialMounts: async () => [...containers.entries()].filter(([, c]) => mountsKey(c.service))
    .map(([name, c]) => ({ name, incarnation: c.service?.labels?.['lares.incarnation'] ?? null, owned: true })),
};

/** The parts of one keeper process. A second call is a keeper that started again: nothing in memory survives. */
function keeperProcess(db: Pool = pool) {
  // Runtime secrets the lifecycle would write; written here so the existence checks pass.
  const provision = (path: string) => { if (!existsSync(path)) writeFileSync(path, 'synthetic', { mode: 0o600 }); };
  const lifecycle = new AgentLifecycle(db, adminPool, config, { mode: 'overlay', agentsDir: keeper.agentsDir, secretsDir: keeper.secretsDir },
    docker, provision, () => {}, undefined, testWorkflowConnections, testWorkflowPrivileges);
  const store = new PgCredentialStore(db);
  lifecycle.setCredentialState(() => store.read());
  const files = new CredentialFiles(keeper.secretsDir, { uid: process.getuid!(), gid: process.getgid!() });
  const runtime = new OwnedCredentialRuntime(db, keeper, lifecycle, docker);
  resetActions();
  registerCredentialActions(new Credentials(keeper.credentials, store, files, grants => credentialConsumers(db, keeper, grants), undefined, new CredentialActivation(files, runtime)));
  return { lifecycle, store, runtime };
}
const ctx = { actor: admin, audit: async () => {} };
const status = async () => await runAction('credential.status', { slot: CREDENTIAL_SLOT }, ctx) as any;
function withinLimit<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not finish within ${FINISHES_WITHIN_MS} ms`)), FINISHES_WITHIN_MS); })])
    .finally(() => clearTimeout(timer));
}

beforeAll(async () => {
  pg = await new PostgreSqlContainer('pgvector/pgvector:pg16').start(); pool = quiet(new Pool({ connectionString: pg.getConnectionUri() }));
  await pool.query('CREATE ROLE lares_workflow_owner NOLOGIN NOINHERIT');
  await pool.query("CREATE ROLE lares_workflow_provisioner LOGIN NOINHERIT CREATEDB PASSWORD 'test-only-provisioner'");
  await pool.query('GRANT lares_workflow_owner TO lares_workflow_provisioner');
  await pool.query("CREATE ROLE lares_workflow LOGIN NOINHERIT PASSWORD 'test-only-workflow'");
  for (const name of ['001_baseline.sql', '007_member_identity_sessions.sql', '008_connected_accounts.sql', '012_connected_account_credentials.sql',
    '013_console_turn_authority.sql', '014_agent_access_grants.sql', '035_agent_provider_keys.sql', '039_outside_connectors.sql'])
    await pool.query(readFileSync(join(repo, 'services/box/sql', name), 'utf8'));
  await pool.query('CREATE DATABASE empty_workflow OWNER lares_workflow_owner');
  const template = quiet(new Pool({ connectionString: pg.getConnectionUri().replace(/\/[^/]+$/, '/empty_workflow') }));
  await template.query('CREATE SCHEMA workflow AUTHORIZATION lares_workflow_owner; CREATE TABLE workflow.memory(value text)');
  await template.query('ALTER TABLE workflow.memory OWNER TO lares_workflow_owner'); await template.end();
  await pool.query('ALTER DATABASE empty_workflow IS_TEMPLATE true');
  const url = new URL(pg.getConnectionUri()); url.username = 'lares_workflow_provisioner'; url.password = 'test-only-provisioner'; url.pathname = '/postgres';
  adminPool = quiet(new Pool({ connectionString: url.toString() }));
  await pool.query("INSERT INTO settings(key,value,updated_by) VALUES('models.alias_prefix','\"lares\"','test') ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value");
}, 120_000);
// A hung run keeps its connections checked out, so ending the pools would wait for ever: stop the database first.
afterAll(async () => { await pg?.stop(); await Promise.race([Promise.all([pool?.end(), adminPool?.end()]), new Promise(r => setTimeout(r, 2_000))]); });
beforeEach(async () => {
  for (const row of (await pool.query("SELECT datname FROM pg_database WHERE datname LIKE 'lares_%'")).rows) await pool.query(`DROP DATABASE "${row.datname}" WITH (FORCE)`);
  await pool.query('TRUNCATE agent_resources,agent_definitions,agent_doors,agent_door_connections,keeper_credentials CASCADE');
  root = realpathSync(mkdtempSync(join(tmpdir(), 'lares-credential-lock-')));
  for (const dir of ['agents', 'secrets', 'egress']) mkdirSync(join(root, dir));
  chmodSync(join(root, 'secrets'), 0o700);
  config = { network: 'test_default', subnet: '172.18.0.0/24', reservedAddresses: [], composeFile: join(root, 'compose.lares-agents.yaml'), egressDir: join(root, 'egress'),
    maintenanceAdmission: { hostDirectory: '/var/lib/lares-maintenance/admission', installationId: '11111111-1111-4111-8111-111111111111', epoch: 7 },
    imageByRole: { creative: image, 'chief-of-staff': image }, proxyContainer: 'lares-egress-proxy', squidImage: image, firewallImage: image,
    adminDb: { host: 'db', port: 5432, user: 'lares_workflow_provisioner', database: 'postgres', passwordFile: '/secret' }, workflowTemplate: 'empty_workflow', workflowOwner: 'lares_workflow_owner',
    runtime: { schedulesLive: false, databaseUrl: 'postgres://lares_app@db/domain', workflowServer: 'postgres://lares_workflow@db/', gatewayUrl: 'https://gateway.example.invalid', proxyUrl: 'http://proxy:8888',
      passwordFile: join(root, 'secrets', 'db'), workflowPasswordFile: join(root, 'secrets', 'workflow-db'), gatewayKeys: { [agent]: join(root, 'secrets', 'key') } },
    egress: { endpoints: {}, legacyConsumers: [], internalNetworks: ['172.18.0.0/24'], directDestinations: [], infrastructureHosts: ['gateway.example.invalid'] },
    bindings: { [agent]: { role: 'chief-of-staff', environment: {}, mounts: [], secrets: {} } }, installationPrepared: true } as unknown as LifecycleConfig;
  keeper = { agentsDir: join(root, 'agents'), secretsDir: join(root, 'secrets'), lifecycle: config,
    credentials: { administrator: admin, slot: CREDENTIAL_SLOT, binding: 'NOTION_TOKEN_FILE', prepared: true, inventoryComplete: true, retainedConsumers: [] } } as unknown as KeeperConfig;
  for (const file of ['db', 'workflow-db', 'key']) writeFileSync(join(root, 'secrets', file), 'synthetic', { mode: 0o600 });
  containers = new Map(); events = []; holdStop = undefined; stops = 0;
  // One ready chief of staff whose saved, applied and on-disk definitions agree, running without the key.
  const dir = join(keeper.agentsDir, agent); mkdirSync(dir);
  const template = JSON.parse(readFileSync(join(repo, 'packages/agent-kit/templates/chief-of-staff/agent.json'), 'utf8'));
  writeFileSync(join(dir, 'agent.json'), JSON.stringify({ ...template, name: agent, role: 'chief-of-staff', doors: [], grants: [], skills: [], autonomy: {} }));
  writeFileSync(join(dir, 'duties.md'), 'Synthetic duties.\n'); writeFileSync(join(dir, 'voice.md'), 'Synthetic voice.\n');
  const loaded = await loadDefinition({ serviceDir: dir, env: { LARES_DEFINITION_DIR: dir } });
  await pool.query("INSERT INTO agent_definitions(name,hash,definition,duties,voice,valid_at,status) VALUES($1,$2,$3::jsonb,$4,$5,now(),'valid')",
    [agent, loaded.hash, JSON.stringify(loaded.definition), loaded.dutiesMd, loaded.voiceMd]);
  // The installation's Notion key is applied, and no agent has it yet.
  const files = new CredentialFiles(keeper.secretsDir, { uid: process.getuid!(), gid: process.getgid!() });
  writeFileSync(files.activePath, 'synthetic-notion-key', { mode: 0o600 });
  const store = new PgCredentialStore(pool);
  await store.locked(async journal => journal.save(initialCredentialRecord(), { ...initialCredentialRecord(), phase: 'applied', activeRevision: revision, effectiveRevision: revision, grants: [] }));
  const { lifecycle } = keeperProcess();
  await lifecycle.create(agent, loaded.definition as never);
  expect(running(agent)).toBe(true); expect(notionMounted(agent)).toBe(false);
}, 60_000);
afterEach(() => { resetActions(); rmSync(root, { recursive: true, force: true }); });

it('switching an agent on for Notion restarts it with the key and finishes', async () => {
  keeperProcess();
  const before = await status();
  expect(before).toMatchObject({ state: 'applied', guidance: null, grants: [] });
  const preview = await runAction('credential.preview_grant', { slot: CREDENTIAL_SLOT, agent, purpose: 'clipping' }, ctx) as any;
  events = [];
  await withinLimit(runAction('credential.grant', { slot: CREDENTIAL_SLOT, expectedRevision: before.revision, expectedActiveRevision: revision,
    inventoryRevision: preview.inventoryRevision, confirmRestart: true, agent, purpose: 'clipping' }, ctx), 'the grant');
  // Stopped before the key moves, then rendered and started once with it.
  expect(events.filter(e => e.startsWith('start:'))).toEqual([`start:${agent}`]); expect(events.at(-1)).toBe(`start:${agent}`);
  expect(events.indexOf(`stop:${agent}`)).toBeLessThan(events.indexOf(`start:${agent}`));
  expect(running(agent)).toBe(true);
  expect(notionMounted(agent)).toBe(true); expect(containers.get(agent)!.service.labels['lares.notion-revision']).toBe(revision);
  expect(await status()).toMatchObject({ state: 'applied', guidance: null, grants: [{ agent, purposes: ['clipping'] }] });
  // The definition lock is free again: a later definition change is not kept waiting.
  const probe = await pool.connect();
  try { expect((await probe.query('SELECT pg_try_advisory_lock(1279349317,12) AS ok')).rows[0].ok).toBe(true); await probe.query('SELECT pg_advisory_unlock(1279349317,12)'); }
  finally { probe.release(); }
}, 30_000);

it('a grant that meets other agent work is refused at once, before anything is stopped or written', async () => {
  keeperProcess();
  const before = await status();
  const preview = await runAction('credential.preview_grant', { slot: CREDENTIAL_SLOT, agent, purpose: 'clipping' }, ctx) as any;
  // Another keeper session holds the definition lock (an agent being saved or applied).
  const other = await pool.connect();
  try {
    await other.query('SELECT pg_advisory_lock(1279349317,12)');
    events = []; const started = Date.now();
    await expect(runAction('credential.grant', { slot: CREDENTIAL_SLOT, expectedRevision: before.revision, expectedActiveRevision: revision,
      inventoryRevision: preview.inventoryRevision, confirmRestart: true, agent, purpose: 'clipping' }, ctx)).rejects.toThrow('Agent changes in progress; refresh status before Apply');
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(events).toEqual([]); expect(running(agent)).toBe(true);
    const journal = await new PgCredentialStore(pool).read();
    expect(journal).toMatchObject({ version: before.revision, phase: 'applied' }); expect(journal.activationIntent ?? null).toBeNull();
  } finally { await other.query('SELECT pg_advisory_unlock(1279349317,12)'); other.release(); }
}, 30_000);

it('a grant cut off by a keeper restart after the agent was stopped is put back by host recovery on the next release, and the agent runs again', async () => {
  // The keeper that is cut off: its own database sessions, so ending them is what a restart does to it.
  const cutOff = quiet(new Pool({ connectionString: pg.getConnectionUri(), application_name: 'keeper-cut-off' }));
  keeperProcess(cutOff);
  const before = await status();
  const preview = await runAction('credential.preview_grant', { slot: CREDENTIAL_SLOT, agent, purpose: 'clipping' }, ctx) as any;
  // The second stop is the restart step's own; it does not come back, as on the server.
  let endProcess!: (error: Error) => void;
  holdStop = { at: 2, gate: new Promise<void>((_, reject) => { endProcess = reject; }) };
  const grant = runAction('credential.grant', { slot: CREDENTIAL_SLOT, expectedRevision: before.revision, expectedActiveRevision: revision,
    inventoryRevision: preview.inventoryRevision, confirmRestart: true, agent, purpose: 'clipping' }, ctx).catch((error: unknown) => error);
  for (let i = 0; stops < 2; i++) { if (i > 200) throw new Error('the grant never reached the restart step'); await new Promise(r => setTimeout(r, 25)); }
  // The keeper process ends: Postgres closes its sessions, so nothing it still had in hand can be written.
  await pool.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name='keeper-cut-off'");
  endProcess(new Error('keeper process ended'));
  await grant; await cutOff.end().catch(() => {});
  const left = await new PgCredentialStore(pool).read();
  expect(left).toMatchObject({ phase: 'applying', activationIntent: { prepared: true, finishing: false, grantChange: { agent, to: true } } });
  expect(running(agent)).toBe(false);

  // The next release is installed: new role images, and the keeper starts again with nothing in memory.
  const nextImage = 'example/image@sha256:' + 'c'.repeat(64);
  config.imageByRole = { creative: nextImage, 'chief-of-staff': nextImage };
  keeperProcess();
  const stuck = await status();
  expect(stuck).toMatchObject({ state: 'recovery-required', guidance: 'inspect-journal' });
  // Only from the host: the console cannot reach it.
  await expect(runAction('credential.recover', { slot: CREDENTIAL_SLOT, expectedRevision: stuck.revision }, ctx)).rejects.toThrow();
  events = [];
  const logged = vi.spyOn(console, 'error'), lines: string[] = [];
  const recovered = await withinLimit(runAction('credential.recover', { slot: CREDENTIAL_SLOT, expectedRevision: stuck.revision },
    { actor: 'host', audit: async () => {} }, { host: true }), 'recovery')
    .finally(() => { lines.push(...logged.mock.calls.map(call => String(call[0]))); logged.mockRestore(); }) as any;
  expect(lines).toContain(
    `keeper: the interrupted Notion key grant was made on an earlier release; the agents it touched are unchanged (${agent}), so recovery goes on with this release's settings`);
  expect(recovered).toMatchObject({ state: 'applied', grants: [], rollback: [{ name: agent, state: 'complete' }] });
  expect(running(agent)).toBe(true); expect(notionMounted(agent)).toBe(false);
  expect(containers.get(agent)!.service.image).toBe(nextImage);
  expect(events.at(-1)).toBe(`start:${agent}`);
  expect(await status()).toMatchObject({ state: 'applied', guidance: null, grants: [] });
  // Switching it on again now works on the new release.
  const again = await runAction('credential.preview_grant', { slot: CREDENTIAL_SLOT, agent, purpose: 'clipping' }, ctx) as any;
  await withinLimit(runAction('credential.grant', { slot: CREDENTIAL_SLOT, expectedRevision: (await status()).revision, expectedActiveRevision: revision,
    inventoryRevision: again.inventoryRevision, confirmRestart: true, agent, purpose: 'clipping' }, ctx), 'the second grant');
  expect(running(agent)).toBe(true); expect(notionMounted(agent)).toBe(true);
}, 60_000);
