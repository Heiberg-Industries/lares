import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { quiet } from "./helpers/quiet-pool.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  makeConversationRecord,
  DEFAULT_RETENTION_MONTHS,
  readRetentionMonths,
  writeRetentionMonths,
  cutoffFor,
  pruneForOwner,
  roomOtherPersonKey,
} from "../src/conversation-record.js";

const sqlDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "services", "box", "sql");
const migration = readFileSync(join(sqlDir, "001_baseline.sql"), "utf8");
const audienceMigration = readFileSync(join(sqlDir, "030_conversation_audience.sql"), "utf8");
const webInboxMigration = readFileSync(join(sqlDir, "004_web_inbox.sql"), "utf8");

let container: StartedPostgreSqlContainer;
let pool: Pool;

beforeAll(async () => {
  container = await new PostgreSqlContainer("pgvector/pgvector:pg16").start();
  pool = quiet(new Pool({ connectionString: container.getConnectionUri() }));
  await pool.query(migration);
  await pool.query(webInboxMigration);
  await pool.query(audienceMigration);
}, 120_000);
afterAll(async () => { await pool?.end(); await container?.stop(); });
beforeEach(async () => { await pool.query("TRUNCATE conversation_entries"); });

const base = {
  agent: "canary", sessionId: "s1", turnId: "t1", door: "slack",
  personKey: "fixture-owner", origin: "owner" as const,
  input: "hello", reply: "hi", proposals: ["calendar.create_event"],
  at: new Date("2026-09-18T10:00:00Z"),
};

