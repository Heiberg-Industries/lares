import { modelPurposeRequest } from '@lares/agent-kit/model-purpose-client';
import { markTurnOpen } from "@lares/agent-kit/turn-activity";
import { requestAndAttachModelPurposeClaim, type ModelInvocation } from '@lares/agent-kit/model-invocation';
import { consoleAdmission, type ConsoleAuthorityContext } from '@lares/agent-kit/console-turn-authority';
import { managedIdentity } from '@lares/agent-kit/door-authority';
import { privateResumeAdmission, takeAcceptedAnswers } from '@lares/agent-kit/private-console-resume';
import { createHash } from 'node:crypto';
import { APPROVAL_MESSAGE_AFTER_ANSWER_REFUSED, APPROVAL_MESSAGE_REFUSED, APPROVAL_REPLY_REFUSED, APPROVAL_UNANSWERED } from '@lares/agent-kit/approval-reply-sentence';
import { turnAppliedAnAnswer, turnAskedACard, turnCardWithdrawnByMessage } from '../../lib/approval-card-turns.js';

type Point = Readonly<{ sessionId: string; turnId: string; sequence: number; incarnation: string }>;
/** The person's action a continuation opens from, and who it must still be at every claim: either
 * a card's ANSWER (taken from the response policy's record, never from the turn's identity:
 * `@lares/agent-kit/private-console-resume`, `takeAcceptedAnswers`), or a NEW MESSAGE the person
 * typed while a card waited (its own Keeper receipt, admitted for exactly that message). */
type ResumeBinding = Readonly<{
  memberId: string;
  admissionNonce: string;
  receipt: string;
}>;
type Entry = { id: string; active: boolean; expiresAt: number; capability?: string; openRequest?: Promise<void>; resume?: ResumeBinding };
type Session = NonNullable<ConsoleAuthorityContext['session']>;
const entries = new Map<string, Entry>();
const MAX_ENTRIES = 512;
const MAX_CLOSED_POINTS = 65_536;
const closedPoints = new Set<string>();
const ACTIVE_MS = 5 * 60_000;
/** Receipts this process has already opened (or tried to open) a Keeper turn with. Keeper uses each
 * receipt once anyway; this only keeps a continuation from presenting the message receipt its own
 * turn already used. Oldest forgotten first. */
const usedReceipts = new Set<string>();
const MAX_USED_RECEIPTS = 4096;
function noteReceiptUsed(receipt: string): void {
  usedReceipts.delete(receipt);
  usedReceipts.add(receipt);
  if (usedReceipts.size > MAX_USED_RECEIPTS) usedReceipts.delete(usedReceipts.values().next().value as string);
}
const deny = () => new Error('Model purpose authority is not available');
/** A refusal of the model call that continues a paused turn. The doors show a fixed sentence for
 * it (`@lares/agent-kit/approval-reply-sentence`) instead of a broken conversation, and only one
 * that is true, read from the durable marks (lib/approval-card-turns.ts):
 * - the latest card event of this turn was a card withdrawn by a NEW MESSAGE the person typed: the
 *   sentence says the waiting card was cancelled, nothing was done for it, and the new message was
 *   not answered; it also says "your answer was applied" when a person's answer to another card in
 *   this turn was (the mixed case: one card approved, the other withdrawn by the message);
 * - otherwise "your answer was applied" only when a person's answer to a card in this turn was
 *   applied; "ended without an answer" when the turn asked a card and nobody's answer was applied.
 * A turn that asked no card, or whose card or answer marks cannot be read, keeps the plain refusal.
 * All of them fail the turn the same way. */
function refusedReply(point: Point): Error {
  const turn = { turn: { id: point.turnId } };
  if (!turnAskedACard(turn)) return deny();
  const applied = turnAppliedAnAnswer(turn);
  if (applied === undefined) return deny();
  // When this mark cannot be read, the sentence below is still true; it only says less.
  if (turnCardWithdrawnByMessage(turn) === true) return new Error(applied ? APPROVAL_MESSAGE_AFTER_ANSWER_REFUSED : APPROVAL_MESSAGE_REFUSED);
  return new Error(applied ? APPROVAL_REPLY_REFUSED : APPROVAL_UNANSWERED);
}
const key = (point: Point) => `${point.sessionId}\0${point.turnId}\0${point.sequence}\0${point.incarnation}`;
/** A continuation's own slot. It names what it continues from (`card:<request id>` for an answered
 * card, `message:<digest of its receipt>` for a typed message), so it never shares the paused
 * point's tombstone (the original message's receipt cannot reopen the point) and each card or
 * message can open a continuation once. It ends in the incarnation like every key, so a new turn
 * displaces it. */
