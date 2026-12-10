// services/box/lib/room-speaker.ts — export and erase for someone who is NOT a member: a person who
// mentioned the agent in a shared room (ADR-0037).
//
// Their turns are kept with the conversation under one key, `room-other:<door>:<workspace>:<id>`
// (the platform, the platform's workspace and the person's own id together, because the same user id can
// exist in two Slack workspaces). The member commands refuse anybody the register does not hold, and
// that refusal stays. This is the one other thing they may reach: that one key in the conversation table, and
// the person's own identity (platform, workspace, user id) where the spending and audit records carry it.
// No register lookup, no vault. The amounts and the audit evidence are kept, as the member erase keeps them.

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { ROOM_OTHER_KEY_PREFIX, roomOtherPersonKey } from "@lares/agent-kit/conversation-record";
import { isKnownDoor } from "@lares/agent-kit/door-kinds";
import type { Queryable } from "./db.js";
import { OPEN_CONVERSATION_NOT_REACHED, outDirRefusals } from "./export-person.js";

const PART = /^[^\s:,;\x00-\x1f\x7f]{1,256}$/;

/** `<door>:<workspace>:<id>`, as written on the command line, to the stored key; nothing when it is not that shape. */
export function parseRoomSpeaker(text: string): { key: string; label: string } | undefined {
  const parts = text.split(":");
  if (parts.length !== 3 || !parts.every(p => PART.test(p)) || !isKnownDoor(parts[0])) return undefined;
  return { key: roomOtherPersonKey(parts[0]!, parts[1]!, parts[2]!), label: text };
}

export const ROOM_SPEAKER_HELP =
  "A person who is not a member but spoke in a shared room is named <door>:<workspace>:<id>, for example slack:T0WORKSPACE:U0PERSON " +
  "(the platform, its workspace id and the person's own id).";

export interface RoomSpeakerExport { person: string; outDir: string; rows: number; spendingRows: number; auditRows: number; refusals: string[] }
export interface RoomSpeakerErase { person: string; dryRun: boolean; rows: number; deleted: number; spendingRows: number; auditRows: number; redacted: number; refusals: string[] }

/** The records that name the person by platform, workspace and user id: the spending record's authority reference
 * (kind `door-other`) and the audit record's input of a lookup they ran. Matched on all three parts together. */
const SPENDING_MATCH = "authority_reference->>'kind' = 'door-other' AND authority_reference->'binding'->>'door' = $1 " +
  "AND authority_reference->'binding'->>'workspace' = $2 AND authority_reference->'binding'->>'speaker' = $3";
const AUDIT_MATCH = "input->>'door' = $1 AND input->>'workspace' = $2 AND input->>'speaker' = $3";

