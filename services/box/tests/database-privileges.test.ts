import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool, type PoolClient } from "pg";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { quietPool } from "./helpers/quiet-pool.js";
import { PgBudgetAdmissionStore } from "@lares/agent-kit/budget-admission-store";
import { ENGINE_TABLE_PRIVILEGES, provisionEngineDatabasePrivileges, refreshEngineDatabasePrivileges, diagnosticLoginState } from "../lib/database-privileges.js";
import { MEMBER_SCOPE, tablesInBoxSql } from "../lib/member-scope.js";
import { LEDGER_DDL } from "../lib/migration-ledger.js";

const sqlDir = new URL("../sql/", import.meta.url);
const sqlPath = (name: string) => new URL(name, sqlDir);
const appPassword = Buffer.from("app-role-test-password-0123456789abcd");
const financialPassword = Buffer.from("financial-role-test-password-0123456789");
const outsideCustodyPassword = Buffer.from("outside-custody-role-test-password-0123");
let container: StartedPostgreSqlContainer;
let admin: Pool;
let app: Pool;
let financial: Pool;
let outsideCustody: Pool;

async function expectDenied(query: () => Promise<unknown>): Promise<void> {
  try {
    await query();
    expect.fail("expected PostgreSQL to reject the operation");
  } catch (error) {
    expect((error as { code?: string }).code).toBe("42501");
  }
}

function loginPool(role: string, password: Buffer): Pool {
  const connection = new URL(container.getConnectionUri());
  connection.username = role;
  connection.password = password.toString("ascii");
  return quietPool({ connectionString: connection.toString(), max: 3 });
}

async function expectProvisionRefused(): Promise<void> {
  const operator = await admin.connect();
  try {
    await expect(provisionEngineDatabasePrivileges(operator, {
      expectedDatabase: container.getDatabase(),
      passwords: { application: appPassword, financial: financialPassword, outsideCustody: outsideCustodyPassword },
    })).rejects.toThrow("Database privilege setup could not be confirmed; inspect the database before retrying.");
  } finally { operator.release(); }
}

const financialTables = ["budget_accounts", "budget_windows", "budget_gateway_bindings", "budget_attempts", "budget_gateway_grants", "budget_financial_checkpoints"];
const outsideCustodyAuthorityTables = [
  "orgs", "users", "org_member_policy", "agent_definitions", "agent_access", "resource_grants",
  "agent_resources", "console_session_bindings", "console_vault_source_captures",
  "vault_areas", "vault_backing_stores",
];
const outsideCustodyUpdateColumns: Readonly<Record<string, readonly string[]>> = {
  orgs: ["created_at"],
  users: ["created_at"],
  org_member_policy: ["outside_custody_lock"],
  agent_definitions: ["checked_at"],
  agent_access: ["agent_name"],
  resource_grants: ["created_at"],
  agent_resources: ["updated_at"],
  console_session_bindings: ["created_at", "revoked_at"],
  member_sessions: ["created_at"],
  vault_areas: ["created_at"],
  vault_backing_stores: ["created_at"],
  outside_custody_accounts: ["generation", "active_revision", "candidate_revision", "consent_generation", "state", "updated_at", "connection_name"],
  outside_execution_approvals: ["consumed_at"],
  private_metadata_devices: ["state", "revoked_at"],
};
const outsideCustodySelectColumns: Readonly<Record<string, readonly string[]>> = {
  member_sessions: ["member_id", "token_hash", "expires_at", "revoked_at"],
};
const financialCustodySelectColumns: Readonly<Record<string, readonly string[]>> = {
  outside_custody_accounts: ["owner_member_id", "resource_id"],
  outside_custody_revisions: ["owner_member_id"],
  outside_custody_operations: ["owner_member_id"],
};

async function removeTestOwnedOutsideCustodyGrants(): Promise<void> {
  const database = container.getDatabase().replaceAll('"', '""');
  await admin.query(`REVOKE CONNECT ON DATABASE "${database}" FROM lares_outside_custody`);
  await admin.query("REVOKE USAGE ON SCHEMA public FROM lares_outside_custody");
  for (const name of ["pg_advisory_lock", "pg_advisory_lock_shared", "pg_try_advisory_lock", "pg_try_advisory_lock_shared", "pg_advisory_xact_lock", "pg_advisory_xact_lock_shared", "pg_try_advisory_xact_lock", "pg_try_advisory_xact_lock_shared"]) {
    for (const args of ["bigint", "integer,integer"]) await admin.query(`REVOKE EXECUTE ON FUNCTION pg_catalog.${name}(${args}) FROM lares_outside_custody`);
  }
  for (const table of ENGINE_TABLE_PRIVILEGES.outsideCustody) {
    await admin.query(`REVOKE SELECT, INSERT, DELETE ON TABLE public."${table}" FROM lares_outside_custody`);
  }
  for (const table of outsideCustodyAuthorityTables) {
    await admin.query(`REVOKE SELECT ON TABLE public."${table}" FROM lares_outside_custody`);
  }
  for (const [table, columns] of Object.entries(outsideCustodyUpdateColumns)) {
    await admin.query(`REVOKE UPDATE (${columns.map((column) => `"${column}"`).join(", ")}) ON TABLE public."${table}" FROM lares_outside_custody`);
  }
  for (const [table, columns] of Object.entries(outsideCustodySelectColumns)) {
    await admin.query(`REVOKE SELECT (${columns.map((column) => `"${column}"`).join(", ")}) ON TABLE public."${table}" FROM lares_outside_custody`);
  }
  for (const [table, columns] of Object.entries(financialCustodySelectColumns)) {
    await admin.query(`REVOKE SELECT (${columns.map((column) => `"${column}"`).join(", ")}) ON TABLE public."${table}" FROM lares_financial`);
  }
}

beforeAll(async () => {
  container = await new PostgreSqlContainer("pgvector/pgvector:pg16").start();
  admin = quietPool({ connectionString: container.getConnectionUri(), max: 4 });
  const files = readdirSync(sqlPath(".")).filter((name) => /^\d+.*\.sql$/.test(name)).sort((a, b) => Number(a.match(/^\d+/)![0]) - Number(b.match(/^\d+/)![0]) || a.localeCompare(b));
  for (const file of files) await admin.query(readFileSync(sqlPath(file), "utf8"));
  await admin.query(LEDGER_DDL);
  const triggerShape = (await admin.query(`SELECT
    count(*) FILTER (WHERE pns.nspname<>'public') AS wrong_namespace,
    count(*) FILTER (WHERE t.tgqual IS NOT NULL) AS conditions,
    count(*) FILTER (WHERE t.tgnargs<>0) AS argument_count,
    count(*) FILTER (WHERE COALESCE(octet_length(t.tgargs),0)<>0) AS argument_bytes,
    count(*) FILTER (WHERE t.tgconstraint<>0) AS constraint_triggers,
    count(*) FILTER (WHERE t.tgdeferrable OR t.tginitdeferred) AS deferred_triggers,
    count(*) FILTER (WHERE ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum=ANY(t.tgattr) ORDER BY a.attname) <>
      CASE t.tgname WHEN 'personal_account_history_guard' THEN ARRAY['generation','status']::text[]
                    WHEN 'definition_agent_access_guard' THEN ARRAY['access_hash','hash','status']::text[]
                    WHEN 'studio_runs_owner_guard' THEN ARRAY['owner_member_id']::text[] ELSE ARRAY[]::text[] END) AS column_filters
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_namespace pns ON pns.oid=p.pronamespace
    WHERE n.nspname='public' AND NOT t.tgisinternal
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid='pg_trigger'::regclass AND d.objid=t.oid AND d.deptype='e')`)).rows[0];
  expect(Object.fromEntries(Object.entries(triggerShape).map(([key, value]) => [key, Number(value)]))).toEqual({ wrong_namespace: 0, conditions: 0, argument_count: 0, argument_bytes: 0, constraint_triggers: 0, deferred_triggers: 0, column_filters: 0 });
  const operator = await admin.connect();
  try {
    expect(await provisionEngineDatabasePrivileges(operator, {
      expectedDatabase: container.getDatabase(),
      passwords: { application: appPassword, financial: financialPassword, outsideCustody: outsideCustodyPassword },
    })).toEqual({ status: "applied" });
    expect(await provisionEngineDatabasePrivileges(operator, {
      expectedDatabase: container.getDatabase(),
      passwords: { application: Buffer.from("different-app-password-0123456789abcd"), financial: Buffer.from("different-fin-password-0123456789abcd"), outsideCustody: Buffer.from("different-outside-password-0123456789abcd") },
    })).toEqual({ status: "verified" });
    await removeTestOwnedOutsideCustodyGrants();
    await admin.query("DROP ROLE lares_outside_custody");
    await expectProvisionRefused();
    expect(await provisionEngineDatabasePrivileges(operator, {
      expectedDatabase: container.getDatabase(),
      passwords: { application: appPassword, financial: financialPassword, outsideCustody: outsideCustodyPassword },
      prepareOutsideCustodyRole: true,
    })).toEqual({ status: "applied" });
  } finally { operator.release(); }
  app = loginPool("lares_app", appPassword);
  financial = loginPool("lares_financial", financialPassword);
  outsideCustody = loginPool("lares_outside_custody", outsideCustodyPassword);
}, 180_000);

