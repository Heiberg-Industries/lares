// The per-turn taint: the in-turn taint rule of the origin model (ADR-0018).
//
// WHAT THIS DEFENDS AGAINST. Prompt laundering. An attacker mails the agent; the model correctly
// recognises the text as an injection attempt and says so; the text is nonetheless written into
// memory WITHOUT any mark that it came from outside, and nightly consolidation later promotes it
// into long-term memory as if the agent had reasoned its way to it. The flag was raised and then
// dropped on the floor, because nothing carried it through the write. This module is what carries
// it: the moment a tool result in a turn brings back somebody else's words, every memory write for
// the rest of that turn is stamped with the outside class, not with the class it would otherwise
// have had. "The agent said it" is not the same question as "where did the content come from".
//
// THREE PROPERTIES, each pinned by tests/origin-taint.test.ts rather than assumed:
//   1. A taint set in one session's turn is never readable from another session or another turn.
//      The map key is LENGTH-PREFIXED (see `slotOf`), so no pair of ids can collide into one slot
//      however they are chosen — the buffer-keying class of bug that
//      services/chief-of-staff/agent/hooks/turn-capture.ts:22-40 documents at length.
//   2. A taint never outlives its turn. `clearTurn` is the ordinary end, but a turn that dies
//      abnormally never reaches its clearing hook, so the entry also carries a hard ceiling
//      (`TAINT_MAX_AGE_MS`) enforced on every read as well as every write. Without the read-side
//      sweep the bound would be unprovable: an entry nothing ever asks about again would sit in
//      the map forever in a container that runs for weeks.
//   3. Indeterminate state stamps the LEAST trusted class, never the most. `stampFor` with no
//      usable turn key returns `third_party`. An unattributable write is precisely the case an
//      attacker would engineer, so it is never given the benefit of the doubt.
//
// NARROWING ONLY. A turn's taint only ever moves down the trust order: `synced` then
// `third_party` ends at `third_party`; `third_party` then `synced` stays `third_party`. There is
// no path in this module that raises a taint back up, and no caller can ask for one.
//
// PER-PROCESS, NEVER PERSISTED. The spec's rule (:137-142): per-turn state keyed on the same
// session/turn identity eve already uses, not a database row and nothing that survives the
// process. MODULE SCOPE IS INERT — `eve build` evaluates every module with no secrets present, so
// nothing here reads the environment at import time.

import { narrowest, type Origin } from "./origin.js";

/** The only classes a read can taint a turn with. `owner` and `agent` are never a taint. */
export type Taint = Extract<Origin, "third_party" | "synced">;

export interface TurnKey {
  sessionId: string;
  turnId: string;
}

/**
 * The hard ceiling on one entry's residence in the map.
 *
 * THIS IS NOT A TIMEOUT ON A TURN, and it must never be read as one. It is the backstop for the
 * turn that dies without ever reaching `clearTurn` — a crashed worker, a cancelled run whose hook
 * never fired, a runtime restart mid-turn. `turn-capture.ts:99` bounds its own buffer the same
 * way and for the same reason.
 *
 * TWENTY-FIVE HOURS. On eve 1.0 a turn parked on an approval card KEEPS its turn id when the
 * person answers ("After the answer, the turn continues with the same `turnId`"), and a card stays
 * an answer for 24 hours (`APPROVAL_TTL_MS` in `./approval-ledger.ts`). The taint must therefore
 * outlive the longest a turn can legitimately stay parked, or a turn that read somebody else's
 * words and then waited overnight for a tap would come back reading as clean — an entry that
 * expires early reads as "not tainted", which is the unsafe direction. One hour past the card's
 * lifetime covers it; a turn that dies abnormally still cannot leave an entry behind for longer.
 */
export const TAINT_MAX_AGE_MS = 25 * 60 * 60 * 1000;

interface Entry {
  taint: Taint;
  setAt: number;
  /**
   * WHERE the outside text came from, kept only as far as one narrow exemption needs it
   * (`tainted-approval.ts`: a trusted lookup may chain on the SAME outside connection). `connections`
   * holds the connections whose trusted lookups tainted this turn; `mixed` becomes true, and stays true,
   * the moment any taint arrives that is not a trusted lookup of a named connection (mail, a link,
   * another tool, a call with no source, an untrusted outside tool). Narrowing only, like the taint.
   */
  connections: Set<string>;
  mixed: boolean;
  /** True while every piece of outside text this turn has read came from Public lookups, on any connection. Narrowing only. */
  allPublic: boolean;
}

/** Where a taint came from, when the writer can say. Anything else is unattributed. */
export interface TaintSource {
  connection: string;
  callId: string;
}

const taints = new Map<string, Entry>();