const resumeKey = (point: Point, from: string) =>
  `${point.sessionId}\0${point.turnId}\0${point.sequence}\0resume:${from}\0${point.incarnation}`;
const pointPrefix = (point: Point) => `${point.sessionId}\0${point.turnId}\0${point.sequence}\0`;

function prune(now = Date.now()): void {
  for (const [id, entry] of entries) if (entry.expiresAt <= now || !entry.active) {
    entries.delete(id);
    if (closedPoints.size < MAX_CLOSED_POINTS) closedPoints.add(id);
  }
}

function begin(point: Point, id = key(point)): Entry {
  prune();
  if (closedPoints.has(id) || entries.has(id) || closedPoints.size >= MAX_CLOSED_POINTS) throw deny();
  const displaced = [...entries].filter(([existing]) => existing.startsWith(`${point.sessionId}\0`) && existing.endsWith(`\0${point.incarnation}`));
  if (closedPoints.size + displaced.length >= MAX_CLOSED_POINTS) throw deny();
  for (const [existing, entry] of displaced) {
    if (existing.startsWith(`${point.sessionId}\0`) && existing.endsWith(`\0${point.incarnation}`)) {
      entry.active = false;
      entries.delete(existing);
      closedPoints.add(existing);
    }
  }
  if (entries.size >= MAX_ENTRIES) throw deny();
  const entry: Entry = { id, active: true, expiresAt: Date.now() + ACTIVE_MS };
  entries.set(id, entry);
  return entry;
}

function active(entry: Entry): boolean {
  prune();
  return entries.get(entry.id) === entry && entry.active && entry.expiresAt > Date.now();
}

function rememberCapability(expected: Entry, capability: string, expiresAt: number): boolean {
  const entry = entries.get(expected.id);
  if (entry !== expected || !entry.active || entry.expiresAt <= Date.now() || expiresAt <= Date.now()) return false;
  entry.capability = capability;
  entry.expiresAt = Math.min(entry.expiresAt, expiresAt);
  return true;
}

function closeEntry(id: string): string | undefined {
  const entry = entries.get(id);
  if (!entry) return undefined;
  entry.active = false;
  if (closedPoints.size < MAX_CLOSED_POINTS) closedPoints.add(id);
  entries.delete(id);
  return entry.capability;
}

/** Closes the point and every continuation slot opened under it. */
function closePoint(point: Point): string[] {
  // Hooks run for every ordinary CoS turn too. Retain tombstones only for turns this adapter
  // actually opened, so optional custody does not consume the bounded replay guard.
  const prefix = pointPrefix(point), suffix = `\0${point.incarnation}`;
  const ids = [...entries.keys()].filter(id => id === key(point) || (id.startsWith(prefix) && id.endsWith(suffix)));
  return ids.map(closeEntry).filter((c): c is string => typeof c === 'string');
}

function attrs(auth: unknown): Record<string, unknown> | undefined {
  return (auth as { attributes?: Record<string, unknown> } | undefined)?.attributes;
}

function pendingFrom(auth: unknown): { required: boolean; receipt?: string } {
  const attributes = attrs(auth);
  const required = attributes?.lares_model_purpose_required === '1';
  const value = attributes?.lares_model_pending_receipt;
  if (value === undefined) return { required };
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) throw deny();
  return { required, receipt: value };
}

/** A turn's zero-based position in its session.
 *
 * eve 1.0's `turn.started` and `turn.settled` events carry `turnId` and no `sequence` (0.60.1
 * carried both). eve mints turn ids as `turn_<sequence>` and reports that same number to hooks
 * and tools as `ctx.session.turn.sequence` (`dist/src/protocol/session-projection.js`,
 * `turnCoordinates`), so the id itself is the framework's own record of the position. An event
 * that does carry a `sequence` (the model resolver's coordinates, an older event) is used as
 * given. Anything else is refused, never guessed at. */
function sequenceFrom(data: { turnId?: unknown; sequence?: unknown } | undefined): number | undefined {
  if (data?.sequence !== undefined) return Number.isSafeInteger(data.sequence) && Number(data.sequence) >= 0 ? Number(data.sequence) : undefined;
  const parsed = typeof data?.turnId === 'string' ? /^turn_(0|[1-9]\d{0,14})$/.exec(data.turnId) : null;
  return parsed ? Number(parsed[1]) : undefined;
}

