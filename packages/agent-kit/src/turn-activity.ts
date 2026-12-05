// Whether this agent is in the middle of a reply, so the keeper can let a reply finish before it restarts the agent.
// eve's own health answer cannot carry this, so the agent keeps one small marker file per open turn and answers
// a keeper-only route from them. Files, not memory: a hook and a route need not run in the same process.
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

/** A turn that never reported its end (a crash) stops counting after this long. */
export const OPEN_TURN_MAX_AGE_MS = 15 * 60 * 1000;
interface TurnEvent { type: string }
interface TurnContext { session?: { id?: unknown } }

function folder(env: NodeJS.ProcessEnv): string { return env['LARES_OPEN_TURN_DIR'] ?? join(tmpdir(), 'lares-open-turns'); }
function marker(dir: string, sessionId: string): string { return join(dir, createHash('sha256').update(sessionId).digest('hex').slice(0, 32)); }

/** Starts, or ends, a session's open-turn marker. A paused turn waits for a person and does not count as busy.
 * Never throws: tracking is optional work and must not fail the turn. */
export function observeTurnActivity(event: TurnEvent, ctx: TurnContext, env: NodeJS.ProcessEnv = process.env): void {
  const id = ctx.session?.id;
  if (typeof id !== 'string' || id === '') return;
  try {
    const dir = folder(env);
    // An answered approval settles its interaction and eve resumes the paused turn with no turn.started, so the
    // settled interaction reopens the marker before the approved action runs. Any later pause or settle closes it.
    if (event.type === 'turn.started' || event.type === 'interaction.settled') { mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(marker(dir, id), String(Date.now()), { mode: 0o600 }); }
    else if (event.type === 'turn.settled' || event.type === 'turn.paused' || event.type === 'session.ended') rmSync(marker(dir, id), { force: true });
  } catch { /* the keeper then simply does not wait */ }
}

/** Marks a session's turn open again without a `turn.started`: eve resumes a turn that a person's answer to an
 * approval unpaused without emitting one. Ends like any turn, at `turn.settled`, `turn.paused` or `session.ended`. */
export function markTurnOpen(sessionId: unknown, env: NodeJS.ProcessEnv = process.env): void {
  observeTurnActivity({ type: 'turn.started' }, { session: { id: sessionId } }, env);
}

/** True while any turn that started recently has not yet settled or paused. */
export function isBusy(env: NodeJS.ProcessEnv = process.env, now = Date.now()): boolean {
  try {
    const dir = folder(env);
    return readdirSync(dir).some(name => {
      // A marker another process just removed is a turn that ended; keep scanning the rest.
      try { return now - statSync(join(dir, name)).mtimeMs < OPEN_TURN_MAX_AGE_MS; } catch { return false; }
    });
  } catch { return false; }
}