/**
 * The links a turn has already read successfully, so the next page of the SAME link can skip the
 * approval card (`tainted-approval.ts`). Same slot, same ceiling and same clearing as the taint
 * above, and per-process like it. Capped per turn so a turn that reads without end cannot grow it.
 */
const MAX_URLS_PER_TURN = 50;
const trustedCalls = new Map<string, { calls: Map<string, string>; publicCalls: Set<string>; setAt: number }>();
const MAX_CALLS_PER_TURN = 200;
const readUrls = new Map<string, { urls: Set<string>; setAt: number }>();

/**
 * The map slot for one turn.
 *
 * LENGTH-PREFIXED, not merely separated. A bare `${sessionId}<sep>${turnId}` join is forgeable
 * whenever an id can contain the separator: `{"s1\0t1", "x"}` and `{"s1", "t1\0x"}` join to the
 * same string, so one turn could read — or clear — another turn's taint. Ids reaching here come
 * from eve, and eve's ids do not contain NUL today, but "today" is not a security property and the
 * cost of removing the question entirely is one number. Prefixing the session id's length makes
 * the encoding unambiguous: one slot string decodes to exactly one (session, turn) pair.
 *
 * `undefined` for anything that is not a pair of non-blank strings — a half key is never a key.
 */
function slotOf(key: unknown): string | undefined {
  if (typeof key !== "object" || key === null) return undefined;
  const { sessionId, turnId } = key as { sessionId?: unknown; turnId?: unknown };
  if (typeof sessionId !== "string" || sessionId.trim() === "") return undefined;
  if (typeof turnId !== "string" || turnId.trim() === "") return undefined;
  return `${sessionId.length}\u0000${sessionId}\u0000${turnId}`;
}

/** Drops every entry past the ceiling. Cheap: the map holds one entry per turn in flight. */
function sweep(now: number): void {
  for (const [slot, entry] of taints) {
    if (now - entry.setAt >= TAINT_MAX_AGE_MS) taints.delete(slot);
  }
  for (const [slot, entry] of readUrls) {
    if (now - entry.setAt >= TAINT_MAX_AGE_MS) readUrls.delete(slot);
  }
  for (const [slot, entry] of trustedCalls) {
    if (now - entry.setAt >= TAINT_MAX_AGE_MS) trustedCalls.delete(slot);
  }
}

/**
 * Sets or narrows the current turn's taint. Narrowing only: `synced` then `third_party` ends
 * third_party; `third_party` then `synced` stays third_party.
 *
 * Total. A key it cannot use is a no-op rather than a throw — the caller is a hook, and a hook
 * that throws costs the owner a reply. The write side fails closed on the same unusable key
 * (`stampFor`), so nothing is lost by staying quiet here.
 */
export function taintTurn(key: TurnKey, taint: Taint, source?: TaintSource): void {
  const slot = slotOf(key);
  if (!slot) return;
  const now = Date.now();
  sweep(now);
  const existing = taints.get(slot);
  // Attributed only when the writer names a connection AND that very call was recorded as a trusted
  // lookup of it (`noteTrustedLookup`). Everything else makes the turn mixed.
  const attributed =
    source !== undefined && trustedCalls.get(slot)?.calls.get(source.callId) === source.connection;
  const connections = new Set(existing?.connections ?? []);
  if (attributed) connections.add(source.connection);
  taints.set(slot, {
    connections,
    mixed: (existing?.mixed ?? false) || !attributed,
    allPublic: (existing?.allPublic ?? true) && attributed && trustedCalls.get(slot)?.publicCalls.has(source?.callId ?? "") === true,
    taint: narrowest([existing?.taint ?? taint, taint]) as Taint,
    // The clock runs from when the turn was FIRST tainted, not from the latest read of the same
    // outside source: a turn that keeps fetching pages must not be able to extend its own ceiling.
    setAt: existing?.setAt ?? now,
  });
}

/**
 * Records, BEFORE the call runs, that `callId` is a lookup (a tool in `read`; `isPublic` when it is a Public lookup) of `connection`. The one writer is the tool's own execute wrapper, which knows the
 * pin; the hook that writes the taint cannot. Total: an unusable key is a no-op.
 */
export function noteTrustedLookup(key: TurnKey, callId: string, connection: string, isPublic = false): void {
  const slot = slotOf(key);
  if (!slot || typeof callId !== "string" || callId === "" || typeof connection !== "string" || connection === "") return;
  const now = Date.now();
  sweep(now);
  const existing = trustedCalls.get(slot) ?? { calls: new Map<string, string>(), publicCalls: new Set<string>(), setAt: now };
  if (existing.calls.size < MAX_CALLS_PER_TURN) {
    existing.calls.set(callId, connection);
    if (isPublic) existing.publicCalls.add(callId);
  }
  trustedCalls.set(slot, existing);
}

