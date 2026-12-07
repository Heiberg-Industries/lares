// Export and erase for someone who is not a member and spoke in a shared room (ADR-0037).
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { roomOtherPersonKey } from "@lares/agent-kit/conversation-record";
import { startThreeSpellingsDb, FIXTURE_OWNER, type TestDb } from "./helpers/three-spellings.js";
import { exportPerson } from "../lib/export-person.js";
import { eraseRoomSpeaker, exportRoomSpeaker, parseRoomSpeaker, renderRoomSpeakerErase } from "../lib/room-speaker.js";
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

describe("room speaker export and erase", () => {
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
