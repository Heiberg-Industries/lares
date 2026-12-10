// Export and erase for someone who is not a member and spoke in a shared room (ADR-0037).
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { roomOtherPersonKey } from "@lares/agent-kit/conversation-record";
import { startThreeSpellingsDb, FIXTURE_OWNER, type TestDb } from "./helpers/three-spellings.js";
import { exportPerson, OPEN_CONVERSATION_NOT_REACHED } from "../lib/export-person.js";
import { eraseRoomSpeaker, exportRoomSpeaker, parseRoomSpeaker, renderRoomSpeakerErase, renderRoomSpeakerExport } from "../lib/room-speaker.js";
import { main as eraseMain } from "../bin/erase-person.js";
import { main as exportMain } from "../bin/export-person.js";

let db: TestDb;
let work: string;
const A = "slack:T0AAAA:U0SAME", B = "slack:T0BBBB:U0SAME";
const insert = (key: string, turn: string) => db.pool.query(
  `INSERT INTO conversation_entries (agent, session_id, turn_id, door, person_key, origin, input, reply, at)
   VALUES ('fixture-agent', 's', $2, 'slack', $1, 'third_party', 'said ' || $2, 'ok', now())`, [key, turn]);
const count = async (key: string) => Number((await db.pool.query("SELECT count(*)::int n FROM conversation_entries WHERE person_key=$1", [key])).rows[0].n);

beforeEach(async () => {
  db = await startThreeSpellingsDb();
  work = mkdtempSync(join(tmpdir(), "room-speaker-"));
  await insert(roomOtherPersonKey("slack", "T0AAAA", "U0SAME"), "a1");
  await insert(roomOtherPersonKey("slack", "T0AAAA", "U0SAME"), "a2");
  await insert(roomOtherPersonKey("slack", "T0BBBB", "U0SAME"), "b1");
}, 180_000);
afterEach(async () => { await db.stop(); rmSync(work, { recursive: true, force: true }); });

// A spending record and an audit record that name the speaker, next to the owner's own (unrelated) ones.
const BUDGET = "a7777777-7777-4777-8777-777777777777";
async function seedIdentityRecords(workspace: string, speaker: string) {
  const ref = { kind: "door-other", binding: { door: "slack", workspace, room: "C0ROOM", speaker, memberId: FIXTURE_OWNER }, turnId: "t", turnSequence: 1 };
  // The reference can only be set when the attempt is made, so make a second attempt beside the fixture's own.
  await db.pool.query(
    `INSERT INTO budget_attempts(invocation_hash,id,ticket_hash,installation_account_id,member_account_id,binding_id,live_member_id,installation_window_id,member_window_id,endpoint_hash,credential_generation,installation_policy_generation,member_policy_generation,endpoint_generation,recovery_epoch,request_hash,authority_hash,authority_reference,profile_hash,reserved_amount,installation_cap_snapshot,member_cap_snapshot,created_at,expires_at)
       SELECT repeat('d',64),$2::uuid,repeat('e',64),'a1111111-1111-4111-8111-111111111111','a2222222-2222-4222-8222-222222222222','a4444444-4444-4444-8444-444444444444',$1,'a6666666-6666-4666-8666-666666666666','a3333333-3333-4333-8333-333333333333',repeat('a',64),0,0,0,0,'fixture-epoch',repeat('1',64),repeat('2',64),$3::jsonb,repeat('c',64),0.1,1,1,t,t+interval '30 seconds' FROM(SELECT clock_timestamp() AS t)c`,
    [FIXTURE_OWNER, BUDGET, JSON.stringify(ref)]);
  await db.pool.query(
    "INSERT INTO keeper_audit (action, actor, input, outcome) VALUES ('outside.run', $1, $2::jsonb, 'ok')",
    [FIXTURE_OWNER, JSON.stringify({ place: "room-other", door: "slack", room: "C0ROOM", workspace, speaker, tool: "lookup" })]);
}
const spendingRow = async () => (await db.pool.query("SELECT authority_reference, reserved_amount::text AS r, state FROM budget_attempts WHERE id = $1", [BUDGET])).rows[0];
const auditInputs = async () => (await db.pool.query("SELECT input FROM keeper_audit WHERE action = 'outside.run'")).rows.map(r => r.input);

