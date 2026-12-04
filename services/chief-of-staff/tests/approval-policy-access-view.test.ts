/** A waiting approval card binds the access view of the agent's definition (ADR-0036 rule 7), on real storage:
 *  a talk-only edit between the card and the answer keeps every card kind's policy fingerprint, and any "may use"
 *  edit, a run-without-asking switch included, changes it, so the answer fails as before. No installation data. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { getPool, closePool } from '@lares/agent-kit/db';
import { PgGrantStore } from '@lares/agent-kit/grant-store';
import { accessHashOf, hashOf, parseDefinition } from '@lares/agent-kit/definition';
import { payloadFingerprint } from '@lares/agent-kit/approval-ledger';
import { outsideApprovalAdapter } from '@lares/agent-kit/outside-approval';
import type { ExactApprovalAdapter } from '@lares/agent-kit/approval-execution';
import { deadlineApprovalAdapter } from '../lib/deadlines-store.js';
import { tracksApprovalAdapter, twentyTracksApprovalAdapter } from '../lib/tracks-approval.js';
import { calendarApprovalAdapter } from '../lib/calendar-approval.js';
import { vaultNoteApprovalAdapter } from '../lib/vault-note-write.js';
import { requirePersonalSendPolicy } from '../lib/personal-send.js';

const inc = '11111111-1111-4111-8111-111111111111';
const env = { LARES_AGENT_NAME: 'helper', LARES_AGENT_INCARNATION: inc, AGENT_OWNER_USER_ID: 'member-a' };
const base = {
  name: 'helper', model: 'fixture-brain', persona: 'voice.md', role: 'chief-of-staff', channels: [], skills: [],
  description: 'Keeps the office running',
  grants: [
    { capability: 'deadline', scope: 'write-with-confirm' }, { capability: 'vault', scope: 'write-with-confirm', areas: ['private', 'shared'] },
    { capability: 'twenty', scope: 'write-with-confirm' }, { capability: 'calendar', scope: 'write-with-confirm' },
    { capability: 'personal_mailbox', scope: 'write-with-confirm' }, { capability: 'outside', scope: 'read' },
  ],
  autonomy: { deadline: 'gated', vault: 'gated', twenty: 'gated', calendar: 'gated', personal_mailbox: 'gated', outside: 'gated' },
  outsideTools: [{ name: 'mail', url: 'https://mail.example.com/mcp', description: 'Mail tools', token: true, tools: { allow: ['search'], read: ['search'] } }],
};
type Def = typeof base & Record<string, unknown>;
const PIN = 'c'.repeat(64);

/** A save as the keeper makes one: the stored definition, both fingerprints, and the applied definition the policies read. */
async function save(definition: Def): Promise<void> {
  const parsed = parseDefinition(definition), loaded = { definition: parsed, dutiesMd: '', voiceMd: '' };
  await getPool().query('UPDATE agent_definitions SET definition=$1::jsonb,hash=$2,access_hash=$3 WHERE name=$4',
    [JSON.stringify(parsed), hashOf(loaded), accessHashOf(loaded), 'helper']);
  await getPool().query("UPDATE agent_resources SET applied_definition=$1::jsonb WHERE name='helper'", [JSON.stringify(parsed)]);
}
/** The personal-mail policy is read on its own transaction, as its caller does. */
const personalMail = async () => {
  const db = await getPool().connect();
  try { await db.query('BEGIN'); const value = await requirePersonalSendPolicy(db, 'helper', inc, 'member-a'); await db.query('COMMIT'); return value; }
  finally { db.release(); }
};
const adapterPolicy = (adapter: ExactApprovalAdapter) => () => adapter.readPolicyHash(getPool() as never, 'helper', inc);
const CARDS: [string, () => Promise<string>][] = [
  ['outside tool', adapterPolicy(outsideApprovalAdapter('mail', 'search'))],
  ['note write', adapterPolicy(vaultNoteApprovalAdapter)],
  ['tracks change', adapterPolicy(tracksApprovalAdapter)],
  ['company CRM track', adapterPolicy(twentyTracksApprovalAdapter)],
  ['calendar change', adapterPolicy(calendarApprovalAdapter)],
  ['deadline dismissal', adapterPolicy(deadlineApprovalAdapter)],
  ['personal mail', personalMail],
];