describe("conversation_entries", () => {

  it("the audience migration is safe to apply again", async () => {
    await expect(pool.query(audienceMigration)).resolves.toBeDefined();
    await makeConversationRecord(pool).append({
      ...base, audienceMemberId: "fixture-owner", audienceAddress: "slack-user:fixture", audienceAccessRevision: 7,
    });
  });

  it("appends and reads back every field", async () => {
    const r = makeConversationRecord(pool);
    const row = await r.append({ ...base, audienceMemberId: "fixture-owner", audienceAddress: "slack-user:fixture", audienceAccessRevision: 7 });
    expect(row.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(row.origin).toBe("owner");
    expect(row.proposals).toEqual(["calendar.create_event"]);
    expect(row.lane).toBeNull();
    expect(row.audienceMemberId).toBe("fixture-owner");
    expect(row.audienceAddress).toBe("slack-user:fixture");
    expect(row.audienceAccessRevision).toBe(7);
    expect(row.at.toISOString()).toBe("2026-09-18T10:00:00.000Z");
  });

  it("is append-only: the same turn twice is two rows, not an overwrite", async () => {
    const r = makeConversationRecord(pool);
    await r.append(base);
    await r.append({ ...base, reply: "corrected" });
    const { rows } = await pool.query("SELECT reply FROM conversation_entries ORDER BY recorded_at");
    expect(rows.map((x) => x.reply)).toEqual(["hi", "corrected"]);
  });

  it("keeps the same Slack user id in two workspaces apart: export and erase touch one person only", async () => {
    const r = makeConversationRecord(pool);
    const one = roomOtherPersonKey("slack", "T0ONE", "U0SAME"), two = roomOtherPersonKey("slack", "T0TWO", "U0SAME");
    expect(one).not.toBe(two);
    await r.append({ ...base, personKey: one, origin: "third_party", input: "from one" });
    await r.append({ ...base, personKey: two, origin: "third_party", input: "from two" });
    expect((await r.forPerson(one)).map((e) => e.input)).toEqual(["from one"]);
    expect(await r.erasePerson(one)).toBe(1);
    expect((await r.forPerson(two)).map((e) => e.input)).toEqual(["from two"]);
  });

  it("refuses a class that is not one of the five", async () => {
    await expect(
      pool.query(
        "INSERT INTO conversation_entries (agent, session_id, turn_id, door, person_key, origin, input, reply, proposals, at) VALUES ('a','s','t','slack','p','hearsay','i','r','{}',now())",
      ),
    ).rejects.toThrow(/conversation_entries_origin_check/);
  });

  it("since() is strict and ordered", async () => {
    const r = makeConversationRecord(pool);
    await r.append({ ...base, turnId: "t1", at: new Date("2026-09-18T10:00:00Z") });
    await r.append({ ...base, turnId: "t2", at: new Date("2026-09-18T11:00:00Z") });
    const got = await r.since({ agent: "canary", since: new Date("2026-09-18T10:00:00Z") });
    expect(got.map((e) => e.turnId)).toEqual(["t2"]);
  });

  it("since({excludeLanes}) drops scheduled turns, the way the dream cycle needs", async () => {
    const r = makeConversationRecord(pool);
    await r.append({ ...base, turnId: "t1", lane: "morning-brief", origin: "system" });
    await r.append({ ...base, turnId: "t2", at: new Date("2026-09-18T11:00:00Z") });
    const got = await r.since({ agent: "canary", since: new Date("2026-09-18T09:00:00Z"), excludeLanes: true });
    expect(got.map((e) => e.turnId)).toEqual(["t2"]);
  });

  it("forPerson finds one person's entries and nobody else's", async () => {
    const r = makeConversationRecord(pool);
    await r.append(base);
    await r.append({ ...base, turnId: "t2", personKey: "someone-else" });
    expect((await r.forPerson("fixture-owner")).map((e) => e.turnId)).toEqual(["t1"]);
  });

  it("continuity is restricted to a captured private member, address, door and trusted origins", async () => {
    const r = makeConversationRecord(pool);
    const privateRow = { ...base, audienceMemberId: "fixture-owner", audienceAddress: "slack-user:fixture", audienceAccessRevision: 7 };
    await r.append(privateRow);
    await r.append({ ...privateRow, turnId: "other-member", audienceMemberId: "someone-else" });
    await r.append({ ...privateRow, turnId: "other-door", door: "telegram" });
    await r.append({ ...privateRow, turnId: "legacy", audienceMemberId: null, audienceAddress: null, audienceAccessRevision: null });
    await r.append({ ...privateRow, turnId: "untrusted", origin: "third_party" });
    await r.append({ ...privateRow, turnId: "proactive-1", origin: "system", lane: "brief", at: new Date("2026-09-18T10:01:00Z") });
    await r.append({ ...privateRow, turnId: "proactive-2", origin: "system", lane: "brief", at: new Date("2026-09-18T10:02:00Z") });
    await r.append({ ...privateRow, turnId: "proactive-3", origin: "system", lane: "brief", at: new Date("2026-09-18T10:03:00Z") });
    const found = await r.forAudience({ agent: "canary", memberId: "fixture-owner", address: "slack-user:fixture", door: "slack", accessRevision: 7, since: new Date("2026-09-18T09:00:00Z") });
    expect(found.map(entry => entry.turnId)).toEqual(["t1", "proactive-1", "proactive-2", "proactive-3"]);
    expect(await r.forAudience({ agent: "canary", memberId: "fixture-owner", address: "slack-user:fixture", door: "slack", accessRevision: 8, since: new Date("2026-09-18T09:00:00Z") })).toEqual([]);
  });

  it("keeps a captured approval card only while its exact request remains pending", async () => {
    await pool.query(`INSERT INTO approval_asks (request_id, call_id, agent, tool, payload_hash)
      VALUES ('approval-pending','call-pending','canary','calendar.create_event','hash-pending'),
             ('approval-settled','call-settled','canary','gmail_send','hash-settled')`);
    const r = makeConversationRecord(pool);
    const audience = { audienceMemberId: "fixture-owner", audienceAddress: "slack-user:fixture", audienceAccessRevision: 7 };
    await r.append({ ...base, ...audience, origin: "third_party", turnId: "pending-card", input: "", reply: "Create the event?\nChoices: Approve / Cancel", proposals: ["calendar.create_event"], approvalRequestId: "approval-pending" });
    await r.append({ ...base, ...audience, origin: "third_party", turnId: "settled-card", input: "", reply: "Send the reply?", proposals: ["gmail_send"], approvalRequestId: "approval-settled" });
    await pool.query("UPDATE approval_asks SET answered_at=now(), outcome='cancelled' WHERE request_id='approval-settled'");
    const found = await r.forAudience({ agent: "canary", memberId: "fixture-owner", address: "slack-user:fixture", door: "slack", accessRevision: 7, since: new Date("2026-09-18T09:00:00Z") });
    expect(found.map(row => row.approvalRequestId)).toEqual(["approval-pending"]);
    expect(found[0]?.origin).toBe("third_party");
  });

  it("pruneBefore removes only what is older and reports how many", async () => {
    const r = makeConversationRecord(pool);
    await r.append({ ...base, turnId: "old", at: new Date("2025-01-01T00:00:00Z") });
    await r.append({ ...base, turnId: "new" });
    expect(await r.pruneBefore(new Date("2026-01-01T00:00:00Z"))).toBe(1);
    const { rows } = await pool.query("SELECT turn_id FROM conversation_entries");
    expect(rows.map((x) => x.turn_id)).toEqual(["new"]);
  });
});

describe("retention", () => {
  it("no row means twelve months", async () => {
    expect(await readRetentionMonths(pool, "fixture-owner")).toBe(12);
    expect(DEFAULT_RETENTION_MONTHS).toBe(12);
  });

  it("keep forever is a real, storable answer", async () => {
    await writeRetentionMonths(pool, "fixture-owner", null, "console");
    expect(await readRetentionMonths(pool, "fixture-owner")).toBeNull();
  });

  it("a shorter window stores and reads back", async () => {
    await writeRetentionMonths(pool, "fixture-owner", 3, "console");
    expect(await readRetentionMonths(pool, "fixture-owner")).toBe(3);
  });

  it("refuses zero and negatives at the database, not only in code", async () => {
    await expect(
      pool.query("INSERT INTO conversation_retention (owner, months) VALUES ('x', 0)"),
    ).rejects.toThrow(/conversation_retention_months_check/);
    await expect(
      pool.query("INSERT INTO conversation_retention (owner, months) VALUES ('y', -1)"),
    ).rejects.toThrow(/conversation_retention_months_check/);
  });

  it("cutoffFor is exact, and undefined for keep-forever", () => {
    expect(cutoffFor(12, new Date("2026-09-18T00:00:00Z"))!.toISOString()).toBe("2025-09-18T00:00:00.000Z");
    expect(cutoffFor(null, new Date("2026-09-18T00:00:00Z"))).toBeUndefined();
  });
});

describe("pruneForOwner also prunes room-speaker turns", () => {
  it("removes room-other rows past the cutoff and keeps recent ones", async () => {
    const ins = (key: string, days: number) =>
      pool.query(
        `INSERT INTO conversation_entries (agent, session_id, turn_id, door, person_key, origin, input, reply, at)
         VALUES ('a', 's', 't' || $1::text, 'slack', $2, 'third_party', 'in', 'out', now() - ($3 || ' days')::interval)`,
        [Math.random().toString(36).slice(2), key, String(days)],
      );
    await ins("room-other:slack:T1:U9", 400);
    await ins("room-other:slack:T1:U9", 1);
    await ins("someone-else", 400);
    await ins("fixture-owner", 1);
    const out = await pruneForOwner(pool, { owner: "fixture-owner", now: new Date(), agent: "a" });
    expect(out.deleted).toBe(1);
    const { rows } = await pool.query<{ person_key: string }>("SELECT person_key FROM conversation_entries ORDER BY person_key");
    expect(rows.map((r) => r.person_key)).toEqual(["fixture-owner", "room-other:slack:T1:U9", "someone-else"]);
  });
});

describe("pruneForOwner room-speaker turns stay with their owner's agents", () => {
  it("two owners with different retention: each prune touches only its own agents' rooms", async () => {
    const ins = (agent: string, key: string, days: number) =>
      pool.query(
        `INSERT INTO conversation_entries (agent, session_id, turn_id, door, person_key, origin, input, reply, at)
         VALUES ($1, 's', 't' || $2::text, 'slack', $3, 'third_party', 'in', 'out', now() - ($4 || ' days')::interval)`,
        [agent, Math.random().toString(36).slice(2), key, String(days)],
      );
    await writeRetentionMonths(pool, "owner-short", 1, "t");
    await writeRetentionMonths(pool, "owner-long", 36, "t");
    await ins("agent-short", "owner-short", 1);
    await ins("agent-long", "owner-long", 1);
    await ins("agent-short", "room-other:slack:T1:U1", 400);
    await ins("agent-long", "room-other:slack:T1:U2", 400);
    const out = await pruneForOwner(pool, { owner: "owner-short", now: new Date(), agent: "agent-short" });
    expect(out.deleted).toBe(1);
    const { rows } = await pool.query<{ agent: string }>("SELECT agent FROM conversation_entries WHERE person_key LIKE 'room-other:%'");
    expect(rows.map((r) => r.agent)).toEqual(["agent-long"]);
  });
});

describe("pruneForOwner room-speaker rows do not depend on the owner's own rows", () => {
  const ins = (agent: string, key: string, days: number) =>
    pool.query(
      `INSERT INTO conversation_entries (agent, session_id, turn_id, door, person_key, origin, input, reply, at)
       VALUES ($1, 's', 't' || $2::text, 'slack', $3, 'third_party', 'in', 'out', now() - ($4 || ' days')::interval)`,
      [agent, Math.random().toString(36).slice(2), key, String(days)],
    );
  const roomRows = async () =>
    (await pool.query("SELECT 1 FROM conversation_entries WHERE person_key LIKE 'room-other:%'")).rowCount;

  it("the owner's own rows age out first; the next run still deletes the old room rows", async () => {
    await ins("agent-a", "fixture-owner", 400);
    await ins("agent-a", "room-other:slack:T1:U1", 400);
    await ins("agent-a", "room-other:slack:T1:U1", 1);
    const now = new Date();
    await pruneForOwner(pool, { owner: "fixture-owner", now, agent: "agent-a", batchLimit: 1 });
    const second = await pruneForOwner(pool, { owner: "fixture-owner", now, agent: "agent-a" });
    expect(second.deleted).toBe(1);
    expect(await roomRows()).toBe(1);
  });

  it("a batch limit that splits the rows across two runs still deletes all of them", async () => {
    for (let i = 0; i < 3; i++) await ins("agent-a", "room-other:slack:T1:U1", 400);
    const now = new Date();
    const first = await pruneForOwner(pool, { owner: "fixture-owner", now, agent: "agent-a", batchLimit: 2 });
    expect(first.batchLimited).toBe(true);
    await pruneForOwner(pool, { owner: "fixture-owner", now, agent: "agent-a", batchLimit: 2 });
    expect(await roomRows()).toBe(0);
  });

  it("without an agent no room row is touched", async () => {
    await ins("agent-a", "room-other:slack:T1:U1", 400);
    await pruneForOwner(pool, { owner: "fixture-owner", now: new Date() });
    expect(await roomRows()).toBe(1);
  });
});

describe("pruneForOwner prunes memory_reads with the conversation it belongs to", () => {
  it("prunes a person's read records on the same cutoff as their conversation", async () => {
    await pool.query(
      `INSERT INTO memory_reads (session_id, turn_id, owner, kind, ref, at) VALUES
         ('old', 't1', 'fixture-owner', 'standing_fact', '1', now() - interval '400 days'),
         ('new', 't1', 'fixture-owner', 'standing_fact', '2', now())`,
    );
    const out = await pruneForOwner(pool, { owner: "fixture-owner", now: new Date() });
    expect(out.deletedReads).toBe(1);
    const { rows } = await pool.query<{ session_id: string }>("SELECT session_id FROM memory_reads");
    expect(rows.map((r) => r.session_id)).toEqual(["new"]);
  });

  it("deletes no read record when retention is 'keep forever'", async () => {
    await writeRetentionMonths(pool, "fixture-owner", null, "test");
    const out = await pruneForOwner(pool, { owner: "fixture-owner", now: new Date() });
    expect(out.outcome).toBe("kept-forever");
    expect(out.deletedReads).toBe(0);
  });

  it("survives a box that has not applied 075", async () => {
    await writeRetentionMonths(pool, "fixture-owner", 12, "test");
    await pool.query("DROP TABLE memory_reads");
    const out = await pruneForOwner(pool, { owner: "fixture-owner", now: new Date() });
    expect(out.outcome).toBe("pruned");
    expect(out.deletedReads).toBe(0);
  });
});