export async function exportRoomSpeaker(db: Queryable, opts: { speaker: string; outDir: string }): Promise<RoomSpeakerExport> {
  const outDir = resolve(opts.outDir);
  const report: RoomSpeakerExport = { person: opts.speaker, outDir, rows: 0, spendingRows: 0, auditRows: 0, refusals: [] };
  const who = parseRoomSpeaker(opts.speaker);
  if (!who) { report.refusals.push(`"${opts.speaker}" is not a room speaker. ${ROOM_SPEAKER_HELP}`); return report; }
  report.refusals.push(...outDirRefusals(outDir, []));
  if (report.refusals.length) return report;
  const { rows } = await db.query<Record<string, unknown>>(
    "SELECT * FROM conversation_entries WHERE person_key = $1 AND person_key LIKE $2 ORDER BY at", [who.key, `${ROOM_OTHER_KEY_PREFIX}%`]);
  report.rows = rows.length;
  const id = who.key.slice(ROOM_OTHER_KEY_PREFIX.length).split(":");
  // What was spent and what was looked up for them. Whose money it was is the owner's; the identity in it is theirs.
  const spending = await db.query<Record<string, unknown>>(
    `SELECT id, state, reserved_amount, actual_amount, highest_observed_liability, created_at, admitted_at, authority_reference
       FROM budget_attempts WHERE ${SPENDING_MATCH} ORDER BY created_at`, id);
  const audit = await db.query<Record<string, unknown>>(
    `SELECT id, operation_id, action, actor, input, outcome, detail, at, completed_at FROM keeper_audit WHERE ${AUDIT_MATCH} ORDER BY at`, id);
  report.spendingRows = spending.rows.length;
  report.auditRows = audit.rows.length;
  const outExisted = existsSync(outDir);
  const made: string[] = [];
  try {
    if (!outExisted) mkdirSync(outDir, { recursive: true, mode: 0o700 });
    chmodSync(outDir, 0o700);
    const files: Array<{ name: string; rows: number; sha256: string }> = [];
    const put = (name: string, body: string, n: number) => {
      const abs = join(outDir, name);
      mkdirSync(join(abs, ".."), { recursive: true, mode: 0o700 });
      made.push(abs);
      writeFileSync(abs, body, { mode: 0o600 });
      chmodSync(abs, 0o600);
      files.push({ name, rows: n, sha256: createHash("sha256").update(body).digest("hex") });
    };
    if (rows.length) put("data/conversation_entries.json", JSON.stringify(rows, null, 2) + "\n", rows.length);
    if (spending.rows.length) put("data/budget_attempts.json", JSON.stringify(spending.rows, null, 2) + "\n", spending.rows.length);
    if (audit.rows.length) put("data/keeper_audit.json", JSON.stringify(audit.rows, null, 2) + "\n", audit.rows.length);
    made.push(join(outDir, "manifest.json"));
    writeFileSync(join(outDir, "manifest.json"), JSON.stringify({ person: who.label, date: new Date().toISOString().slice(0, 10), files, withheld: [], notIncluded: [OPEN_CONVERSATION_NOT_REACHED] }, null, 2) + "\n", { mode: 0o600 });
  } catch (err) {
    if (!outExisted) rmSync(outDir, { recursive: true, force: true });
    else { for (const f of made) rmSync(f, { force: true }); rmSync(join(outDir, "data"), { recursive: true, force: true }); }
    report.rows = 0; report.spendingRows = 0; report.auditRows = 0;
    report.refusals.push(`This export was stopped, and what it had already written was removed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return report;
}

export async function eraseRoomSpeaker(db: Queryable, opts: { speaker: string; apply: boolean }): Promise<RoomSpeakerErase> {
  const report: RoomSpeakerErase = { person: opts.speaker, dryRun: !opts.apply, rows: 0, deleted: 0, spendingRows: 0, auditRows: 0, redacted: 0, refusals: [] };
  const who = parseRoomSpeaker(opts.speaker);
  if (!who) { report.refusals.push(`"${opts.speaker}" is not a room speaker. ${ROOM_SPEAKER_HELP}`); return report; }
  const found = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM conversation_entries WHERE person_key = $1", [who.key]);
  report.rows = Number(found.rows[0]?.n ?? 0);
  const id = who.key.slice(ROOM_OTHER_KEY_PREFIX.length).split(":");
  report.spendingRows = Number((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM budget_attempts WHERE ${SPENDING_MATCH}`, id)).rows[0]?.n ?? 0);
  report.auditRows = Number((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM keeper_audit WHERE ${AUDIT_MATCH}`, id)).rows[0]?.n ?? 0);
  if (opts.apply) {
    // Identity first, then the conversation: if this stops half-way it has not said "erased", and running it again is safe.
    // The spending record keeps its amounts and hashes; only the authority reference, which names the person, goes.
    const a = await db.query(`UPDATE budget_attempts SET authority_reference = NULL WHERE ${SPENDING_MATCH}`, id);
    const b = await db.query(`UPDATE keeper_audit SET input = input - 'door' - 'workspace' - 'speaker' WHERE ${AUDIT_MATCH}`, id);
    report.redacted = (a.rowCount ?? 0) + (b.rowCount ?? 0);
    const r = await db.query("DELETE FROM conversation_entries WHERE person_key = $1", [who.key]);
    report.deleted = r.rowCount ?? 0;
  }
  return report;
}

export function renderRoomSpeakerExport(r: RoomSpeakerExport): string {
  if (r.refusals.length) return ["**Nothing was written.**", "", ...r.refusals.map(x => `- ${x}`)].join("\n");
  return `Exported ${r.rows} conversation ${r.rows === 1 ? "entry" : "entries"} from ${r.person} to ${r.outDir}. Their spending records (${r.spendingRows}) and audit records (${r.auditRows}) are included when they exist; the amounts are the owner's, the identity is theirs. Not included: ${OPEN_CONVERSATION_NOT_REACHED}`;
}

/** Said after every applied erase, true or not: a turn of theirs that is still open writes its row when it ends. */
export const ROOM_SPEAKER_OPEN_TURN_NOTE =
  "A conversation of theirs that is still open is not covered: its last exchange is saved when the turn ends, " +
  "which can be after this erase. Run this command again once that conversation has finished, and check that it finds nothing left.";

export function renderRoomSpeakerErase(r: RoomSpeakerErase): string {
  if (r.refusals.length) return ["**Nothing was erased.**", "", ...r.refusals.map(x => `- ${x}`)].join("\n");
  return r.dryRun
    ? `Practice run: ${r.rows} conversation ${r.rows === 1 ? "entry" : "entries"} from ${r.person} would be erased, and their identity removed from ${r.spendingRows + r.auditRows} spending and audit records. Nothing was changed. Run again with --apply to erase.`
    : `Erased ${r.deleted} conversation ${r.deleted === 1 ? "entry" : "entries"} from ${r.person}, and removed their identity from ${r.redacted} spending and audit ${r.redacted === 1 ? "record" : "records"} (the amounts and the audit evidence are kept). ${ROOM_SPEAKER_OPEN_TURN_NOTE}`;
}