function pointFrom(event: unknown, session: Session | undefined, incarnation: string, sessionTurnRequired: boolean): Point {
  const data = (event as { data?: { turnId?: unknown; sequence?: unknown } } | undefined)?.data;
  const sessionId = session?.id, turnId = data?.turnId, sequence = sequenceFrom(data);
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(sessionId) ||
      typeof turnId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(turnId) || sequence === undefined) throw deny();
  // The session context a hook passes carries the framework's own turn (`ctx.session.turn`);
  // the model resolver's session snapshot carries none (a dynamic `model` is given only the
  // session id and both authentications). Where the turn is present it has to agree.
  const sessionTurn = session?.turn;
  if (sessionTurnRequired ? (!sessionTurn || sessionTurn.sequence !== sequence || sessionTurn.id !== turnId)
    : (sessionTurn && (sessionTurn.sequence !== sequence || (sessionTurn.id !== undefined && sessionTurn.id !== turnId)))) throw deny();
  return { sessionId, turnId, sequence, incarnation };
}

/** The member who asked: a human admission on `current` that is also the pinned initiator. */
function requester(session: Session | undefined): { memberId: string; admissionNonce: string } {
  const current = consoleAdmission(session?.auth?.current), initial = consoleAdmission(session?.auth?.initiator);
  if (privateResumeAdmission(session?.auth?.current) || !current || current.purpose !== 'human' || !initial ||
      initial.purpose !== 'human' || initial.memberId !== current.memberId || initial.admissionNonce !== current.admissionNonce) throw deny();
  return { memberId: current.memberId, admissionNonce: current.admissionNonce };
}

/** The continuation slot already opened for this point, if any. */
function resumeEntryAt(point: Point): Entry | undefined {
  const prefix = `${pointPrefix(point)}resume:`, suffix = `\0${point.incarnation}`;
  for (const [id, entry] of entries) if (id.startsWith(prefix) && id.endsWith(suffix)) return entry;
  return undefined;
}

/** Opens the continuation slot for a paused point from the answers the response policy accepted
 * for it, once each card's settle hook has confirmed its answer against what eve applied (until
 * then nothing is taken, so the LAST card's settle opens it; one disagreement refuses them all).
 * Every answer must be for the member who asked, under the same admission, and carry a Keeper
 * resume receipt (D5); otherwise nothing opens. All of them are used up either way. The first card
 * (by request id) opens the Keeper turn. */
function beginResume(point: Point, session: Session | undefined): Entry | undefined {
  const asker = requester(session);
  const answers = takeAcceptedAnswers(point);
  if (answers.length === 0) return undefined;
  if (answers.some(a => a.memberId !== asker.memberId || a.admissionNonce !== asker.admissionNonce || !a.receipt)) throw deny();
  const first = answers[0]!;
  const id = resumeKey(point, `card:${first.requestId}`);
  if (closedPoints.has(id)) throw deny();
  const entry = begin(point, id);
  entry.resume = Object.freeze({ memberId: first.memberId, admissionNonce: first.admissionNonce, receipt: first.receipt! });
  return entry;
}

/** Reserve an exact model call before authority verification awaits. `event` is the coordinate
 * record the model resolver builds from eve's session view (`modelStepCoordinates` in
 * @lares/agent-kit/definition-model); it keeps the `step.started` name Keeper authenticates,
 * though eve 1.0 has no event by that name. This creates no Keeper authority. A human turn's
 * first call is opened by the turn.started hook; this reserves only the continuation of a paused
 * turn after an answered card, so a terminal hook can tombstone it while the verifier is in flight. */
export function prepareModelPurposeInvocation(event: unknown, session: Session | undefined): void {
  if ((event as { type?: unknown } | undefined)?.type !== 'step.started') throw deny();
  const pending = pendingFrom(session?.auth?.current);
  if (!pending.required && !pending.receipt) return;
  if (!pending.receipt) throw deny();
  requester(session);
  const own = managedIdentity(process.env);
  if (!own) throw deny();
  // An answered approval resumes the paused turn with no new turn.started; count it as busy until it settles.
  markTurnOpen(session?.id);
  const point = pointFrom(event, session, own.incarnation, false);
  prune();
  if (entries.get(key(point))?.active) return; // The human turn is still open.
  if (resumeEntryAt(point)) return;
  try { beginResume(point, session); } catch { throw refusedReply(point); }
}