/**
 * True only when this turn IS tainted and every piece of outside text it has read came from trusted
 * lookups of exactly `connection`. No key, no taint, any other source, or a different connection: false.
 */
export function taintedOnlyByTrustedLookupsOf(key: TurnKey, connection: string): boolean {
  const slot = slotOf(key);
  if (!slot) return false;
  sweep(Date.now());
  const e = taints.get(slot);
  return e !== undefined && !e.mixed && e.connections.size === 1 && e.connections.has(connection);
}

/** True only when this turn IS tainted and every piece of outside text it has read came from Public lookups (any connection). */
export function taintedOnlyByPublicLookups(key: TurnKey): boolean {
  const slot = slotOf(key);
  if (!slot) return false;
  sweep(Date.now());
  const e = taints.get(slot);
  return e !== undefined && !e.mixed && e.allPublic;
}

/** The taint in force for this turn, or undefined. Total: never throws. */
export function currentTaint(key: TurnKey): Taint | undefined {
  const slot = slotOf(key);
  if (!slot) return undefined;
  sweep(Date.now());
  return taints.get(slot)?.taint;
}

/**
 * Applies the taint to a class the surrounding code computed. `stampFor("agent", key)` is
 * `"third_party"` inside a tainted turn and `"agent"` outside one.
 *
 * FAILS CLOSED. No usable key means the turn's taint state cannot be determined, and an
 * undeterminable write is stamped `third_party` — the least trusted class — never the intended
 * one. This is the direction that costs an honest write a trust level it re-earns next turn, and
 * denies a poisoned one the trust level it was fishing for.
 */
export function stampFor(intended: Origin, key: TurnKey): Origin {
  if (!slotOf(key)) return "third_party";
  const t = currentTaint(key);
  return t ? narrowest([intended, t]) : intended;
}

/** Drops this turn's entry. Called on every turn boundary. Total: never throws. */
export function clearTurn(key: TurnKey): void {
  const slot = slotOf(key);
  if (!slot) return;
  taints.delete(slot);
  readUrls.delete(slot);
  trustedCalls.delete(slot);
}

/** Records that this turn read `url` successfully. Total: an unusable key is a no-op. */
export function noteUrlRead(key: TurnKey, url: string): void {
  const slot = slotOf(key);
  if (!slot) return;
  const now = Date.now();
  sweep(now);
  const existing = readUrls.get(slot) ?? { urls: new Set<string>(), setAt: now };
  if (existing.urls.size < MAX_URLS_PER_TURN) existing.urls.add(url);
  readUrls.set(slot, existing);
}

/** Did this turn already read exactly this `url`? Total: never throws. */
export function urlReadThisTurn(key: TurnKey, url: string): boolean {
  const slot = slotOf(key);
  if (!slot) return false;
  sweep(Date.now());
  return readUrls.get(slot)?.urls.has(url) ?? false;
}

/** Test seam only — drops every entry. Never called in production. */
export function resetTaintForTests(): void {
  taints.clear();
  readUrls.clear();
  trustedCalls.clear();
}

/**
 * The turn key from an eve hook or tool context, or undefined when either id is missing.
 *
 * WHICH TURN ID WINS. The event's, when there is one. On eve 0.32 every event this module's
 * callers subscribe to carries a required, non-nullable `data.turnId`
 * (`action.result`: `eve/dist/src/protocol/message.d.ts:197-207`; `turn.started` :128-134;
 * `turn.completed` :394-400; `turn.failed` :404-413; `turn.cancelled` :420-426), and the event is
 * the thing that actually varies per turn — the same reason `turn-capture.ts` reads
 * `event.data.turnId` rather than the context. `ctx.session.turn.id`
 * (`eve/dist/src/channel/types.d.ts:42-45`, reached through `SessionContext.session`,
 * `eve/dist/src/public/definitions/callback-context.d.ts:17-22`) is the fallback, for a caller
 * that has a context but no event — a tool's `execute(args, ctx)`.
 *
 * Defensive beyond what the types promise, deliberately: the callers pass `unknown` because a
 * hook's runtime input is whatever the wire delivered, and a half key here would key a taint to a
 * turn that does not exist.
 */
export function turnKeyFrom(ctx: unknown, turnId?: unknown): TurnKey | undefined {
  if (typeof ctx !== "object" || ctx === null) return undefined;
  const session = (ctx as { session?: unknown }).session;
  if (typeof session !== "object" || session === null) return undefined;
  const sessionId = (session as { id?: unknown }).id;
  const contextTurn = (session as { turn?: unknown }).turn;
  const contextTurnId =
    typeof contextTurn === "object" && contextTurn !== null ? (contextTurn as { id?: unknown }).id : undefined;
  const chosen = turnId ?? contextTurnId;
  const candidate = { sessionId, turnId: chosen } as TurnKey;
  return slotOf(candidate) ? candidate : undefined;
}