let container: StartedPostgreSqlContainer;
const sqlDir = new URL('../../box/sql/', import.meta.url);
beforeAll(async () => {
  container = await new PostgreSqlContainer('pgvector/pgvector:pg16').start();
  vi.stubEnv('DATABASE_URL', container.getConnectionUri());
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  const db = getPool(); db.on('error', () => undefined); db.on('connect', c => c.on('error', () => undefined));
  for (const f of readdirSync(sqlDir).filter(n => /^\d{3}_.*\.sql$/.test(n)).sort()) await db.query(readFileSync(new URL(f, sqlDir), 'utf8'));
  await db.query("INSERT INTO orgs(id,display_name) VALUES('fixture-org','Fixture'); INSERT INTO users(id,display_name,org_id,org_role,status) VALUES('member-a','A','fixture-org','owner','active')");
  await db.query("INSERT INTO agent_definitions(name,definition,hash,status) VALUES('helper',$1,'fixture-hash','valid')", [base]);
  await db.query("INSERT INTO agent_resources(name,address,workflow_database,ownership,ownership_token,runtime_control_token,state,pending,applied_definition) VALUES('helper','172.30.0.99','fixture','owned',$1,$1,'ready',false,$2)", [inc, base]);
  await db.query("INSERT INTO org_member_policy(user_id,allowed_capabilities) VALUES('member-a',NULL)");
  await new PgGrantStore(db).adoptAgent('member-a', { agentName: 'helper', expectedDefinitionHash: 'fixture-hash' }, { designatedOwnerMemberId: 'member-a' });
}, 120_000);
afterAll(async () => { await closePool(); await container?.stop(); vi.unstubAllEnvs(); });
beforeEach(async () => { await save(base); });

describe.each(CARDS)('a waiting %s card', (_kind, policy) => {
  it('keeps its policy through a talk-only edit (description, language, display name)', async () => {
    const before = await policy();
    await save({ ...base, description: 'Runs the office, and the diary', language: 'nb', display: 'Office' });
    expect(await policy()).toBe(before);
  });
  it('loses its policy on a "may use" edit (a grant widened)', async () => {
    const before = await policy();
    await save({ ...base, grants: [...base.grants, { capability: 'signals', scope: 'read' }] });
    expect(await policy()).not.toBe(before);
  });
  it('loses its policy when a run-without-asking switch is turned on, though the whole hash leaves switches out', async () => {
    const before = await policy(), hashBefore = (await getPool().query("SELECT hash FROM agent_definitions WHERE name='helper'")).rows[0].hash;
    const [entry] = base.outsideTools;
    await save({ ...base, outsideTools: [{ ...entry!, tools: { ...entry!.tools, trusted: [{ tool: 'search', by: 'member-a', at: '2026-12-03T10:00:00.000Z', pin: PIN }] } }] });
    expect((await getPool().query("SELECT hash FROM agent_definitions WHERE name='helper'")).rows[0].hash).toBe(hashBefore);
    expect(await policy()).not.toBe(before);
  });
  it('made before the agent had an access fingerprint, no longer matches once it has one (fails closed)', async () => {
    await getPool().query("UPDATE agent_definitions SET access_hash=NULL WHERE name='helper'");
    const before = await policy();
    await save(base);
    expect(await policy()).not.toBe(before);
  });
});

it('a card written under the old fingerprint does not match the new one (each policy name moved to a new version)', async () => {
  const row = (await getPool().query("SELECT r.applied_definition,a.hash FROM agent_resources r JOIN agent_definitions a ON a.name=r.name WHERE r.name='helper'")).rows[0];
  const definition = parseDefinition(row.applied_definition);
  // The old tracks and note fingerprints had no board inputs, so they can be rebuilt exactly here.
  expect(await adapterPolicy(tracksApprovalAdapter)()).not.toBe(payloadFingerprint('tracks-write-policy-v1', { definition, hash: row.hash }));
  expect(await adapterPolicy(vaultNoteApprovalAdapter)()).not.toBe(payloadFingerprint('vault-note-write-policy-v1', { definition, hash: row.hash }));
  // Even with no access fingerprint (the old inputs exactly), the new name alone keeps an old card from matching.
  await getPool().query("UPDATE agent_definitions SET access_hash=NULL WHERE name='helper'");
  expect(await adapterPolicy(tracksApprovalAdapter)()).not.toBe(payloadFingerprint('tracks-write-policy-v1', { definition, hash: row.hash }));
  expect(await adapterPolicy(vaultNoteApprovalAdapter)()).not.toBe(payloadFingerprint('vault-note-write-policy-v1', { definition, hash: row.hash }));
});