async function openEntry(point: Point, entry: Entry, pendingReceipt: string, session: Session): Promise<void> {
  // The context Keeper sees is the requester's own turn: `current` stays the person who asked.
  if (entry.openRequest) return entry.openRequest;
  noteReceiptUsed(pendingReceipt);
  const request = (async () => {
    try {
      const result = await modelPurposeRequest<{ capability?: unknown; expiresAt?: unknown }>('turn.open', {
        pendingReceipt,
        context: { session: {
          id: session.id,
          turn: { id: point.turnId, sequence: point.sequence },
          auth: { current: session.auth?.current, initiator: session.auth?.initiator },
        } },
      });
      if (typeof result.capability !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(result.capability) ||
          typeof result.expiresAt !== 'number' || !Number.isSafeInteger(result.expiresAt)) throw deny();
      if (!rememberCapability(entry, result.capability, result.expiresAt)) {
        await modelPurposeRequest('turn.close', { turnCapability: result.capability, turnId: point.turnId, sequence: point.sequence }).catch(() => {});
        throw deny();
      }
    } catch (error) {
      closeEntry(entry.id);
      throw error;
    }
  })();
  entry.openRequest = request;
  return request;
}

/** Opens only a Console-tagged human or authenticated approval-resume turn. The event hook
 * marks it active before awaiting Keeper, so a terminal event can win and burn a late ACK. */
export async function openModelPurposeTurn(event: unknown, session: Session | undefined): Promise<void> {
  const current = session?.auth?.current;
  const human = consoleAdmission(current)?.purpose === 'human';
  const purpose = human ? 'human' : undefined;
  const pending = pendingFrom(current);
  if (!pending.required && !pending.receipt) return;
  // Approval continuations are opened lazily by the model resolver: an answered approval
  // continues its turn, so no turn.started is emitted for it.
  if (!purpose) return;
  if (!pending.receipt) throw deny();
  const own = managedIdentity(process.env);
  if (!own) throw deny();
  const point = pointFrom(event, session, own.incarnation, true);
  const entry = begin(point);
  await openEntry(point, entry, pending.receipt, session!);
}

/**
 * Opens the continuation's Keeper turn as soon as eve has settled the card, BEFORE eve runs the
 * approved action (the settle hook finishes first: `intake.js` `settleHumanInput`, see the PR).
 *
 * Why here and not at the continuation's first model call: the answer's Keeper receipt lives 30
 * seconds and is single-use, and eve runs the approved action between the settle and that model
 * call. A slow action (mail, a calendar, an outside tool) would outlive the receipt: the action ran
 * and the reply was refused. Opened here, the receipt is used within moments of the answer and
 * becomes a Keeper turn capability, which lives as long as any human turn's (five minutes, Keeper
 * `TURN_MS`), is bound to this one turn position and card, and is closed with the turn
 * (`turn.paused`, `turn.settled`). No receipt lives longer, and nothing can be opened twice: the
 * answers are taken (used up) here, and the slot is tombstoned when closed.
 *
 * Call it after the card's own settle work (a Deny's row is written there, and Keeper checks it).
 * Never throws: a refusal here leaves no slot, so the continuation's model call is refused with
 * the fixed sentence, while eve still applies the answer.
 */
export async function openContinuationAfterSettle(turnId: unknown, session: Session | undefined): Promise<void> {
  try {
    const pending = pendingFrom(session?.auth?.current);
    if (!pending.required && !pending.receipt) return;
    const own = managedIdentity(process.env);
    if (!own) return;
    const point = pointFrom({ data: { turnId } }, session, own.incarnation, false);
    prune();
    if (entries.get(key(point))?.active || resumeEntryAt(point)) return;
    const entry = beginResume(point, session);
    if (entry?.resume) await openEntry(point, entry, entry.resume.receipt, session!);
  } catch {
    /* refused: no slot is open, so the continuation's model call is refused (fixed sentence) */
  }
}