afterAll(async () => {
  await Promise.all([app?.end(), financial?.end(), outsideCustody?.end(), admin?.end()]);
  await container?.stop();
});

describe("engine database privilege foundation", () => {
  it("grants live revision deletion only to the isolated custody role",async()=>{
    expect((await outsideCustody.query(`SELECT has_table_privilege(current_user,'outside_custody_revisions','DELETE') AS revisions,
      has_table_privilege(current_user,'outside_custody_accounts','DELETE') AS accounts,
      has_table_privilege(current_user,'outside_custody_operations','DELETE') AS receipts,
      has_table_privilege(current_user,'outside_execution_approvals','DELETE') AS approvals`)).rows[0])
      .toEqual({revisions:true,accounts:false,receipts:false,approvals:false});
    expect((await outsideCustody.query('DELETE FROM outside_custody_revisions WHERE false')).rowCount).toBe(0);
    await expectDenied(()=>outsideCustody.query('DELETE FROM outside_custody_operations WHERE false'));
    await expectDenied(()=>outsideCustody.query('DELETE FROM outside_custody_accounts WHERE false'));
    await expectDenied(()=>app.query('DELETE FROM outside_custody_revisions WHERE false'));
  });

  it("keeps Mac private metadata hashes inside the custody role and binds them to member-owned accounts",async()=>{
    await admin.query("INSERT INTO orgs(id,display_name) VALUES('mac-meta-org','Metadata fixture')");
    await admin.query("INSERT INTO users(id,display_name,org_id,org_role,status) VALUES('mac-meta-member','Fixture member','mac-meta-org','member','active')");
    await admin.query("INSERT INTO agent_definitions(name,definition,hash,status) VALUES('mac-meta-agent','{}','fixture','valid')");
    await admin.query(`INSERT INTO agent_access(agent_name,owner_member_id,organisation_id,revision)
      VALUES('mac-meta-agent','mac-meta-member','mac-meta-org',1)`);
    await admin.query(`INSERT INTO connected_accounts(id,owner_member_id,connector_id,provider_issuer,provider_subject,provider_label,status)
      VALUES('00000000-0000-4000-8000-000000000801','mac-meta-member','lares-private-metadata-v1','lares-private-metadata-v1','dataset-account','Private metadata','ok')`);
    await admin.query(`INSERT INTO connected_resource_bindings(id,owner_member_id,connected_account_id,resource_kind,external_id,provider_label)
      VALUES('00000000-0000-4000-8000-000000000802','mac-meta-member','00000000-0000-4000-8000-000000000801','dataset','dataset-id','Private metadata dataset')`);
    await admin.query(`INSERT INTO outside_custody_accounts(account_id,owner_member_id,resource_id,connection_name,consent_generation,state)
      VALUES('00000000-0000-4000-8000-000000000803','mac-meta-member','mac-meta-agent','mac-private-metadata',1,'active')`);
    await admin.query(`INSERT INTO private_metadata_devices(id,owner_member_id,connected_account_id,dataset_resource_id,dataset_id,agent_name,
      connection_name,custody_account_id,descriptor_fingerprint,descriptor_json,consent_operation_id,consent_session_id,consent_json,
      upload_token_hash,read_token_hash,generation,connected_account_generation,state)
      VALUES('00000000-0000-4000-8000-000000000804','mac-meta-member','00000000-0000-4000-8000-000000000801',
      '00000000-0000-4000-8000-000000000802','dataset-id','mac-meta-agent','mac-private-metadata','00000000-0000-4000-8000-000000000803',
      decode(repeat('a',64),'hex'),'{}','00000000-0000-4000-8000-000000000805','session-hash','{}',decode(repeat('b',64),'hex'),
      decode(repeat('c',64),'hex'),1,0,'active')`);
    expect((await outsideCustody.query(`SELECT dataset_id FROM private_metadata_devices WHERE id='00000000-0000-4000-8000-000000000804'`)).rows[0])
      .toEqual({dataset_id:'dataset-id'});
    expect((await outsideCustody.query(`UPDATE private_metadata_devices SET state='revoked',revoked_at=clock_timestamp()
      WHERE id='00000000-0000-4000-8000-000000000804'`)).rowCount).toBe(1);
    await expectDenied(()=>outsideCustody.query("UPDATE private_metadata_devices SET upload_token_hash=upload_token_hash WHERE false"));
    await expectDenied(()=>outsideCustody.query("SELECT * FROM connected_accounts"));
    await expectDenied(()=>app.query("SELECT * FROM private_metadata_devices"));
    await expectDenied(()=>app.query("SELECT upload_token_hash FROM private_metadata_devices"));
    expect((await financial.query(`SELECT has_table_privilege(current_user,'private_metadata_devices','DELETE') AS erase,
      has_column_privilege(current_user,'private_metadata_devices','owner_member_id','SELECT') AS owner_filter,
      has_column_privilege(current_user,'private_metadata_devices','upload_token_hash','SELECT') AS token_read`)).rows[0])
      .toEqual({erase:true,owner_filter:true,token_read:false});
    expect((await financial.query("DELETE FROM private_metadata_devices WHERE owner_member_id='mac-meta-member'")).rowCount).toBe(1);
  });

  it("lets admission read which provider key an agent uses and nothing more",async()=>{
    await admin.query("INSERT INTO agent_definitions(name,definition,hash,status) VALUES('key-fixture-agent','{}','fixture','valid')");
    expect((await app.query("INSERT INTO agent_provider_keys(agent,revision,state,set_by) VALUES('key-fixture-agent','00000000-0000-4000-8000-000000000901','active','host')")).rowCount).toBe(1);
    expect((await financial.query("SELECT agent,revision,state FROM agent_provider_keys WHERE agent='key-fixture-agent'")).rows)
      .toEqual([{agent:'key-fixture-agent',revision:'00000000-0000-4000-8000-000000000901',state:'active'}]);
    await expectDenied(()=>financial.query("SELECT * FROM agent_provider_keys"));
    await expectDenied(()=>financial.query("SELECT set_by FROM agent_provider_keys"));
    await expectDenied(()=>financial.query("UPDATE agent_provider_keys SET state='candidate'"));
    await expectDenied(()=>financial.query("DELETE FROM agent_provider_keys"));
    await expectDenied(()=>outsideCustody.query("SELECT agent FROM agent_provider_keys"));
    expect((await app.query("DELETE FROM agent_provider_keys WHERE agent='key-fixture-agent'")).rowCount).toBe(1);
  });

  it("gives the diagnostic login a read of non-secret columns and no secret column, no write and no function", async () => {
    // The login has no password until `lares db` sets a short one; here the operator sets one.
    const diagnosticPassword = Buffer.from("diagnostic-role-test-password-0123456");
    await admin.query(`ALTER ROLE lares_diagnostic PASSWORD '${diagnosticPassword.toString("ascii")}'`);
    const diagnostic = loginPool("lares_diagnostic", diagnosticPassword);
    try {
      await app.query("INSERT INTO outside_connectors(slug,display_name,url,auth_kind,created_by) VALUES('diag-fixture','Diagnostic fixture','https://tools.example.org/mcp','token','owner')");
      // Reads state.
      expect((await diagnostic.query("SELECT slug, state FROM outside_connectors WHERE slug='diag-fixture'")).rows).toEqual([{ slug: "diag-fixture", state: "setup" }]);
      await diagnostic.query("SELECT account_id, state, active_revision FROM outside_custody_accounts");
      await diagnostic.query("SELECT credential_revision, revision_purpose FROM outside_custody_revisions");
      await diagnostic.query("SELECT outcome, operation_kind FROM outside_custody_operations");
      await diagnostic.query("SELECT outcome FROM approval_asks");
      await diagnostic.query("SELECT action, outcome, detail FROM keeper_audit");
      // Sealed and secret columns are refused, by name and by `SELECT *`.
      await expectDenied(() => diagnostic.query("SELECT ciphertext FROM outside_custody_revisions"));
      await expectDenied(() => diagnostic.query("SELECT nonce FROM outside_custody_revisions"));
      await expectDenied(() => diagnostic.query("SELECT policy_json FROM outside_custody_revisions"));
      await expectDenied(() => diagnostic.query("SELECT result_ciphertext FROM outside_custody_operations"));
      await expectDenied(() => diagnostic.query("SELECT * FROM outside_custody_revisions"));
      await expectDenied(() => diagnostic.query("SELECT input FROM keeper_audit"));
      await expectDenied(() => diagnostic.query("SELECT payload_hash FROM approval_asks"));
      await expectDenied(() => diagnostic.query("SELECT token_hash FROM member_sessions"));
      await expectDenied(() => diagnostic.query("SELECT * FROM oauth_tokens"));
      await expectDenied(() => diagnostic.query("SELECT * FROM connected_account_credentials"));
      await expectDenied(() => diagnostic.query("SELECT * FROM agent_provider_keys"));
      await expectDenied(() => diagnostic.query("SELECT * FROM schema_migrations"));
      // Changes nothing: by default the session is read-only (25006) ...
      for (const statement of ["UPDATE outside_connectors SET display_name='x'", "DELETE FROM outside_connectors", "INSERT INTO repairs(kind,ref,severity,what) VALUES('k','r','info','w')"]) {
        await expect(diagnostic.query(statement)).rejects.toMatchObject({ code: "25006" });
      }
      expect((await diagnostic.query("SHOW default_transaction_read_only")).rows[0].default_transaction_read_only).toBe("on");
      // ... and even a session that switches that off is refused by the grants themselves.
      const writer = await diagnostic.connect();
      try {
        await writer.query("SET default_transaction_read_only = off");
        await expectDenied(() => writer.query("UPDATE outside_connectors SET display_name='x'"));
        await expectDenied(() => writer.query("DELETE FROM outside_connectors"));
        await expectDenied(() => writer.query("INSERT INTO repairs(kind,ref,severity,what) VALUES('k','r','info','w')"));
        await expectDenied(() => writer.query("TRUNCATE outside_connectors"));
        await expectDenied(() => writer.query("CREATE TABLE diag_scratch(x int)"));
        await expectDenied(() => writer.query("CREATE TEMP TABLE diag_scratch(x int)"));
        await expectDenied(() => writer.query("GRANT SELECT ON outside_connectors TO PUBLIC"));
        await expect(writer.query("SET ROLE lares_app")).rejects.toThrow();
        // Built-ins PUBLIC could once call that write without a table grant are closed too.
        for (const statement of ["SELECT lo_creat(-1)", "SELECT lo_create(0)", "SELECT lo_from_bytea(0, 'x'::bytea)", "SELECT lo_import('/etc/hostname')", "SELECT pg_logical_emit_message(true, 'x', 'y')"]) {
          await expectDenied(() => writer.query(statement));
        }
        expect((await admin.query("SELECT count(*)::int AS n FROM pg_largeobject_metadata")).rows[0].n).toBe(0);
      } finally { writer.release(); }
    } finally {
      await diagnostic.end();
      await admin.query("ALTER ROLE lares_diagnostic PASSWORD NULL");
      await app.query("DELETE FROM outside_connectors WHERE slug='diag-fixture'");
    }
  });

  it("gives an installation made before the diagnostic login that login when its update refreshes the permissions", async () => {
    await admin.query("DROP OWNED BY lares_diagnostic");
    await admin.query("DROP ROLE lares_diagnostic");
    const operator = await admin.connect();
    try {
      expect(await refreshEngineDatabasePrivileges(operator, { expectedDatabase: container.getDatabase() })).toEqual({ status: "repaired" });
      expect(await refreshEngineDatabasePrivileges(operator, { expectedDatabase: container.getDatabase() })).toEqual({ status: "verified" });
    } finally { operator.release(); }
    const role = (await admin.query("SELECT rolcanlogin, rolsuper, (SELECT rolpassword IS NULL FROM pg_authid a WHERE a.oid=r.oid) AS nopw FROM pg_roles r WHERE r.rolname='lares_diagnostic'")).rows[0];
    expect(role).toEqual({ rolcanlogin: true, rolsuper: false, nopw: true });
  });

  it("takes back a grant the diagnostic login should not hold, then grants the fixed list again", async () => {
    await admin.query("GRANT UPDATE ON TABLE outside_connectors TO lares_diagnostic");
    await admin.query("GRANT SELECT (ciphertext) ON TABLE outside_custody_revisions TO lares_diagnostic");
    await admin.query("GRANT USAGE ON TYPE budget_money TO lares_diagnostic");
    await admin.query("GRANT EXECUTE ON FUNCTION pg_catalog.lo_creat(integer) TO lares_diagnostic");
    expect(await diagnosticLoginState(admin)).toBe("wrong");
    const operator = await admin.connect();
    try {
      expect(await refreshEngineDatabasePrivileges(operator, { expectedDatabase: container.getDatabase() })).toEqual({ status: "repaired" });
      expect(await refreshEngineDatabasePrivileges(operator, { expectedDatabase: container.getDatabase() })).toEqual({ status: "verified" });
    } finally { operator.release(); }
    expect(await diagnosticLoginState(admin)).toBe("ok");
    const held = await admin.query("SELECT has_table_privilege('lares_diagnostic','outside_connectors','UPDATE') AS update, has_column_privilege('lares_diagnostic','outside_custody_revisions','ciphertext','SELECT') AS secret, has_column_privilege('lares_diagnostic','outside_connectors','slug','SELECT') AS slug");
    expect(held.rows[0]).toEqual({ update: false, secret: false, slug: true });
    expect((await admin.query("SELECT has_type_privilege('lares_diagnostic','budget_money','USAGE') AS t, has_function_privilege('lares_diagnostic','pg_catalog.lo_creat(integer)','EXECUTE') AS f")).rows[0]).toEqual({ t: false, f: false });
  }, 60_000);

  it("closes the write-capable built-ins to PUBLIC, and the refresh closes them again when they were reopened", async () => {
    await admin.query("GRANT EXECUTE ON FUNCTION pg_catalog.lo_creat(integer) TO PUBLIC");
    expect(await diagnosticLoginState(admin)).toBe("wrong");
    const operator = await admin.connect();
    try {
      expect(await refreshEngineDatabasePrivileges(operator, { expectedDatabase: container.getDatabase() })).toEqual({ status: "repaired" });
    } finally { operator.release(); }
    expect(await diagnosticLoginState(admin)).toBe("ok");
    expect((await admin.query("SELECT has_function_privilege('public','pg_catalog.lo_creat(integer)','EXECUTE') AS open")).rows[0].open).toBe(false);
  }, 60_000);

  it("keeps advisory locks away from the diagnostic login while the engine logins can still take them", async () => {
    const diagnosticPassword = Buffer.from("diagnostic-role-test-password-0123456");
    await admin.query(`ALTER ROLE lares_diagnostic PASSWORD '${diagnosticPassword.toString("ascii")}'`);
    const diagnostic = loginPool("lares_diagnostic", diagnosticPassword);
    try {
      for (const statement of ["SELECT pg_advisory_lock(1)", "SELECT pg_try_advisory_lock(1)", "SELECT pg_advisory_lock_shared(1,2)", "SELECT pg_advisory_xact_lock(1)", "SELECT pg_try_advisory_xact_lock_shared(1,2)"]) {
        await expectDenied(() => diagnostic.query(statement));
      }
      for (const pool of [app, financial, outsideCustody]) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await client.query("SELECT pg_advisory_xact_lock(7)");
          await client.query("SELECT pg_try_advisory_xact_lock(8,9)");
          await client.query("COMMIT");
          await client.query("SELECT pg_advisory_lock(7)");
          await client.query("SELECT pg_advisory_unlock(7)");
        } finally { client.release(); }
      }
    } finally {
      await diagnostic.end();
      await admin.query("ALTER ROLE lares_diagnostic PASSWORD NULL");
    }
  }, 60_000);

  it("notices the diagnostic login's own settings drifting, and the refresh puts them back", async () => {
    await admin.query("ALTER ROLE lares_diagnostic SET default_transaction_read_only = off");
    expect(await diagnosticLoginState(admin)).toBe("wrong");
    const operator = await admin.connect();
    try {
      expect(await refreshEngineDatabasePrivileges(operator, { expectedDatabase: container.getDatabase() })).toEqual({ status: "repaired" });
    } finally { operator.release(); }
    expect(await diagnosticLoginState(admin)).toBe("ok");
    const config = (await admin.query("SELECT rolconfig FROM pg_roles WHERE rolname='lares_diagnostic'")).rows[0].rolconfig as string[];
    expect([...config].sort()).toEqual(["default_transaction_read_only=on", "statement_timeout=30s"]);
    // A setting the login saved for itself is removed the same way.
    await admin.query("ALTER ROLE lares_diagnostic SET search_path = pg_temp");
    expect(await diagnosticLoginState(admin)).toBe("wrong");
    const again = await admin.connect();
    try { await refreshEngineDatabasePrivileges(again, { expectedDatabase: container.getDatabase() }); } finally { again.release(); }
    expect(await diagnosticLoginState(admin)).toBe("ok");
  }, 60_000);

  it("reports the diagnostic login as ok, and as wrong when it could read a sealed column", async () => {
    expect(await diagnosticLoginState(admin)).toBe("ok");
    await admin.query("GRANT SELECT (ciphertext) ON outside_custody_revisions TO lares_diagnostic");
    expect(await diagnosticLoginState(admin)).toBe("wrong");
    await admin.query("REVOKE SELECT (ciphertext) ON outside_custody_revisions FROM lares_diagnostic");
    expect(await diagnosticLoginState(admin)).toBe("ok");
  });

  it("lets only the application login read and write the connector directory",async()=>{
    expect((await app.query("INSERT INTO outside_connectors(slug,display_name,url,auth_kind,created_by) VALUES('dir-fixture','Directory fixture','https://tools.example.org/mcp','token','owner')")).rowCount).toBe(1);
    expect((await app.query("UPDATE outside_connectors SET display_name='Renamed' WHERE slug='dir-fixture'")).rowCount).toBe(1);
    await expectDenied(()=>financial.query("SELECT slug FROM outside_connectors"));
    await expectDenied(()=>financial.query("INSERT INTO outside_connectors(slug,display_name,url,auth_kind,created_by) VALUES('dir-other','x','https://a.example.org/','none','owner')"));
    await expectDenied(()=>outsideCustody.query("SELECT slug FROM outside_connectors"));
    await expectDenied(()=>outsideCustody.query("UPDATE outside_connectors SET display_name='x'"));
    expect((await app.query("DELETE FROM outside_connectors WHERE slug='dir-fixture'")).rowCount).toBe(1);
  });

  // The chief of staff writes a job's outcome and the console reads it; both sign in as the application login.
  it("lets the application login record and read a job's last outcome, and keeps custody out",async()=>{
    expect((await app.query("INSERT INTO schedule_run(job,state) VALUES('example-agent/voice-learn','running')")).rowCount).toBe(1);
    expect((await app.query("UPDATE schedule_run SET state='skipped',reason='switched-off' WHERE job='example-agent/voice-learn'")).rowCount).toBe(1);
    expect((await app.query("SELECT state,reason FROM schedule_run WHERE job='example-agent/voice-learn'")).rows).toEqual([{state:"skipped",reason:"switched-off"}]);
    await expectDenied(()=>outsideCustody.query("SELECT job FROM schedule_run"));
    await expectDenied(()=>outsideCustody.query("UPDATE schedule_run SET detail='x'"));
    expect((await app.query("DELETE FROM schedule_run WHERE job='example-agent/voice-learn'")).rowCount).toBe(1);
  });

  it("lets the application login read and write which account an agent works on, and keeps custody out",async()=>{
    await admin.query("INSERT INTO orgs(id,display_name) VALUES('binding-org','Binding fixture')");
    await admin.query("INSERT INTO users(id,display_name,org_id,org_role,status) VALUES('binding-member','Fixture member','binding-org','member','active')");
    await admin.query("INSERT INTO agent_definitions(name,definition,hash,status) VALUES('binding-agent','{}','fixture','valid')");
    await admin.query("INSERT INTO agent_access(agent_name,owner_member_id,organisation_id,revision) VALUES('binding-agent','binding-member','binding-org',1)");
    await admin.query(`INSERT INTO connected_accounts(id,owner_member_id,connector_id,provider_issuer,provider_subject,provider_label,status)
      VALUES('binding-account','binding-member','google','https://accounts.example','subject','Fixture','ok')`);
    await admin.query(`INSERT INTO connected_resource_bindings(id,owner_member_id,connected_account_id,resource_kind,external_id,provider_label)
      VALUES('binding-resource','binding-member','binding-account','mailbox','subject','Fixture')`);
    expect((await app.query(`INSERT INTO agent_account_bindings(agent,purpose,owner_member_id,connected_account_id,resource_binding_id,account_generation,revision)
      VALUES('binding-agent','mailbox','binding-member','binding-account','binding-resource',0,'00000000-0000-4000-8000-000000000a01')`)).rowCount).toBe(1);
    expect((await app.query("SELECT agent FROM agent_account_bindings")).rows).toEqual([{agent:'binding-agent'}]);
    expect((await app.query("UPDATE agent_account_bindings SET account_generation=1 WHERE agent='binding-agent'")).rowCount).toBe(1);
    // The financial login erases and exports a person's rows, so it needs the same reach as for the accounts themselves.
    expect((await financial.query("SELECT agent FROM agent_account_bindings")).rows).toEqual([{agent:'binding-agent'}]);
    await expectDenied(()=>outsideCustody.query("SELECT agent FROM agent_account_bindings"));
    // The cross-owner guard holds under the real login too: another member's account cannot be named.
    await admin.query("INSERT INTO users(id,display_name,org_id,org_role,status) VALUES('binding-other','Other member','binding-org','member','active')");
    await expect(app.query(`UPDATE agent_account_bindings SET owner_member_id='binding-other' WHERE agent='binding-agent'`)).rejects.toThrow();
    expect((await app.query("DELETE FROM agent_account_bindings WHERE agent='binding-agent'")).rowCount).toBe(1);
  });

  it("lets the application login keep person voice profiles and link voice rows, and keeps custody out",async()=>{
    await admin.query("INSERT INTO orgs(id,display_name) VALUES('voice-org','Voice fixture')");
    await admin.query("INSERT INTO users(id,display_name,org_id,org_role,status) VALUES('voice-member','Fixture member','voice-org','member','active')");
    await admin.query(`INSERT INTO connected_accounts(id,owner_member_id,connector_id,provider_issuer,provider_subject,provider_label,status)
      VALUES('voice-account','voice-member','google','https://accounts.example','voice-subject','Fixture','ok')`);
    expect((await app.query("INSERT INTO person_voice_profiles(owner_member_id,core,created_from) VALUES('voice-member','Warm.','mapping')")).rowCount).toBe(1);
    expect((await app.query("UPDATE person_voice_profiles SET revision=revision+1 WHERE owner_member_id='voice-member'")).rowCount).toBe(1);
    // The mapping command runs as this login: it reads the stored account address and links the voice rows.
    expect((await app.query("SELECT email_address FROM oauth_tokens WHERE false")).rows).toEqual([]);
    expect((await app.query("INSERT INTO voice_profile(id,owner_member_id,connected_account_id) VALUES('member@example.invalid','voice-member','voice-account')")).rowCount).toBe(1);
    expect((await app.query("INSERT INTO voice_exemplar(id,lang,text,vector,mailbox,owner_member_id,connected_account_id) VALUES('voice-ex','en','Hi','[]','member@example.invalid','voice-member','voice-account')")).rowCount).toBe(1);
    expect((await financial.query("SELECT owner_member_id FROM person_voice_profiles")).rows).toEqual([{owner_member_id:'voice-member'}]);
    await expectDenied(()=>outsideCustody.query("SELECT owner_member_id FROM person_voice_profiles"));
    expect((await app.query("DELETE FROM voice_exemplar WHERE id='voice-ex'")).rowCount).toBe(1);
    expect((await app.query("DELETE FROM voice_profile WHERE id='member@example.invalid'")).rowCount).toBe(1);
    expect((await app.query("DELETE FROM person_voice_profiles WHERE owner_member_id='voice-member'")).rowCount).toBe(1);
  });

  it("allows custody to lock retained Vault metadata without changing authority or reading content",async()=>{
    await admin.query("INSERT INTO orgs(id,display_name) VALUES('metadata-org','Metadata fixture')");
    await admin.query("INSERT INTO users(id,display_name,org_id,org_role,status) VALUES('metadata-owner','Fixture owner','metadata-org','owner','active')");
    await admin.query("INSERT INTO vault_backing_stores(id,organisation_id,kind) VALUES('metadata-backing','metadata-org','git')");
    await admin.query("INSERT INTO vault_areas(id,organisation_id,kind,owner_member_id,backing_store_id,relative_path) VALUES('metadata-area','metadata-org','private','metadata-owner','metadata-backing','vault/private/metadata-area')");
    const db=await outsideCustody.connect();
    try{await db.query('BEGIN');
      expect((await db.query("SELECT id FROM vault_backing_stores WHERE id='metadata-backing' FOR SHARE")).rowCount).toBe(1);
      expect((await db.query("SELECT id FROM vault_areas WHERE id='metadata-area' FOR SHARE")).rowCount).toBe(1);
      await db.query('ROLLBACK');
    }finally{db.release()}
    for(const [table,columns] of [
      ['vault_areas',['id','organisation_id','kind','owner_member_id','owner_organisation_id','backing_store_id','relative_path','revision','status']],
      ['vault_backing_stores',['id','organisation_id','kind','status']],
    ] as const){
      expect((await outsideCustody.query("SELECT has_column_privilege(current_user,$1,'created_at','UPDATE') AS allowed",['public.'+table])).rows[0].allowed).toBe(true);
      for(const column of columns)await expectDenied(()=>outsideCustody.query(`UPDATE ${table} SET ${column}=${column} WHERE false`));
      await expectDenied(()=>outsideCustody.query(`DELETE FROM ${table} WHERE false`));
      await expectDenied(()=>outsideCustody.query(`INSERT INTO ${table}(id) VALUES('forbidden')`));
    }
    for(const table of ['atlas_notes','connected_account_credentials','oauth_tokens','keeper_credentials',...financialTables]){
      await expectDenied(()=>outsideCustody.query(`SELECT * FROM ${table}`));
    }
  });

  it("refuses a grantable parameter privilege for each managed role, including outside custody", async () => {
    for (const role of ["lares_schema_owner", "lares_app", "lares_financial", "lares_outside_custody"]) {
      await admin.query(`GRANT SET ON PARAMETER session_replication_role TO "${role}" WITH GRANT OPTION`);
      await expectProvisionRefused();
      await admin.query(`REVOKE SET ON PARAMETER session_replication_role FROM "${role}"`);
    }
  });

  it("matches the fixed table policy inventory to every shipped migration table and member scope", () => {
    const online = [...ENGINE_TABLE_PRIVILEGES.ordinary, ...ENGINE_TABLE_PRIVILEGES.financial, ...ENGINE_TABLE_PRIVILEGES.applicationOnly, ...ENGINE_TABLE_PRIVILEGES.outsideCustody];
    const complete = [...online, ...ENGINE_TABLE_PRIVILEGES.ledger].sort();
    expect(ENGINE_TABLE_PRIVILEGES.ledger).toEqual(["schema_migrations"]);
    expect(new Set(complete).size).toBe(complete.length);
    expect(complete.sort()).toEqual(MEMBER_SCOPE.map((entry) => entry.table).sort());
    expect(complete.sort()).toEqual(tablesInBoxSql(join(new URL("../sql/", import.meta.url).pathname)).sort());
  });

  it("checks invoker-trigger permissions under the actual app login, even with no matching accounts", async () => {
    await admin.query("INSERT INTO orgs(id,display_name) VALUES ('probe-org','Probe')");
    await admin.query("INSERT INTO users(id,display_name,org_id,org_role) VALUES ('probe-owner','Probe owner','probe-org','owner'),('probe-member','Probe member','probe-org','member')");
    expect((await app.query("SELECT current_user, session_user")).rows[0]).toEqual({ current_user: "lares_app", session_user: "lares_app" });
    expect(Number((await admin.query("SELECT count(*) AS n FROM budget_accounts WHERE live_member_id='probe-member'")).rows[0].n)).toBe(0);

    await expectDenied(() => app.query("INSERT INTO org_member_policy(user_id,allowed_capabilities) VALUES ('probe-member',NULL)"));
    expect((await admin.query("SELECT count(*) AS n FROM org_member_policy WHERE user_id='probe-member'")).rows[0].n).toBe("0");
    await expectDenied(() => app.query("UPDATE users SET status='removed' WHERE id='probe-member'"));
    expect((await admin.query("SELECT status FROM users WHERE id='probe-member'")).rows[0].status).not.toBe("removed");
    await expectDenied(() => app.query("SELECT budget_retire_member('probe-member',false)"));
  });

  it("enrols the first organisation under the financial login the installer uses, never the app login", async () => {
    const owner = "first-organisation-owner", input = { ownerId: owner, ownerEmail: "first@example.invalid", domain: "first-org.example.invalid" };
    await admin.query("INSERT INTO users (id, display_name, primary_email) VALUES ($1, 'Owner', $2)", [owner, input.ownerEmail]);
    // enrolFirstOrganisation's counts refuse a database with other people; the role check is what matters here.
    const enrol = async (pool: Pool) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("INSERT INTO orgs (id, display_name) VALUES ($1, $1)", [input.domain]);
        await client.query("UPDATE users SET org_id = $1, org_role = 'owner' WHERE id = $2", [input.domain, owner]);
        await client.query("INSERT INTO org_member_policy (user_id) VALUES ($1)", [owner]);
        await client.query("COMMIT");
      } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    };
    await expectDenied(() => enrol(app));
    await enrol(financial);
    expect((await admin.query("SELECT user_id FROM org_member_policy WHERE user_id=$1", [owner])).rows).toHaveLength(1);
  });

  it("keeps custody tables outside app/financial access and excludes OAuth and ledger data from the custody role", async()=>{
    expect((await outsideCustody.query("SELECT current_user,session_user")).rows[0]).toEqual({current_user:"lares_outside_custody",session_user:"lares_outside_custody"});
    for(const role of [app,financial])for(const table of ENGINE_TABLE_PRIVILEGES.outsideCustody){
      expect((await role.query("SELECT has_table_privilege(current_user,$1,'SELECT') AS read,has_table_privilege(current_user,$1,'INSERT') AS insert,has_any_column_privilege(current_user,$1,'UPDATE') AS update",[`public.${table}`])).rows[0]).toEqual({read:false,insert:false,update:false});
      await expectDenied(()=>role.query(`SELECT * FROM ${table}`));
    }
    for(const table of [...financialTables,"oauth_tokens","connected_accounts","connected_account_credentials","schema_migrations"]){
      expect((await outsideCustody.query("SELECT has_table_privilege(current_user,$1,'SELECT') AS read,has_table_privilege(current_user,$1,'INSERT') AS insert,has_any_column_privilege(current_user,$1,'UPDATE') AS update",[`public.${table}`])).rows[0]).toEqual({read:false,insert:false,update:false});
      await expectDenied(()=>outsideCustody.query(`SELECT * FROM ${table}`));
    }
    for(const [table,column] of [["org_member_policy","outside_custody_lock"],["outside_custody_accounts","generation"],["outside_custody_accounts","state"]]){
      expect((await outsideCustody.query("SELECT has_column_privilege(current_user,$1,$2,'UPDATE') AS allowed",[`public.${table}`,column])).rows[0].allowed).toBe(true);
    }
    expect((await outsideCustody.query("SELECT has_column_privilege(current_user,'public.outside_execution_approvals','consumed_at','UPDATE') AS allowed")).rows[0].allowed).toBe(true);
    for(const column of ["call_id","member_id","approver_member_id","payload_hash","expires_at"]){
      expect((await outsideCustody.query("SELECT has_column_privilege(current_user,'public.outside_execution_approvals',$1,'UPDATE') AS allowed",[column])).rows[0].allowed).toBe(false);
    }
    for(const column of outsideCustodySelectColumns.member_sessions){
      expect((await outsideCustody.query("SELECT has_column_privilege(current_user,'public.member_sessions',$1,'SELECT') AS allowed",[column])).rows[0].allowed).toBe(true);
    }
    for(const column of ["id","created_at","member_id","token_hash","expires_at","revoked_at"]){
      if(outsideCustodySelectColumns.member_sessions.includes(column)) continue;
      expect((await outsideCustody.query("SELECT has_column_privilege(current_user,'public.member_sessions',$1,'SELECT') AS allowed",[column])).rows[0].allowed).toBe(false);
    }
    expect((await outsideCustody.query("SELECT has_table_privilege(current_user,'public.member_sessions','SELECT') AS allowed")).rows[0].allowed).toBe(false);
    expect((await outsideCustody.query("SELECT has_column_privilege(current_user,'public.member_sessions','created_at','UPDATE') AS allowed")).rows[0].allowed).toBe(true);
    for(const column of ["member_id","token_hash","expires_at","revoked_at"]){
      expect((await outsideCustody.query("SELECT has_column_privilege(current_user,'public.member_sessions',$1,'UPDATE') AS allowed",[column])).rows[0].allowed).toBe(false);
    }
    for(const [table,column] of [["org_member_policy","allowed_capabilities"],["outside_custody_accounts","owner_member_id"],["outside_custody_revisions","ciphertext"],["outside_custody_operations","outcome"]]){
      expect((await outsideCustody.query("SELECT has_column_privilege(current_user,$1,$2,'UPDATE') AS allowed",[`public.${table}`,column])).rows[0].allowed).toBe(false);
    }
    await expectDenied(()=>outsideCustody.query("SET ROLE lares_app"));
    await expectDenied(()=>app.query("SET ROLE lares_outside_custody"));
  });

  it("allows financial erasure counts through exactly four custody metadata columns", async()=>{
    for(const [table,columns] of Object.entries(financialCustodySelectColumns)){
      expect((await financial.query("SELECT has_table_privilege(current_user,$1,'SELECT') AS table_read",[`public.${table}`])).rows[0].table_read).toBe(false);
      for(const column of columns){
        expect((await financial.query("SELECT has_column_privilege(current_user,$1,$2,'SELECT') AS allowed",[`public.${table}`,column])).rows[0].allowed).toBe(true);
      }
      await financial.query(`SELECT count(*)::int FROM ${table} WHERE owner_member_id=$1`,["metadata-only-empty-probe"]);
      await expectDenied(()=>app.query(`SELECT count(*) FROM ${table} WHERE owner_member_id=$1`,["metadata-only-empty-probe"]));
      await expectDenied(()=>financial.query(`SELECT * FROM ${table}`));
      await expectDenied(()=>financial.query(`INSERT INTO ${table} DEFAULT VALUES`));
      await expectDenied(()=>financial.query(`UPDATE ${table} SET owner_member_id='metadata-only-probe' WHERE false`));
      await expectDenied(()=>financial.query(`DELETE FROM ${table} WHERE false`));
      await expectDenied(()=>financial.query(`TRUNCATE ${table}`));
    }
    await financial.query("SELECT count(*)::int FROM outside_custody_accounts custody JOIN agent_access access ON access.agent_name=custody.resource_id WHERE access.owner_member_id=$1 AND custody.owner_member_id IS DISTINCT FROM $1",["metadata-only-empty-probe"]);
    for(const [table,column] of [["outside_custody_accounts","account_id"],["outside_custody_accounts","generation"],["outside_custody_revisions","nonce"],["outside_custody_revisions","ciphertext"],["outside_custody_revisions","credential_revision"],["outside_custody_operations","operation_id"],["outside_custody_operations","request_hash"],["outside_custody_operations","outcome"]]){
      await expectDenied(()=>financial.query(`SELECT ${column} FROM ${table}`));
      expect((await financial.query("SELECT has_column_privilege(current_user,$1,$2,'SELECT') AS allowed",[`public.${table}`,column])).rows[0].allowed).toBe(false);
    }
    for(const [table,column] of Object.entries(financialCustodySelectColumns).flatMap(([table,columns])=>columns.map(column=>[table,column] as const))){
      await expectDenied(()=>app.query(`SELECT ${column} FROM ${table}`));
      expect((await app.query("SELECT has_column_privilege(current_user,$1,$2,'SELECT') AS allowed",[`public.${table}`,column])).rows[0].allowed).toBe(false);
    }
  });

  it("allows ordinary writes and denies ledger and financial data to the application login", async () => {
    await app.query("INSERT INTO agent_notes(owner,agent,kind,note,origin,session_id,turn_id) VALUES ('probe-owner','probe-agent','working','ordinary write','owner','probe-session','probe-turn')");
    await app.query("INSERT INTO standing_facts(fact,category,source_turn,user_id) VALUES ('ordinary write','test','probe-turn','probe-owner')");
    await app.query("INSERT INTO update_history(to_release,images) VALUES ('1.0.0','{\"box\":\"ghcr.io/lares/box@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"}'::jsonb)");
    await app.query("INSERT INTO settings(key,value,updated_by) VALUES ('probe-app-setting','\"value\"'::jsonb,'probe-owner')");
    expect((await admin.query("SELECT count(*) AS n FROM settings_audit WHERE key='probe-app-setting'")).rows[0].n).toBe("1");
    for (const table of ENGINE_TABLE_PRIVILEGES.financial) await expectDenied(() => app.query(`SELECT * FROM public."${table}"`));
    await expectDenied(() => app.query("SELECT * FROM schema_migrations"));
    await expectDenied(() => app.query("SELECT nextval('schema_migrations_seq_seq')"));
    await expectDenied(() => app.query("SELECT nextval('atlas_proposals_id_seq')"));
    await expectDenied(() => app.query("TRUNCATE agent_notes"));
    await expectDenied(() => app.query("ALTER TABLE agent_notes DISABLE TRIGGER ALL"));
    await expectDenied(() => app.query("CREATE TEMP TABLE probe_temp(id int)"));
    await expectDenied(() => app.query("CREATE TABLE public.role_probe_ddl(id int)"));
    await expectDenied(() => app.query("SET ROLE lares_schema_owner"));
    await expectDenied(() => app.query("SET ROLE lares_financial"));
    await expectDenied(() => app.query("SET session_replication_role = replica"));
    await expectDenied(() => app.query("SELECT pg_catalog.pg_control_system()"));
  });

  it("gives financial operations only the fixed account, checkpoint, lock and observer access", async () => {
    const ids = {
      installation: "00000000-0000-4000-8000-000000000001", member: "00000000-0000-4000-8000-000000000002",
      checkpoint: "00000000-0000-4000-8000-000000000003", journal: "00000000-0000-4000-8000-000000000004",
      installationWindow: "00000000-0000-4000-8000-000000000013", memberWindow: "00000000-0000-4000-8000-000000000014",
      binding: "00000000-0000-4000-8000-000000000015", attempt: "00000000-0000-4000-8000-000000000016",
    };
    await financial.query("INSERT INTO budget_accounts(id,installation_id,kind,installation_account_id) VALUES ($1,'probe-installation','installation',$1)", [ids.installation]);
    expect((await financial.query("SELECT current_user, session_user")).rows[0]).toEqual({ current_user: "lares_financial", session_user: "lares_financial" });
    await financial.query("UPDATE budget_accounts SET installation_cap=0.1 WHERE id=$1", [ids.installation]);
    expect((await financial.query("SELECT installation_cap FROM budget_accounts WHERE id=$1", [ids.installation])).rows[0].installation_cap).toBe("0.1");
    await financial.query("INSERT INTO settings(key,value,updated_by) VALUES ('probe-financial-setting','\"value\"'::jsonb,'financial-probe')");
    expect((await admin.query("SELECT count(*) AS n FROM settings_audit WHERE key='probe-financial-setting'")).rows[0].n).toBe("1");
    await financial.query("INSERT INTO budget_financial_checkpoints(operation_id,journal_id,proposal_sequence,proposal_digest) VALUES ($1,$2,1,$3)", [ids.checkpoint, ids.journal, "a".repeat(64)]);
    expect((await financial.query("SELECT operation_id FROM budget_financial_checkpoints WHERE operation_id=$1", [ids.checkpoint])).rows).toHaveLength(1);
    expect((await financial.query("SELECT attempt_id FROM budget_gateway_grants FOR UPDATE")).rows).toHaveLength(0);
    expect((await financial.query("SELECT pg_catalog.pg_control_system()")).rows).toHaveLength(1);
    await expectDenied(() => financial.query("UPDATE budget_financial_checkpoints SET proposal_sequence=2 WHERE operation_id=$1", [ids.checkpoint]));
    await expectDenied(() => financial.query("DELETE FROM budget_financial_checkpoints WHERE operation_id=$1", [ids.checkpoint]));
    await expectDenied(() => financial.query("TRUNCATE budget_accounts"));
    await expectDenied(() => financial.query("CREATE TEMP TABLE financial_temp(id int)"));
    await expectDenied(() => financial.query("CREATE TABLE public.financial_role_probe(id int)"));
    await expectDenied(() => financial.query("ALTER TABLE public.settings DISABLE TRIGGER ALL"));
    await expectDenied(() => financial.query("SELECT * FROM schema_migrations"));
    await expectDenied(() => financial.query("SELECT nextval('schema_migrations_seq_seq')"));
    await expectDenied(() => financial.query("SELECT nextval('atlas_proposals_id_seq')"));
    await expectDenied(() => financial.query("SET ROLE lares_schema_owner"));
    await expectDenied(() => financial.query("SET ROLE lares_app"));
    await expectDenied(() => financial.query("SET session_replication_role = replica"));

    const ticket = "t".repeat(43), ticketHash = createHash("sha256").update(ticket).digest("hex");
    const hash = "a".repeat(64), incarnation = "00000000-0000-4000-8000-000000000017";
    await admin.query("INSERT INTO orgs(id,display_name) VALUES ('ticket-pool-org','Ticket pool proof')");
    await admin.query("INSERT INTO users(id,display_name,org_id,org_role) VALUES ('ticket-pool-member','Ticket pool member','ticket-pool-org','member')");
    await admin.query(`INSERT INTO budget_accounts(id,installation_id,kind,installation_account_id,live_member_id,organisation_id,canonical_suppression_hash,provider_suppression_hashes)
      VALUES($1,'probe-installation','member',$2,'ticket-pool-member','ticket-pool-org',$3,ARRAY[$3])`, [ids.member, ids.installation, hash]);
    await admin.query(`INSERT INTO budget_windows(id,account_id,live_member_id,starts_at,ends_at,opening_liability,opening_cap,policy_revision)
      VALUES($1,$2,NULL,clock_timestamp(),clock_timestamp()+interval '1 day',0,10,0),
            ($3,$4,'ticket-pool-member',clock_timestamp(),clock_timestamp()+interval '1 day',0,10,0)`,
      [ids.installationWindow, ids.installation, ids.memberWindow, ids.member]);
    await admin.query(`INSERT INTO budget_gateway_bindings(id,installation_account_id,member_account_id,live_member_id,endpoint_hash,credential_generation,
      key_fingerprint,agent,incarnation,native_team,native_user,purpose_alias,profile_hash,maximum_liability,pricing_profile,state)
      VALUES($1,$2,$3,'ticket-pool-member',$4,0,$5,'helper',$6,'proof-team','proof-user','standard',$7,1,'{}'::jsonb,'active')`,
      [ids.binding, ids.installation, ids.member, hash, hash, incarnation, hash]);
    await admin.query(`INSERT INTO budget_attempts(id,invocation_hash,ticket_hash,installation_account_id,member_account_id,binding_id,live_member_id,
      installation_window_id,member_window_id,endpoint_hash,credential_generation,installation_policy_generation,member_policy_generation,
      endpoint_generation,recovery_epoch,request_hash,authority_hash,profile_hash,reserved_amount,installation_cap_snapshot,member_cap_snapshot,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,'ticket-pool-member',$7,$8,$9,0,0,0,0,'epoch',$10,$11,$12,1,10,10,clock_timestamp()+interval '20 seconds')`,
      [ids.attempt, hash, ticketHash, ids.installation, ids.member, ids.binding, ids.installationWindow, ids.memberWindow, hash, hash, hash, hash]);

    const appStore = new PgBudgetAdmissionStore(app);
    const financialStore = new PgBudgetAdmissionStore(financial);
    await expect(appStore.discoverGatewayTicket(ticket)).rejects.toMatchObject({ code: "42501" });
    await expect(financialStore.discoverGatewayTicket(ticket)).resolves.toMatchObject({
      bindingId: ids.binding, agent: "helper", incarnation, purposeAlias: "standard", requestHash: hash,
    });
  });

  it("refuses PUBLIC and foreign column grants without repairing them", async () => {
    await admin.query("GRANT SELECT (display_name) ON public.orgs TO PUBLIC");
    try {
      await expectProvisionRefused();
      expect((await admin.query(`SELECT EXISTS (
        SELECT 1 FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) x
        WHERE a.attrelid='public.orgs'::regclass AND a.attname='display_name' AND x.grantee=0 AND x.privilege_type='SELECT'
      ) AS remains`)).rows[0].remains).toBe(true);
    } finally { await admin.query("REVOKE SELECT (display_name) ON public.orgs FROM PUBLIC"); }

    await admin.query("CREATE ROLE privilege_probe_column NOLOGIN");
    try {
      await admin.query("GRANT SELECT (display_name) ON public.orgs TO privilege_probe_column");
      await expectProvisionRefused();
      expect((await admin.query("SELECT has_column_privilege('privilege_probe_column','public.orgs','display_name','SELECT') AS remains")).rows[0].remains).toBe(true);
    } finally {
      await admin.query("REVOKE SELECT (display_name) ON public.orgs FROM privilege_probe_column");
      await admin.query("DROP ROLE privilege_probe_column");
    }

    await admin.query("GRANT SELECT (ciphertext) ON public.outside_custody_revisions TO lares_financial");
    try {
      await expectProvisionRefused();
      expect((await admin.query("SELECT has_column_privilege('lares_financial','public.outside_custody_revisions','ciphertext','SELECT') AS remains")).rows[0].remains).toBe(true);
    } finally {
      await admin.query("REVOKE SELECT (ciphertext) ON public.outside_custody_revisions FROM lares_financial");
    }
  });

  it("refuses a SECURITY DEFINER engine function and a disabled engine trigger", async () => {
    await admin.query("ALTER FUNCTION public.update_history_images_are_digests(jsonb) SECURITY DEFINER");
    try {
      await expectProvisionRefused();
      expect((await admin.query("SELECT prosecdef AS enabled FROM pg_proc WHERE oid='public.update_history_images_are_digests(jsonb)'::regprocedure")).rows[0].enabled).toBe(true);
    } finally { await admin.query("ALTER FUNCTION public.update_history_images_are_digests(jsonb) SECURITY INVOKER"); }

    await admin.query("ALTER TABLE public.settings DISABLE TRIGGER settings_audit_trg");
    try {
      await expectProvisionRefused();
      expect((await admin.query("SELECT tgenabled FROM pg_trigger WHERE tgrelid='public.settings'::regclass AND tgname='settings_audit_trg'")).rows[0].tgenabled).toBe("D");
    } finally { await admin.query("ALTER TABLE public.settings ENABLE TRIGGER settings_audit_trg"); }
  });

  it("refuses weakened trigger conditions, altered column filters and trigger arguments", async () => {
    await admin.query("DROP TRIGGER budget_gateway_grant_immutable ON public.budget_gateway_grants");
    await admin.query(`CREATE TRIGGER budget_gateway_grant_immutable BEFORE UPDATE OR DELETE ON public.budget_gateway_grants
      FOR EACH ROW WHEN (false) EXECUTE FUNCTION public.budget_gateway_grant_immutable()`);
    try {
      await expectProvisionRefused();
      expect((await admin.query("SELECT tgqual IS NOT NULL AS remains FROM pg_trigger WHERE tgrelid='public.budget_gateway_grants'::regclass AND tgname='budget_gateway_grant_immutable'")).rows[0].remains).toBe(true);
    } finally {
      await admin.query("DROP TRIGGER budget_gateway_grant_immutable ON public.budget_gateway_grants");
      await admin.query("CREATE TRIGGER budget_gateway_grant_immutable BEFORE UPDATE OR DELETE ON public.budget_gateway_grants FOR EACH ROW EXECUTE FUNCTION public.budget_gateway_grant_immutable()");
    }

    await admin.query("DROP TRIGGER definition_agent_access_guard ON public.agent_definitions");
    await admin.query("CREATE TRIGGER definition_agent_access_guard AFTER UPDATE OF hash ON public.agent_definitions FOR EACH ROW EXECUTE FUNCTION public.invalidate_definition_agent_access()");
    try {
      await expectProvisionRefused();
      expect((await admin.query(`SELECT ARRAY(
        SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid=t.tgrelid AND a.attnum=ANY(t.tgattr) ORDER BY a.attname
      ) AS columns FROM pg_trigger t WHERE t.tgrelid='public.agent_definitions'::regclass AND t.tgname='definition_agent_access_guard'`)).rows[0].columns).toEqual(["hash"]);
    } finally {
      await admin.query("DROP TRIGGER definition_agent_access_guard ON public.agent_definitions");
      await admin.query("CREATE TRIGGER definition_agent_access_guard AFTER UPDATE OF access_hash,hash,status ON public.agent_definitions FOR EACH ROW EXECUTE FUNCTION public.invalidate_definition_agent_access()");
    }

    await admin.query("DROP TRIGGER budget_gateway_grant_immutable ON public.budget_gateway_grants");
    await admin.query(`CREATE TRIGGER budget_gateway_grant_immutable BEFORE UPDATE OR DELETE ON public.budget_gateway_grants
      FOR EACH ROW EXECUTE FUNCTION public.budget_gateway_grant_immutable('unexpected')`);
    try {
      await expectProvisionRefused();
      expect((await admin.query("SELECT tgnargs FROM pg_trigger WHERE tgrelid='public.budget_gateway_grants'::regclass AND tgname='budget_gateway_grant_immutable'")).rows[0].tgnargs).toBe(1);
    } finally {
      await admin.query("DROP TRIGGER budget_gateway_grant_immutable ON public.budget_gateway_grants");
      await admin.query("CREATE TRIGGER budget_gateway_grant_immutable BEFORE UPDATE OR DELETE ON public.budget_gateway_grants FOR EACH ROW EXECUTE FUNCTION public.budget_gateway_grant_immutable()");
    }
  });

  it("refuses unknown public types and schemas without removing them", async () => {
    await admin.query("CREATE TYPE public.privilege_probe_type AS (value text)");
    try {
      await expectProvisionRefused();
      expect((await admin.query("SELECT to_regtype('public.privilege_probe_type') IS NOT NULL AS remains")).rows[0].remains).toBe(true);
    } finally { await admin.query("DROP TYPE public.privilege_probe_type"); }

    await admin.query("CREATE SCHEMA privilege_probe_schema");
    try {
      await expectProvisionRefused();
      expect((await admin.query("SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname='privilege_probe_schema') AS remains")).rows[0].remains).toBe(true);
    } finally { await admin.query("DROP SCHEMA privilege_probe_schema"); }
  });

  it("refuses a foreign public-schema owner and preserves the owner until cleanup", async () => {
    await admin.query("CREATE ROLE privilege_probe_owner NOLOGIN");
    await admin.query("ALTER SCHEMA public OWNER TO privilege_probe_owner");
    try {
      await expectProvisionRefused();
      expect((await admin.query("SELECT r.rolname FROM pg_namespace n JOIN pg_roles r ON r.oid=n.nspowner WHERE n.nspname='public'")).rows[0].rolname).toBe("privilege_probe_owner");
    } finally {
      await admin.query("ALTER SCHEMA public OWNER TO lares_schema_owner");
      await admin.query("DROP ROLE privilege_probe_owner");
    }
  });

  it("refuses role-level guard settings and parameter grants without changing them", async () => {
    await admin.query("ALTER ROLE lares_app SET search_path TO public");
    try {
      await expectProvisionRefused();
      expect((await admin.query("SELECT EXISTS (SELECT 1 FROM pg_db_role_setting s JOIN pg_roles r ON r.oid=s.setrole WHERE r.rolname='lares_app') AS remains")).rows[0].remains).toBe(true);
    } finally { await admin.query("ALTER ROLE lares_app RESET search_path"); }

    await admin.query("GRANT SET ON PARAMETER session_replication_role TO lares_app");
    try {
      await expectProvisionRefused();
      expect((await admin.query(`SELECT EXISTS (
        SELECT 1 FROM pg_parameter_acl p CROSS JOIN LATERAL aclexplode(p.paracl) a
        WHERE p.parname='session_replication_role' AND a.grantee=(SELECT oid FROM pg_roles WHERE rolname='lares_app')
      ) AS remains`)).rows[0].remains).toBe(true);
    } finally { await admin.query("REVOKE SET ON PARAMETER session_replication_role FROM lares_app"); }
  });

  it("refuses PUBLIC pg_control_system access and non-policy system-function grants", async () => {
    await admin.query("GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO PUBLIC");
    try {
      await expectProvisionRefused();
      expect((await admin.query(`SELECT EXISTS (
        SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
        WHERE p.oid='pg_catalog.pg_control_system()'::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE'
      ) AS remains`)).rows[0].remains).toBe(true);
    } finally { await admin.query("REVOKE EXECUTE ON FUNCTION pg_catalog.pg_control_system() FROM PUBLIC"); }

    await admin.query("GRANT EXECUTE ON FUNCTION pg_catalog.pg_read_file(text) TO lares_app");
    try {
      await expectProvisionRefused();
      expect((await admin.query("SELECT has_function_privilege('lares_app','pg_catalog.pg_read_file(text)','EXECUTE') AS remains")).rows[0].remains).toBe(true);
    } finally { await admin.query("REVOKE EXECUTE ON FUNCTION pg_catalog.pg_read_file(text) FROM lares_app"); }
  });

  it("refuses managed-role grants and defaults that could affect another object or database", async () => {
    await admin.query("GRANT lares_financial TO lares_app");
    try {
      await expectProvisionRefused();
      expect((await admin.query("SELECT EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid JOIN pg_roles g ON g.oid=m.member WHERE r.rolname='lares_financial' AND g.rolname='lares_app') AS remains")).rows[0].remains).toBe(true);
    } finally { await admin.query("REVOKE lares_financial FROM lares_app"); }

    await admin.query("ALTER DEFAULT PRIVILEGES FOR ROLE lares_schema_owner IN SCHEMA public GRANT SELECT ON TABLES TO lares_app");
    try {
      await expectProvisionRefused();
      expect((await admin.query("SELECT EXISTS (SELECT 1 FROM pg_default_acl WHERE defaclnamespace='public'::regnamespace) AS remains")).rows[0].remains).toBe(true);
    } finally { await admin.query("ALTER DEFAULT PRIVILEGES FOR ROLE lares_schema_owner IN SCHEMA public REVOKE SELECT ON TABLES FROM lares_app"); }
  });

  it("refuses ACL authority for a managed role in another database and leaves it there", async () => {
    await admin.query("CREATE DATABASE privilege_probe_external");
    const connection = new URL(container.getConnectionUri());
    connection.pathname = "/privilege_probe_external";
    const external = quietPool({ connectionString: connection.toString(), max: 1 });
    try {
      await external.query("GRANT CREATE ON SCHEMA public TO lares_app");
      await expectProvisionRefused();
      expect((await external.query("SELECT has_schema_privilege('lares_app','public','CREATE') AS remains")).rows[0].remains).toBe(true);
    } finally {
      await external.end();
      await admin.query("DROP DATABASE privilege_probe_external");
    }
  });

  it("rejects unapproved database and role operations without exposing database details", async () => {
    const operator = await admin.connect();
    try {
      await expectDenied(() => app.query("CREATE DATABASE role_probe_database"));
      await admin.query("CREATE ROLE privilege_probe_unrelated LOGIN PASSWORD 'unrelated-role-test-password-0123456789' NOSUPERUSER NOCREATEDB NOCREATEROLE");
      const connection = new URL(container.getConnectionUri());
      connection.username = "privilege_probe_unrelated";
      connection.password = "unrelated-role-test-password-0123456789";
      const unrelated = quietPool({ connectionString: connection.toString(), max: 1 });
      try { await expectDenied(() => unrelated.query("SELECT 1")); }
      finally {
        await unrelated.end();
        await admin.query("DROP ROLE privilege_probe_unrelated");
      }
      await expect(provisionEngineDatabasePrivileges(operator, {
        expectedDatabase: "wrong-database",
        passwords: { application: appPassword, financial: financialPassword, outsideCustody: outsideCustodyPassword },
      })).rejects.toThrow("Database privilege setup could not be confirmed; inspect the database before retrying.");
    } finally { operator.release(); }
  });
});
