import { beforeAll, afterAll, it, expect } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { mkdtempSync, readFileSync, readdirSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureLedger } from '../lib/migration-ledger.js';
import { runMigrations } from '../lib/migration-runner.js';
import { quiet } from './helpers/quiet-pool.js';
let container: StartedPostgreSqlContainer, pool: Pool;
beforeAll(async () => { container = await new PostgreSqlContainer('pgvector/pgvector:pg16').start(); pool = quiet(new Pool({ connectionString: container.getConnectionUri() })); }, 120_000);
afterAll(async () => { await pool?.end(); await container?.stop(); });
const FILE = '047_crm_neutral_names.sql';
it('rewrites the database-only rows from the old CRM names, keeps levels, expires waiting cards, and is safe twice', async () => {
  const sql = join(__dirname, '../sql'), before = mkdtempSync(join(tmpdir(), 'crm-names-before-'));
  try {
    for (const file of readdirSync(sql).filter(f => f.endsWith('.sql') && f < FILE)) copyFileSync(join(sql, file), join(before, file));
    await ensureLedger(pool);
    expect((await runMigrations(pool, before)).refused).toEqual([]);
    await pool.query(`INSERT INTO ratchet(agent,capability,action,level,updated_by) VALUES
      ('a','twenty','','gated','o'),('a','twenty','twenty_note','autonomous','o'),
      ('a','twenty','twenty_create_opportunity','never','o'),('a','twenty','twenty_set_stage','autonomous','o'),
      ('a','crm','crm_note','gated','o'),('a','twenty','twenty_lookup','autonomous','o'),('a','gmail','','gated','o')`);
    // The owner had already chosen under the new key for one tool: that choice wins.
    await pool.query(`INSERT INTO ratchet(agent,capability,action,level,updated_by) VALUES ('b','twenty','twenty_note','autonomous','o'),('b','crm','crm_note','never','o')`);
    await pool.query(`INSERT INTO route_proposals(person_id,track_id,proposed_stage,signal_ref,confidence,home) VALUES ('p','t','s','r1',0.5,'twenty'),('p','t','s','r2',0.5,'vault:x')`);
    await pool.query(`INSERT INTO standing_facts(fact,category,source_turn,user_id,route_person_id,route_home,route_track_id,route_choice) VALUES ('f','c','t','u','p','twenty','t','never')`);
    await pool.query(`INSERT INTO approval_asks(request_id,call_id,agent,tool,payload_hash) VALUES ('r1','c1','a','twenty_note','h'),('r2','c2','a','gmail_send','h'),('r3','c3','a','twenty_set_stage','h')`);
    await pool.query(`UPDATE approval_asks SET answered_at=now(), outcome='approved' WHERE request_id='r3'`);
    // A waiting track card whose link carries the old home (its tool name is a track tool, not an old CRM tool).
    await pool.query(`INSERT INTO users (id, display_name, primary_email) VALUES ('u1','U','u1@example.test')`);
    await pool.query(`INSERT INTO approval_asks(request_id,call_id,agent,tool,payload_hash) VALUES ('r4','c4','a','track_add_item','h')`);
    await pool.query(`INSERT INTO route_proposal_approval_links(request_id,session_id,request_turn_sequence,member_id,door,audience_address,audience_access_revision,tool_name,call_id,payload_hash,person_id,home,track_id,proposed_stage,signal_ref)
      VALUES ('r4','s',0,'u1','slack','x',1,'track_add_item','c4',repeat('a',64),'p','twenty','t','s','r4')`);

    const upgrade = await runMigrations(pool, sql);
    expect(upgrade.refused).toEqual([]);
    expect(upgrade.applied).toContain(FILE);

    const levels = (await pool.query(`SELECT agent,capability,action,level FROM ratchet WHERE capability<>'twenty' ORDER BY agent,capability,action`)).rows;
    expect(levels).toEqual([
      { agent: 'a', capability: 'crm', action: '', level: 'gated' },
      { agent: 'a', capability: 'crm', action: 'crm_lookup', level: 'autonomous' },
      { agent: 'a', capability: 'crm', action: 'crm_note', level: 'gated' },
      { agent: 'a', capability: 'crm', action: 'track_add_item', level: 'never' },
      { agent: 'a', capability: 'crm', action: 'track_move_item', level: 'autonomous' },
      { agent: 'a', capability: 'gmail', action: '', level: 'gated' },
      { agent: 'b', capability: 'crm', action: 'crm_note', level: 'never' },
    ]);
    expect((await pool.query(`SELECT home FROM route_proposals ORDER BY signal_ref`)).rows.map(r => r.home)).toEqual(['crm', 'vault:x']);
    expect((await pool.query(`SELECT route_home FROM standing_facts`)).rows[0].route_home).toBe('crm');
    expect((await pool.query(`SELECT request_id,outcome FROM approval_asks ORDER BY request_id`)).rows).toEqual([
      { request_id: 'r1', outcome: 'expired' }, { request_id: 'r2', outcome: null }, { request_id: 'r3', outcome: 'approved' }, { request_id: 'r4', outcome: 'expired' }]);
    expect((await pool.query(`SELECT home FROM route_proposal_approval_links`)).rows[0].home).toBe('crm');

    // Running the file again changes nothing.
    const snapshot = JSON.stringify((await pool.query(`SELECT agent,capability,action,level FROM ratchet ORDER BY 1,2,3`)).rows);
    await pool.query(readFileSync(join(sql, FILE), 'utf8'));
    expect(JSON.stringify((await pool.query(`SELECT agent,capability,action,level FROM ratchet ORDER BY 1,2,3`)).rows)).toBe(snapshot);
    // The old rows stay next to the new ones; the keeper removes them once an agent has moved to the new definition.
    expect((await pool.query(`SELECT count(*)::int AS n FROM ratchet WHERE capability='twenty'`)).rows[0].n).toBe(6);
  } finally { rmSync(before, { recursive: true, force: true }); }
}, 120_000);