/**
 * Opens the continuation's Keeper turn from the person's NEW MESSAGE, typed while a card waited.
 *
 * eve treats a message that answers no option as steering: every approval nobody answered is
 * withdrawn, an approval already answered stands (an approved call still runs), and the model reads
 * the new message next, in the same turn (eve `docs/tools/human-in-the-loop.md`, "Follow-up
 * messages"). No `turn.started` fires for it, but the message joins the turn as the same person and
 * its claims replace `auth.current`'s (eve `docs/guides/auth-and-route-protection.md`, "What reaches
 * ctx.session.auth"). So `auth.current` now carries the Keeper receipt the message itself was
 * admitted with (agent/channels/eve.ts, `onPrivateConsoleMessage`): proof that the person who asked
 * sent exactly this message in this conversation, single use, 30 seconds.
 *
 * The settle hook calls this when a card ends `withdrawn`, after the answer path
 * ({@link openContinuationAfterSettle}) had its turn and before eve runs any approved call, so the
 * receipt is used within moments of the message (an approved call may be slow). It opens nothing when
 * a continuation is already open for this point (an answer still within its 30 seconds opened it),
 * when the receipt is one this process already used (the message that started the turn), or when
 * the requester checks fail. Like a human turn, the Keeper turn it opens lives five minutes, is bound
 * to this one turn position, and is closed with the turn. Never throws: a refusal leaves no slot, so
 * the continuation's model call is refused with the fixed sentence.
 */
export async function openContinuationAfterMessage(turnId: unknown, session: Session | undefined): Promise<void> {
  try {
    const pending = pendingFrom(session?.auth?.current);
    if (!pending.receipt || usedReceipts.has(pending.receipt)) return;
    const own = managedIdentity(process.env);
    if (!own) return;
    const point = pointFrom({ data: { turnId } }, session, own.incarnation, false);
    prune();
    if (entries.get(key(point))?.active || resumeEntryAt(point)) return;
    const asker = requester(session);
    const digest = createHash('sha256').update(pending.receipt).digest('base64url').slice(0, 22);
    const entry = begin(point, resumeKey(point, `message:${digest}`));
    entry.resume = Object.freeze({ memberId: asker.memberId, admissionNonce: asker.admissionNonce, receipt: pending.receipt });
    await openEntry(point, entry, pending.receipt, session!);
  } catch {
    /* refused: no slot is open, so the continuation's model call is refused (fixed sentence) */
  }
}

/** Burns local turn state synchronously, then best-effort closes the remote capability. */
export async function closeModelPurposeTurn(event: unknown, session: Session | undefined): Promise<void> {
  const own = managedIdentity(process.env), data = (event as { data?: { turnId?: unknown; sequence?: unknown } } | undefined)?.data;
  // The position comes from the event alone: when a turn has just settled, the hook's own
  // `ctx.session.turn` may already describe the next turn.
  const sequence = sequenceFrom(data);
  if (!own || typeof session?.id !== 'string' || typeof data?.turnId !== 'string' || sequence === undefined) return;
  const point: Point = { sessionId: session.id, turnId: data.turnId, sequence, incarnation: own.incarnation };
  for (const capability of closePoint(point))
    await modelPurposeRequest('turn.close', { turnCapability: capability, turnId: point.turnId, sequence: point.sequence }).catch(() => {});
}

/** The chief-of-staff-only resolver seam. Other roles do not call this adapter. */
export async function claimModelPurposeForInvocation(invocation: ModelInvocation): Promise<void> {
  const current = invocation.session.auth?.current;
  const pending = pendingFrom(current);
  if (!pending.required && !pending.receipt) return;
  if (!pending.receipt) throw deny();
  const own = managedIdentity(process.env);
  if (!own) throw deny();
  const point: Point = {
    sessionId: invocation.session.id!,
    turnId: invocation.event.data.turnId,
    sequence: invocation.event.data.sequence,
    incarnation: own.incarnation,
  };
  const human = entries.get(key(point));
  if (human?.active) {
    if (!human.capability || human.expiresAt <= Date.now()) throw deny();
    await requestAndAttachModelPurposeClaim(invocation, human.capability, () => active(human));
    return;
  }
  // Not the human turn's own call: the continuation of a paused turn after an answered card.
  try {
    const entry = resumeEntryAt(point);
    if (!entry?.active || entry.expiresAt <= Date.now() || !entry.resume) throw deny();
    const asker = requester(invocation.session);
    if (asker.memberId !== entry.resume.memberId || asker.admissionNonce !== entry.resume.admissionNonce) throw deny();
    await openEntry(point, entry, entry.resume.receipt, invocation.session);
    if (!entry.active || !entry.capability || entry.expiresAt <= Date.now()) throw deny();
    await requestAndAttachModelPurposeClaim(invocation, entry.capability, () => active(entry));
  } catch {
    throw refusedReply(point);
  }
}