describe("room speaker export and erase", () => {
  it("erase removes the speaker's identity from the spending and audit records and keeps the amounts and evidence", async () => {
    await seedIdentityRecords("T0AAAA", "U0SAME");
    const before = await spendingRow();
    expect(JSON.stringify(before.authority_reference)).toContain("U0SAME");
    const practice = await eraseRoomSpeaker(db.pool, { speaker: A, apply: false });
    expect(practice).toMatchObject({ spendingRows: 1, auditRows: 1, redacted: 0 });
    expect(JSON.stringify((await spendingRow()).authority_reference)).toContain("U0SAME");
    const done = await eraseRoomSpeaker(db.pool, { speaker: A, apply: true });
    expect(done.redacted).toBe(2);
    const after = await spendingRow();
    expect(after.authority_reference).toBeNull();
    expect({ r: after.r, state: after.state }).toEqual({ r: before.r, state: before.state });
    const inputs = await auditInputs();
    expect(inputs).toHaveLength(1);
    expect(JSON.stringify(inputs)).not.toMatch(/T0AAAA|U0SAME/);
    expect(inputs[0]).toMatchObject({ place: "room-other", room: "C0ROOM", tool: "lookup" });
  });

  it("erase leaves another workspace's same user id alone", async () => {
    await seedIdentityRecords("T0BBBB", "U0SAME");
    const done = await eraseRoomSpeaker(db.pool, { speaker: A, apply: true });
    expect(done.redacted).toBe(0);
    expect(JSON.stringify((await spendingRow()).authority_reference)).toContain("T0BBBB");
    expect(JSON.stringify(await auditInputs())).toContain("T0BBBB");
  });

  it("export includes the spending and audit records for that person, and not another workspace's", async () => {
    await seedIdentityRecords("T0AAAA", "U0SAME");
    const out = join(work, "full");
    const r = await exportRoomSpeaker(db.pool, { speaker: A, outDir: out });
    expect(r).toMatchObject({ refusals: [], spendingRows: 1, auditRows: 1 });
    expect(JSON.parse(readFileSync(join(out, "data/budget_attempts.json"), "utf8"))).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(out, "data/keeper_audit.json"), "utf8"))[0].input.speaker).toBe("U0SAME");
    const none = await exportRoomSpeaker(db.pool, { speaker: B, outDir: join(work, "other") });
    expect(none).toMatchObject({ spendingRows: 0, auditRows: 0 });
    expect(existsSync(join(work, "other", "data/budget_attempts.json"))).toBe(false);
  });

  it("parses only door:workspace:id of a known door", () => {
    expect(parseRoomSpeaker(A)?.key).toBe("room-other:slack:T0AAAA:U0SAME");
    for (const bad of ["slack:U1", "nowhere:T:U", "slack:T:U:X", "slack::U", FIXTURE_OWNER]) expect(parseRoomSpeaker(bad)).toBeUndefined();
  });

  it("exports one person in one workspace and nobody else", async () => {
    const out = join(work, "out");
    const r = await exportRoomSpeaker(db.pool, { speaker: A, outDir: out });
    expect(r.refusals).toEqual([]);
    const rows = JSON.parse(readFileSync(join(out, "data/conversation_entries.json"), "utf8"));
    expect(rows.map((x: { turn_id: string }) => x.turn_id).sort()).toEqual(["a1", "a2"]);
    expect(existsSync(join(out, "manifest.json"))).toBe(true);
  });

  it("the export says a conversation still in progress is not included, in the manifest and the printout", async () => {
    const out = join(work, "open-turn");
    const r = await exportRoomSpeaker(db.pool, { speaker: A, outDir: out });
    expect(r.refusals).toEqual([]);
    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    expect(manifest.notIncluded).toEqual([OPEN_CONVERSATION_NOT_REACHED]);
    const printout = renderRoomSpeakerExport(r);
    expect(printout).toContain(OPEN_CONVERSATION_NOT_REACHED);
    expect(printout).not.toContain("Nothing else is held about them");
  });

  it("refuses a name that is not a room speaker, and writes nothing", async () => {
    const out = join(work, "out");
    const r = await exportRoomSpeaker(db.pool, { speaker: FIXTURE_OWNER, outDir: out });
    expect(r.refusals.length).toBe(1);
    expect(existsSync(out)).toBe(false);
  });

  it("a member's export does not include a room speaker's turns", async () => {
    const out = join(work, "member");
    const r = await exportPerson(db.pool, { person: FIXTURE_OWNER, outDir: out });
    expect(r.refusals).toEqual([]);
    expect(readFileSync(join(out, "data/conversation_entries.json"), "utf8")).not.toContain("room-other");
  });

  it("erase is a practice run by default, then removes one person in one workspace only", async () => {
    const dry = await eraseRoomSpeaker(db.pool, { speaker: A, apply: false });
    expect(dry).toMatchObject({ rows: 2, deleted: 0 });
    expect(await count("room-other:slack:T0AAAA:U0SAME")).toBe(2);
    const done = await eraseRoomSpeaker(db.pool, { speaker: A, apply: true });
    expect(done.deleted).toBe(2);
    expect(await count("room-other:slack:T0AAAA:U0SAME")).toBe(0);
    expect(await count("room-other:slack:T0BBBB:U0SAME")).toBe(1);
    expect(await count(FIXTURE_OWNER)).toBe(1);
  });

  it("an applied erase says plainly that a conversation still open is not covered, and a practice run does not claim it", async () => {
    const dry = renderRoomSpeakerErase(await eraseRoomSpeaker(db.pool, { speaker: A, apply: false }));
    expect(dry).toContain("Practice run");
    const done = renderRoomSpeakerErase(await eraseRoomSpeaker(db.pool, { speaker: A, apply: true }));
    expect(done).toMatch(/Erased \d+ conversation/);
    expect(done).toContain("still open is not covered");
  });

  it("the commands take the flag, and the member erase still refuses a non-member", async () => {
    const lines: string[] = [];
    expect(await eraseMain(["--room-speaker", B, "--apply"], { db: db.pool, out: s => lines.push(s) })).toBe(0);
    expect(await count("room-other:slack:T0BBBB:U0SAME")).toBe(0);
    expect(await exportMain(["--room-speaker", A, "--out", join(work, "cli")], { db: db.pool, out: s => lines.push(s) })).toBe(0);
    expect(await eraseMain(["--room-speaker", A, "somebody"], { db: db.pool, out: s => lines.push(s) })).toBe(1);
    expect(await eraseMain(["slack:T0AAAA:U0SAME"], { db: db.pool, out: s => lines.push(s) })).toBe(1);
  });
});
