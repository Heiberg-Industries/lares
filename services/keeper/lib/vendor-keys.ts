// The console's OpenAI and Mistral key rows (ADR-0043, ADR-0033). A vendor key has no address and its consumer is the
// model gateway, so a change goes through the host helper (which checks it, restarts the gateway and puts the old key back
// on a failure), never through the keeper's own write. The Check is the keeper's own: the vendor's list of models, with the
// key held in memory for that one call and never logged.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { KeeperRefusedError } from './actions.js';
import { checkVendorKey, HELPER_CONNECTORS, helperConnectorById, keyProblem, type CheckOutcome, type CheckSender } from './connectors.js';
import type { CheckAnswer, ConnectorStatus } from './connector-settings.js';
import type { HelperConnectors, HelperOutcome } from './helper-connectors.js';

const CHECK_TEXT: Record<CheckOutcome, string> = {
  ok: 'The check passed.',
  unreachable: 'Could not reach the service.',
  refused: 'Reached the service, but the key was refused.',
  unexpected: 'Reached something at the service\'s address, but it did not answer as expected.',
};
/** The keeper's own record of which vendors hold a key. The key files sit in the host's secrets folder, which the keeper
 *  cannot read, so the record is set only when the helper says a save or removal is done. It holds no key. */
const PRESENCE_FILE = 'vendor-keys.json';

export interface VendorKeysOptions {
  /** The keeper's state folder, where the record of which vendors hold a key is kept. */
  stateDir: string;
  helper: HelperConnectors;
  proxyUrl?: string;
  /** Lets the proxy carry the keeper's own check before it is made (`AgentLifecycle.prepareKeeperChecks`). */
  prepare?: () => Promise<void>;
  /** Test seam. Production uses undici. */
  send?: CheckSender;
  log?(line: string): void;
}
type Held = { state: 'restarting' } | { state: 'put-back' | 'not-working'; note: string } | { state: 'note'; note: string };

/** The helper's own sentence when the previous key is back AND the gateway runs with it. Anything else is not confirmed, so the row says not-working. */
const PUT_BACK_CONFIRMED = /The previous setting is back and the model gateway is running with it\.$/;

export class VendorKeys {
  private readonly busy = new Map<string, Promise<HelperOutcome | undefined>>();
  private readonly held = new Map<string, Held>();
  private readonly changed = new Map<string, { at: string; by: string }>();
  constructor(private readonly options: VendorKeysOptions) {}

  private declared(id: string) {
    const c = helperConnectorById(id);
    if (!c) throw new KeeperRefusedError('There is no such connector.');
    return c;
  }
  private hasKey(vendor: string): boolean {
    try { return (JSON.parse(readFileSync(join(this.options.stateDir, PRESENCE_FILE), 'utf8')) as Record<string, unknown>)[vendor] === true; } catch { return false; }
  }
  private remember(vendor: string, present: boolean) {
    let all: Record<string, boolean> = {};
    try { all = JSON.parse(readFileSync(join(this.options.stateDir, PRESENCE_FILE), 'utf8')) as Record<string, boolean>; } catch { /* none yet */ }
    all[vendor] = present;
    mkdirSync(this.options.stateDir, { recursive: true });
    const temporary = join(this.options.stateDir, `${PRESENCE_FILE}.tmp`);
    writeFileSync(temporary, JSON.stringify(all), { mode: 0o600 });
    renameSync(temporary, join(this.options.stateDir, PRESENCE_FILE));
  }

  /** The rows the console shows beside the other connectors: no address, one key. */
  status(): ConnectorStatus[] {
    return HELPER_CONNECTORS.map(c => {
      const hasKey = this.hasKey(c.vendor);
      const held = this.held.get(c.id);
      const state = held?.state === 'restarting' ? 'restarting' : held && held.state !== 'note' ? held.state : hasKey ? 'connected' : 'not-connected';
      const when = this.changed.get(c.id);
      return { id: c.id, label: c.label, state, address: null, addressKind: null, hasKey, disconnectable: true, keyOnly: true,
        choice: null, choices: [], changedAt: when?.at ?? null, changedBy: when?.by ?? null,
        ...(held && held.state !== 'restarting' ? { note: held.note } : {}) } satisfies ConnectorStatus;
    });
  }

  /** One list-models call with the candidate key. Changes nothing. */
  async check(id: string, key: string): Promise<CheckAnswer> {
    const c = this.declared(id);
    const problem = keyProblem(key);
    if (problem) return { result: 'invalid', message: problem };
    let outcome: CheckOutcome;
    try {
      await this.options.prepare?.();
      outcome = await checkVendorKey(c.vendor, { key, ...(this.options.proxyUrl ? { proxyUrl: this.options.proxyUrl } : {}), ...(this.options.send ? { send: this.options.send } : {}) });
    } catch { outcome = 'unreachable'; }
    return { result: outcome, message: CHECK_TEXT[outcome] };
  }

  /** Accepts the change and lets the helper do it in the background; the gateway restart outlasts the console's wait. */
  save(id: string, key: string, who: string): { state: 'restarting' } {
    const problem = keyProblem(key);
    if (problem) throw new KeeperRefusedError(problem);
    return this.start(id, who, () => this.options.helper.set(id, key), true); }
  remove(id: string, who: string): { state: 'restarting' } { return this.start(id, who, () => this.options.helper.remove(id), false); }
  settled(id: string): Promise<HelperOutcome | undefined> { return this.busy.get(id) ?? Promise.resolve(undefined); }

  private start(id: string, who: string, run: () => Promise<HelperOutcome>, saving: boolean): { state: 'restarting' } {
    const c = this.declared(id);
    if (this.busy.has(c.id)) throw new KeeperRefusedError('A change to this key is already running. Wait for it to finish.');
    this.held.set(c.id, { state: 'restarting' });
    const log = this.options.log ?? (() => undefined);
    const work = run().then(outcome => {
      if (outcome.state === 'done') {
        try { this.remember(c.vendor, saving); } catch {
          // The helper did the change, but the keeper could not record it: say so, never show success or stay restarting.
          log(`keeper: connector ${c.id}: could not record the change`);
          this.held.set(c.id, { state: 'not-working', note: 'The change was made, but the console could not record it, so this row may show the old state. Check that the keeper has free disk space, then save again.' });
          return outcome;
        }
        this.held.delete(c.id); this.changed.set(c.id, { at: new Date().toISOString(), by: who });
      }
      // Refused (a job still uses the vendor, or the vendor refused the key): nothing changed, and the helper says why.
      else if (outcome.state === 'refused') this.held.set(c.id, { state: 'note', note: outcome.message.slice(0, 300) });
      else this.held.set(c.id, { state: saving && PUT_BACK_CONFIRMED.test(outcome.message) ? 'put-back' : 'not-working', note: outcome.message.slice(0, 300) });
      return outcome;
    }, (error: unknown) => {
      log(`keeper: connector ${c.id}: ${error instanceof KeeperRefusedError ? 'refused' : 'failed'}`);
      this.held.set(c.id, { state: 'not-working', note: (error instanceof KeeperRefusedError ? error.message : 'The change did not finish. Check with: sudo lares doctor').slice(0, 300) });
      return undefined;
    }).finally(() => { this.busy.delete(c.id); });
    this.busy.set(c.id, work);
    return { state: 'restarting' };
  }
}
