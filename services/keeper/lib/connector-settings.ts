// The shared keeper path for a console-set connector (ADR-0033): validate, Check with the new
// values, keep the previous values, write, rebuild egress, restart the consumers, and put the
// previous values back on any failure. One save per connector at a time. Never logs a key.
import { existsSync, closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { KeeperRefusedError } from './actions.js';
import { classifyAddress, connectorById, keyProblem, AddressRefused, CONNECTORS, type CheckOutcome, type ClassifiedAddress, type ConnectorDeclaration, type ConnectorField } from './connectors.js';
import { mappingProblem, mappingSchema, type FieldMapping } from './field-mapping.js';

export const STATE_FILE = 'connectors.json';
const entrySchema = z.strictObject({
  /** null: disconnected on purpose; the starting value from keeper.json no longer applies. */
  address: z.strictObject({ kind: z.enum(['public', 'private']), address: z.string(), host: z.string(), port: z.number().int(), ip: z.string().optional() }).nullable(),
  /** Which service, for a connector with a choice (the CRM row). Saved and put back with the address and key. */
  choice: z.string().max(40).optional(),
  /** The owner's field choices for a connector that has them (the CRM row). Absent: never chosen, the installation's own
   * starting values stand. An empty one: chosen to use none, which is how a switch to another CRM starts. */
  mapping: mappingSchema.optional(),
  changedAt: z.string(), changedBy: z.string().max(200),
});
const stateSchema = z.strictObject({ version: z.literal(1), connectors: z.record(z.string(), entrySchema) });
export type ConnectorEntry = z.infer<typeof entrySchema>;
type State = z.infer<typeof stateSchema>;

/** What the console says about one row. */
export type RowState = 'connected' | 'not-connected' | 'restarting' | 'put-back' | 'not-working';
export interface ConnectorStatus {
  id: string; label: string; state: RowState;
  address: string | null; addressKind: 'public' | 'private' | null; hasKey: boolean; disconnectable: boolean;
  /** The saved choice and the choices on offer; empty for a connector with no choice. */
  choice: string | null; choices: { id: string; label: string }[];
  changedAt: string | null; changedBy: string | null;
  /** The owner's field choices (the CRM row); null while none were saved. */
  mapping?: FieldMapping | null;
  /** One plain line for put-back / not-working. */
  note?: string;
  /** True for a vendor key: no address, the key is all there is (the OpenAI and Mistral rows). */
  keyOnly?: boolean;
}
export type CheckAnswer = { result: CheckOutcome | 'invalid'; private?: boolean; message: string };
/** How a change that was accepted ended: it held, it was put back, it could not be put back, or it was a repair of a
 * "Not working" connector that did not work (the connector stays not working). */
export type ConnectorOutcome = 'ok' | 'put-back' | 'not-working' | 'repair-failed';
const journalSchema = z.strictObject({ id: z.string(), previousKey: z.string().nullable(), before: stateSchema, phase: z.enum(['applying', 'committed']).default('applying') });

const CHECK_TEXT: Record<CheckOutcome, string> = {
  ok: 'The check passed.',
  unreachable: 'Could not reach the service at that address.',
  refused: 'Reached the service, but the key was refused.',
  unexpected: 'Reached something at that address, but it did not answer like this service.',
};
export const PRIVATE_NOTE = 'This address is on your own network. It will be open to the whole server (that address and port only).';

export interface ConnectorDeps {
  /** The keeper-owned state directory (writable, survives upgrades, readable before the database). */
  stateDir: string;
  secretsDir: string;
  /** The starting address from keeper.json, until the first console save. */
  startingAddress(id: string): string | undefined;
  /** The key file an installation's own bindings give a connector before its first console save (read only when the saved key file does not exist). */
  startingKeyFile?(id: string): string | undefined;
  resolve(name: string): Promise<string | undefined>;
  proxyUrl?: string;
  /** Opens the keeper's way to a candidate address for one Check, and ALWAYS closes it again (finally). */
  withCheckRoute<T>(target: ClassifiedAddress, run: () => Promise<T>): Promise<T>;
  /** Rebuilds the egress rules and the agents' settings from the state file. */
  reseal(): Promise<void>;
  /** True when at least one agent really has the key mounted. A key-bound connector with none is not "Connected". */
  hasMountedConsumer?(connector: ConnectorDeclaration): Promise<boolean>;
  /** Restarts the consumers; names that could not be brought back. */
  restartConsumers(connector: ConnectorDeclaration): Promise<{ failed: string[] }>;
  /** Stops the consumers; names that could not be stopped. A repair that did not work leaves them off, as startup
   * left them: the values put back are not known to be good. */
  stopConsumers?(connector: ConnectorDeclaration): Promise<{ failed: string[] }>;
  /** Keeps each consumer's container log in the keeper's data folder before the consumers are recreated (ADR-0033).
   * Rejects when any log could not be saved; nothing is then recreated. */
  saveConsumerLogs?(connector: ConnectorDeclaration): Promise<void>;
  /** Stops Docker from starting the consumers by itself after a reboot (true) or lets it again (false), so none
   * starts on a half-applied setting while a change is unfinished. Rejects when any consumer could not be changed:
   * a change is refused before anything is written if the hold fails; letting them start again is best effort. */
  holdConsumers?(connector: ConnectorDeclaration, hold: boolean): Promise<void>;
  /** Runs once the change is durably marked as applied (never on a put-back). */
  afterCommit?(connector: ConnectorDeclaration): Promise<void>;
  now?(): Date;
  /** Test seam for a Check. */
  check?: ConnectorDeclaration['check'];
  /** Test seam for reading the service's fields. */
  listFields?: ConnectorDeclaration['listFields'];
  /** Ownership of a key file that does not exist yet. */
  newKeyFile?: { uid: number; gid: number; mode: number };
  log?(line: string): void;
}

export class ConnectorSettings {
  private readonly busy = new Map<string, Promise<ConnectorOutcome>>();
  /** Connectors whose unfinished-change record this keeper could not recognise at start: "Not working", their
   * consumers are kept off until a save repairs them, and every other connector starts as normal. */
  private readonly heldAtStart = new Set<string>();
  /** One save at a time across all connectors: they share the state file, the journal and the egress rebuild. */
  private locked = false;
  /** Set when startup could not make the settings safe, or a failed put-back's journal could not be kept apart:
   * every connector change is refused for the rest of this run. */
  private refused = false;
  private anyBusy() { return this.locked || this.refused; }
  private readonly rows = new Map<string, { state: RowState; note?: string }>();
  /** A journal left by an earlier run means an unfinished change, and a not-working mark means a connector startup
   * recovery must hold again: connector actions are refused from the first moment the sockets serve, until
   * `recover()` has dealt with them. */
  constructor(private readonly deps: ConnectorDeps) {
    if (existsSync(join(deps.stateDir, 'connector-journal.json'))) this.locked = true;
    else if (CONNECTORS.some(c => existsSync(this.notWorkingPath(c.id)) || existsSync(this.keptJournalPath(c.id)))) this.locked = this.marksPending = true;
  }
  /** True while the startup lock above is held only for not-working marks; `recover()` releases exactly that. */
  private marksPending = false;
  /** Keeps connector actions refused for the rest of this run (startup could not make the settings safe). */
  refuseChanges() { this.refused = true; }
  private get statePath() { return join(this.deps.stateDir, STATE_FILE); }
  private keyPath(c: ConnectorDeclaration) { return join(this.deps.secretsDir, c.keyFile); }
  private log(line: string) { (this.deps.log ?? console.log)(line); }

  /** The saved settings. A missing file is "nothing saved yet"; an unreadable one throws. */
  private readStateStrict(): State {
    try { return stateSchema.parse(JSON.parse(readFileSync(this.statePath, 'utf8'))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, connectors: {} };
      throw error;
    }
  }
  /** For showing and for the firewall rebuild, which must still run: an unreadable file shows the starting
   * values and says so. Every CHANGE refuses instead (see `refuseIfStateUnreadable`), so the empty answer is
   * never written back over the owner's saved settings. */
  readState(): State {
    try { return this.readStateStrict(); }
    catch { this.log('keeper: the connector settings file is unreadable; the starting values from the installation file are shown and no change is accepted'); return { version: 1, connectors: {} }; }
  }
  private refuseIfStateUnreadable() {
    try { this.readStateStrict(); }
    catch { throw new KeeperRefusedError('The saved connection settings cannot be read, so nothing can be changed until they are repaired.'); }
  }
  private writeState(state: State) {
    const temp = `${this.statePath}.${randomUUID()}.partial`;
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, JSON.stringify(state)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, this.statePath);
  }

  /** The address agents and the firewall use now: the console's value if one was saved, else the starting value. */
  async effective(id: string): Promise<ClassifiedAddress | null> {
    const entry = this.readState().connectors[id];
    if (entry) return entry.address;
    const start = this.deps.startingAddress(id);
    if (!start) return null;
    try { return await classifyAddress(start, this.deps.resolve); } catch { return null; }
  }
  /** Classifies one starting value (an agent's own, from the installation's files) the same way as `effective`. */
  async classifyStarting(value: string): Promise<ClassifiedAddress | null> {
    try { return await classifyAddress(value, this.deps.resolve); } catch { return null; }
  }
  /** Synchronous view for the firewall rebuild: only what the console saved. The starting value is the caller's. */
  saved(id: string): ConnectorEntry | undefined { return this.readState().connectors[id]; }

  private readKey(c: ConnectorDeclaration): string | null {
    try { return readFileSync(this.keyPath(c), 'utf8').replace(/\r?\n$/, '') || null; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // An upgraded installation's key may still sit where its own bindings put it, until the first save moves it here.
      const start = this.deps.startingKeyFile?.(c.id);
      if (!start) return null;
      try { return readFileSync(start, 'utf8').replace(/\r?\n$/, '') || null; } catch { return null; }
    }
  }
  /** Replaces the key file in one rename; keeps the existing owner and mode. `null` removes it. */
  private writeKey(c: ConnectorDeclaration, key: string | null) {
    const path = this.keyPath(c);
    if (key === null && c.keepKeyFile) key = '';
    if (key === null) { try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } return; }
    let owner = this.deps.newKeyFile ?? { uid: 0, gid: 10001, mode: 0o440 };
    try {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { const st = fstatSync(fd); owner = { uid: st.uid, gid: st.gid, mode: st.mode & 0o777 }; } finally { closeSync(fd); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const temp = `${path}.${randomUUID()}.partial`;
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      try { fchownSync(fd, owner.uid, owner.gid); } catch (error) { if (owner.uid === 0 && process.getuid?.() !== 0) { /* a test run, not root */ } else throw error; }
      fchmodSync(fd, owner.mode);
      writeFileSync(fd, key === '' ? '' : key + '\n'); fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, path);
  }

  status(actorNames: (id: string) => string | null = id => this.readState().connectors[id]?.changedBy ?? null): ConnectorStatus[] {
    const state = this.readState();
    return CONNECTORS.map(c => {
      const entry = state.connectors[c.id];
      const row = this.rows.get(c.id);
      const start = entry ? undefined : this.deps.startingAddress(c.id);
      const address = entry ? entry.address?.address ?? null : start ?? null;
      const addressKind = entry ? entry.address?.kind ?? null : null;
      let hasKey = false;
      try { hasKey = this.readKey(c) !== null; } catch { /* reported as no key */ }
      const choice = entry ? entry.choice ?? null : start && c.choices ? c.choices[0]!.id : null;
      return { id: c.id, label: c.label, state: row?.state ?? (address && hasKey ? 'connected' : 'not-connected'),
        address, addressKind, hasKey, disconnectable: c.disconnectable, choice, choices: [...(c.choices ?? [])], changedAt: entry?.changedAt ?? null, changedBy: entry ? actorNames(c.id) : null, ...(c.mappingEnv ? { mapping: entry?.mapping ?? null } : {}),
        ...(row?.note ? { note: row.note } : {}) } satisfies ConnectorStatus;
    });
  }

  /** The rows as the console shows them: a key-bound connector says Connected only when an agent has its key mounted. */
  async statusChecked(actorNames?: (id: string) => string | null): Promise<ConnectorStatus[]> {
    const rows = this.status(actorNames);
    return Promise.all(rows.map(async row => {
      const c = connectorById(row.id);
      if (row.state !== 'connected' || !c || !c.consumers.keyBinding || !this.deps.hasMountedConsumer) return row;
      const mounted = await this.deps.hasMountedConsumer(c).catch(() => false);
      return mounted ? row : { ...row, state: 'not-connected' as const, note: 'No agent has this key yet, so nothing uses it.' };
    }));
  }
  private readKeySafe(c: ConnectorDeclaration): string | null { try { return this.readKey(c); } catch { return null; } }
  private connector(id: string): ConnectorDeclaration {
    const c = connectorById(id);
    if (!c) throw new KeeperRefusedError('There is no such connector.');
    return c;
  }

  /** Validation and one harmless call with the candidate values. Changes nothing but the temporary check route. */
  async check(id: string, input: { address: string; key?: string; choice?: string }): Promise<CheckAnswer> {
    return (await this.checkWithTarget(id, input)).answer;
  }
  /** The Check, and the address it verified. Save writes that address, never one looked up again: the answer to a
   * name can change between the two lookups. The address stays inside the keeper and is not part of the answer. */
  private async checkWithTarget(id: string, input: { address: string; key?: string; choice?: string }): Promise<{ answer: CheckAnswer; target?: ClassifiedAddress }> {
    const c = this.connector(id);
    this.refuseIfPutBackPending(c);
    if (c.choices && !c.choices.some(x => x.id === input.choice)) return { answer: { result: 'invalid', message: 'Choose which service this is.' } };
    let target: ClassifiedAddress;
    try { target = await classifyAddress(input.address, this.deps.resolve); }
    catch (error) { if (error instanceof AddressRefused) return { answer: { result: 'invalid', message: error.message } }; throw error; }
    const key = input.key ?? this.readKey(c);
    if (key === null) return { answer: { result: 'invalid', message: 'Enter the key.' } };
    const problem = keyProblem(key);
    if (problem) return { answer: { result: 'invalid', message: problem } };
    const run = this.deps.check ?? c.check;
    let outcome: CheckOutcome;
    try {
      outcome = await this.deps.withCheckRoute(target, () => run({ address: target.address, key, kind: target.kind, ...(input.choice ? { choice: input.choice } : {}), ...(this.deps.proxyUrl ? { proxyUrl: this.deps.proxyUrl } : {}) }));
    } catch { outcome = 'unreachable'; }
    // The worker loads its accepted key only when it starts, so while it still runs on the old key it must
    // refuse a genuine replacement. Reaching it and being refused is then all a Check can show; the keeper
    // restarts the consumers with the new key only after Save.
    if (outcome === 'refused' && c.loadsKeyAtStart && input.key !== undefined && this.readKeySafe(c) !== null && this.readKeySafe(c) !== input.key)
      return { target, answer: { result: 'ok', ...(target.kind === 'private' ? { private: true } : {}), message: 'Reached the service. A new key is only confirmed once the service has restarted with it.' } };
    return { target, answer: { result: outcome, ...(target.kind === 'private' ? { private: true } : {}), message: CHECK_TEXT[outcome] } };
  }

  /** Validates and Checks, then applies in the background so the console is not left waiting through restarts.
   * Resolves when the change has been ACCEPTED (the row now reads "Restarting"); `settled(id)` resolves when it is done. */
  async save(id: string, input: { address: string; key?: string; choice?: string }, actor: string): Promise<{ state: 'restarting'; private: boolean }> {
    const c = this.connector(id);
    this.refuseIfPutBackPending(c);
    if (this.anyBusy()) throw new KeeperRefusedError('Another connector change is still in progress.');
    this.refuseIfStateUnreadable();
    // Taken before the first await and held through the whole save, so two saves cannot both pass the guard.
    this.locked = true;
    try {
      const { answer, target } = await this.checkWithTarget(id, input);
      if (answer.result !== 'ok' || !target) throw new KeeperRefusedError(answer.message);
      await this.holdBeforeChange(c);
      const done = this.apply(c, { address: target, key: input.key ?? null, ...(input.choice ? { choice: input.choice } : {}) }, actor, 'saved').finally(() => { this.busy.delete(id); this.locked = false; });
      this.busy.set(id, done);
      return { state: 'restarting', private: target.kind === 'private' };
    } catch (error) { if (!this.busy.has(id)) this.locked = false; throw error; }
  }
  /** The connected service's address, key and choice as saved (or the installation's starting address), for a call that
   * changes nothing about the connection itself. */
  private async currentConnection(c: ConnectorDeclaration): Promise<{ target: ClassifiedAddress; key: string; choice: string }> {
    const entry = this.readState().connectors[c.id];
    const address = entry ? entry.address?.address ?? null : this.deps.startingAddress(c.id) ?? null;
    const key = this.readKey(c);
    if (!address || key === null) throw new KeeperRefusedError(`${c.label} is not connected.`);
    let target: ClassifiedAddress;
    try { target = await classifyAddress(address, this.deps.resolve); }
    catch (error) { if (error instanceof AddressRefused) throw new KeeperRefusedError(error.message); throw error; }
    return { target, key, choice: entry?.choice ?? c.choices?.[0]?.id ?? '' };
  }
  /** The connected service's real fields, with select options, by the same route and key as the Check. */
  async fields(id: string): Promise<ConnectorField[]> {
    const c = this.connector(id);
    const list = this.deps.listFields ?? c.listFields;
    if (!list) throw new KeeperRefusedError('This service has no fields to choose.');
    this.refuseIfPutBackPending(c);
    const { target, key, choice } = await this.currentConnection(c);
    let fields: ConnectorField[] | null;
    try { fields = await this.deps.withCheckRoute(target, () => list({ address: target.address, key, kind: target.kind, ...(choice ? { choice } : {}), ...(this.deps.proxyUrl ? { proxyUrl: this.deps.proxyUrl } : {}) })); }
    catch { fields = null; }
    if (!fields) throw new KeeperRefusedError('Could not read the fields of the service. Check that it is reachable, then try again.');
    return fields;
  }
  /** Saves the owner's field choices. Every chosen field must really be there. The address and key stay as they are;
   * the agents that use the service restart, and the change is put back if they do not come up. */
  async setMapping(id: string, mapping: FieldMapping, actor: string): Promise<{ state: 'restarting' }> {
    const c = this.connector(id);
    if (!c.mappingEnv) throw new KeeperRefusedError('This service has no fields to choose.');
    this.refuseIfPutBackPending(c);
    if (this.anyBusy()) throw new KeeperRefusedError('Another connector change is still in progress.');
    this.refuseIfStateUnreadable();
    this.locked = true;
    try {
      const parsed = mappingSchema.parse(mapping);
      const { target, choice } = await this.currentConnection(c);
      const problem = mappingProblem(parsed, await this.fields(id));
      if (problem) throw new KeeperRefusedError(problem);
      await this.holdBeforeChange(c);
      const done = this.apply(c, { address: target, key: null, ...(choice ? { choice } : {}), mapping: parsed }, actor, 'field choices saved').finally(() => { this.busy.delete(id); this.locked = false; });
      this.busy.set(id, done);
      return { state: 'restarting' };
    } catch (error) { if (!this.busy.has(id)) this.locked = false; throw error; }
  }
  async disconnect(id: string, actor: string): Promise<{ state: 'restarting' }> {
    const c = this.connector(id);
    if (!c.disconnectable) throw new KeeperRefusedError('This service cannot be disconnected from here; it does not run without its key.');
    this.refuseIfPutBackPending(c);
    if (this.anyBusy()) throw new KeeperRefusedError('Another connector change is still in progress.');
    this.refuseIfStateUnreadable();
    this.locked = true;
    try { await this.holdBeforeChange(c); } catch (error) { this.locked = false; throw error; }
    const done = this.apply(c, { address: null, key: null, disconnect: true }, actor, 'disconnected').finally(() => { this.busy.delete(id); this.locked = false; });
    this.busy.set(id, done);
    return { state: 'restarting' };
  }
  /** Before anything is written: Docker must no longer start the consumers by itself, or a reboot mid-change could
   * start one on half-applied settings before startup recovery runs. If that fails the change is refused. */
  private async holdBeforeChange(c: ConnectorDeclaration) {
    try { await this.deps.holdConsumers?.(c, true); }
    catch (error) {
      this.log(`keeper: connector ${c.id}: Docker could not be stopped from starting its consumers by itself (${(error as Error).name}); the change was refused and nothing was changed`);
      await this.releaseConsumers(c);
      throw new KeeperRefusedError('Nothing was changed: the agents that use this service could not be kept from starting by themselves during the change. Try again; if it keeps failing, check that Docker is running.');
    }
    // Then their logs, before anything is written: recreating a consumer discards its log, the evidence of what went wrong.
    try { await this.deps.saveConsumerLogs?.(c); }
    catch (error) {
      this.log(`keeper: connector ${c.id}: the logs of its consumers could not be saved (${(error as Error).name}); the change was refused and nothing was changed`);
      await this.releaseConsumers(c);
      throw new KeeperRefusedError('Nothing was changed: the logs of the agents that use this service could not be saved first, and restarting them would discard those logs. Free disk space or check that Docker is running, then try again.');
    }
  }
  /** Lets Docker start the consumers by itself again. Best effort: the keeper still starts them at its own start. */
  private async releaseConsumers(c: ConnectorDeclaration) {
    try { await this.deps.holdConsumers?.(c, false); }
    catch (error) { this.log(`keeper: connector ${c.id}: Docker could not be set to start its consumers by itself again (${(error as Error).name}); the keeper still starts them when it starts`); }
  }
  /** Best effort, for a hold that is not the guard before a change: the change it belongs to goes on either way. */
  private async holdBestEffort(c: ConnectorDeclaration) {
    try { await this.deps.holdConsumers?.(c, true); }
    catch (error) { this.log(`keeper: connector ${c.id}: Docker could not be stopped from starting its consumers by itself (${(error as Error).name})`); }
  }
  /** Resolves when the change running for this connector (if any) has finished, with how it ended (nothing when
   * no change was running). Never rejects. */
  settled(id: string): Promise<ConnectorOutcome | undefined> { return this.busy.get(id) ?? Promise.resolve(undefined); }
  /** The connectors startup recovery left "Not working": the keeper does not start their consumers at boot. */
  notWorkingAtStart(): ConnectorDeclaration[] { return CONNECTORS.filter(c => this.heldAtStart.has(c.id)); }

  private get journalPath() { return join(this.deps.stateDir, 'connector-journal.json'); }
  /** Where the journal of a change whose put-back failed is kept, apart from the shared journal, so a later change
   * of another connector cannot write over it. While it exists, this connector refuses every change and Check. */
  private keptJournalPath(id: string) { return join(this.deps.stateDir, `connector-${id}.kept-journal.json`); }
  /** Connectors whose put-back failed in this run, also when no journal was left to keep. */
  private readonly putBackFailed = new Set<string>();
  private refuseIfPutBackPending(c: ConnectorDeclaration) {
    if (this.putBackFailed.has(c.id) || existsSync(this.keptJournalPath(c.id)))
      throw new KeeperRefusedError('This service is not working and its previous setting could not be put back. Restart the keeper to try the put-back again; other services can still be changed.');
  }
  /** Puts back only this connector's saved entry: other connectors may have been changed since. */
  private restoreEntry(id: string, before: State) {
    const connectors = { ...this.readStateStrict().connectors };
    const entry = before.connectors[id];
    if (entry) connectors[id] = entry; else delete connectors[id];
    this.writeState({ version: 1, connectors });
  }
  /** At start: a change whose put-back failed in an earlier run is put back now. If that fails again, the
   * connector stays "Not working", its consumers are not started and its journal is kept; others are not affected. */
  private async recoverKept(c: ConnectorDeclaration) {
    const path = this.keptJournalPath(c.id);
    try {
      const j = journalSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
      if (j.id !== c.id) throw new Error('journal names another connector');
      this.writeKey(c, j.previousKey);
      this.restoreEntry(c.id, j.before);
      await this.deps.reseal();
      await this.deps.saveConsumerLogs?.(c);
      const { failed } = await this.deps.restartConsumers(c);
      if (failed.length) throw new Error('restart failed after put-back');
      // A connector also marked "Not working" stays held: what was put back is not known to be good.
      unlinkSync(path); if (!existsSync(this.notWorkingPath(c.id))) await this.releaseConsumers(c);
      this.log(`keeper: connector ${c.id}: a change an earlier run could not put back was put back at start`);
    } catch (error) {
      await this.markNotWorkingAtStart(c, 'This service is not working and its previous setting could not be put back. Restart the keeper to try again. Other services are not affected.');
      this.log(`keeper: connector ${c.id}: the previous setting could still not be put back (${(error as Error).name}); its consumers are not started, its journal is kept`);
    }
  }
  /** Written before the first change and removed once the change has settled. A keeper that stops in between
   * finds it at the next start and puts the previous values back. */
  private writeJournal(id: string, previousKey: string | null, before: State, phase: 'applying' | 'committed' = 'applying') {
    const fd = openSync(`${this.journalPath}.partial`, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, JSON.stringify({ id, previousKey, before, phase })); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(`${this.journalPath}.partial`, this.journalPath);
  }
  /** Only a journal that is already gone counts as deleted; any other failure throws, so nothing unlocks while it remains. */
  private clearJournal() { try { unlinkSync(this.journalPath); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } }
  /** At start: an unfinished change is undone. Never throws. Resolves true when nothing is left unfinished;
   * false keeps the journal and keeps connector actions refused. */
  async recover(): Promise<boolean> {
    // A connector an earlier start left "Not working" stays so across restarts, until a save repairs it.
    for (const c of CONNECTORS) if (existsSync(this.notWorkingPath(c.id))) await this.markNotWorkingAtStart(c);
    for (const c of CONNECTORS) if (existsSync(this.keptJournalPath(c.id))) await this.recoverKept(c);
    if (!existsSync(this.journalPath)) { if (this.marksPending) { this.marksPending = false; this.locked = false; } return true; }
    let raw: unknown;
    try { raw = JSON.parse(readFileSync(this.journalPath, 'utf8')); }
    catch (error) { this.log(`keeper: the connector change journal cannot be read (${(error as Error).name}); the journal is kept`); return false; }
    const parsed = journalSchema.safeParse(raw);
    // A journal this keeper does not recognise (an unknown phase, an unknown connector, or a shape that does not
    // match) is "any other state" (ADR-0033): only that connector is affected.
    if (!parsed.success || !connectorById(parsed.data.id)) return await this.setAsideUnrecognised(raw);
    try {
      const j = parsed.data;
      const c = this.connector(j.id);
      if (j.phase === 'committed') {
        // The change had fully applied; only the journal was left. Nothing is put back.
        try { await this.deps.afterCommit?.(c); } catch { /* the acceptance stays; the owner sees the sync off or asks for a fresh preview */ }
        this.clearJournal(); await this.releaseConsumers(c);
        // The repair had worked, so a "Not working" left by an earlier start no longer applies (as in apply()).
        this.heldAtStart.delete(c.id); this.rows.delete(c.id);
        try { unlinkSync(this.notWorkingPath(c.id)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`keeper: connector ${c.id}: the not-working mark could not be removed (${(error as Error).name}); the next start keeps it held`); }
        this.log(`keeper: connector ${j.id}: a finished change left its journal; removed, nothing put back`);
        this.locked = false;
        return true;
      }
      this.writeKey(c, j.previousKey);
      this.restoreEntry(c.id, j.before);
      await this.deps.reseal();
      await this.deps.saveConsumerLogs?.(c);
      const { failed } = await this.deps.restartConsumers(c);
      if (failed.length) throw new Error('restart failed after put-back');
      this.clearJournal(); await this.releaseConsumers(c);
      this.log(`keeper: connector ${j.id}: an unfinished change was put back at start`);
      this.locked = false;
      return true;
    } catch (error) { this.log(`keeper: a connector change left unfinished could not be put back (${(error as Error).name}); the journal is kept`); return false; }
  }
  /** Sets an unrecognised journal aside, kept for inspection without the key it held, and marks the connector it
   * names "Not working". Nothing is put back: the record cannot say what to put back. Other connectors start as
   * normal, and the owner repairs this one by saving it again. If the journal cannot be set aside, startup fails
   * closed as before. */
  /** The durable mark that a connector is "Not working" after startup recovery; removed by a save that works. */
  private notWorkingPath(id: string) { return join(this.deps.stateDir, `connector-${id}.not-working`); }
  private async markNotWorkingAtStart(c: ConnectorDeclaration, note = 'An unfinished change left a record this keeper does not recognise, so this service is not working. Save it again to repair it. Other services are not affected.') {
    // Docker must not start its consumers by itself either, whatever left this record. The keeper itself does not
    // start them at boot whether or not this works.
    await this.holdBestEffort(c);
    this.heldAtStart.add(c.id);
    this.rows.set(c.id, { state: 'not-working', note });
  }
  private async setAsideUnrecognised(raw: unknown): Promise<boolean> {
    const record = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
    const named = typeof record?.id === 'string' ? connectorById(record.id) : undefined;
    const aside = join(this.deps.stateDir, `connector-journal.unrecognised-${(this.deps.now?.() ?? new Date()).toISOString().replace(/[:.]/g, '-')}-${randomUUID()}.json`);
    try {
      // The previous key is never kept beyond the change it belonged to: the copy set aside leaves it out.
      const kept = record && 'previousKey' in record ? { ...record, previousKey: '<removed>' } : raw;
      const fd = openSync(aside, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { writeFileSync(fd, JSON.stringify(kept)); fsyncSync(fd); } finally { closeSync(fd); }
      // Written before the journal goes, so a restart in between still finds one of them: the hold is durable.
      if (named) {
        const mark = openSync(this.notWorkingPath(named.id), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
        try { writeFileSync(mark, `${aside}\n`); fsyncSync(mark); } finally { closeSync(mark); }
      }
      unlinkSync(this.journalPath);
    } catch (error) { this.log(`keeper: an unrecognised connector change journal could not be set aside (${(error as Error).name}); the journal is kept`); return false; }
    if (named) {
      await this.markNotWorkingAtStart(named);
      this.log(`keeper: connector ${named.id}: an unfinished change left a journal this keeper does not recognise; marked not working, its consumers are not started, journal kept as ${aside}`);
    } else {
      this.log(`keeper: an unfinished change left a journal for no connector this keeper knows; nothing put back, journal kept as ${aside}`);
    }
    this.locked = false;
    return true;
  }

  /** After a failed put-back: moves the journal to this connector's own file, so the shared one is free for other
   * connectors and nothing writes over the previous values. If it cannot be moved, every change stays refused. */
  private keepJournal(c: ConnectorDeclaration) {
    this.putBackFailed.add(c.id);
    if (!existsSync(this.journalPath)) return;
    try { renameSync(this.journalPath, this.keptJournalPath(c.id)); }
    catch (error) {
      this.refused = true;
      this.log(`keeper: connector ${c.id}: the journal of the failed put-back could not be kept apart (${(error as Error).name}); no connector change is accepted until the keeper restarts`);
    }
  }

  /** The field choices that go with the new entry. Chosen now: those. A switch to another service or address, or a
   * disconnect, starts empty (ADR-0038, Decision 6); the same service and address keep what was chosen. A failed
   * change never gets here: it puts the whole previous entry back. */
  private mappingAfter(c: ConnectorDeclaration, previous: ConnectorEntry | undefined, next: { address: ClassifiedAddress | null; choice?: string; mapping?: FieldMapping; disconnect?: boolean }): FieldMapping | undefined {
    if (!c.mappingEnv) return undefined;
    if (next.mapping) return next.mapping;
    const same = (a: string | null | undefined) => (a ?? '').replace(/\/+$/, '').toLowerCase();
    const was = previous ? previous.address?.address : this.deps.startingAddress(c.id);
    const wasChoice = previous?.choice ?? c.choices?.[0]?.id;
    const unchanged = !next.disconnect && next.address !== null && same(was) === same(next.address.address) && wasChoice === (next.choice ?? c.choices?.[0]?.id);
    if (unchanged) return previous?.mapping;
    return {};
  }

  private async apply(c: ConnectorDeclaration, next: { address: ClassifiedAddress | null; key: string | null; choice?: string; mapping?: FieldMapping; disconnect?: boolean }, actor: string, word: string): Promise<ConnectorOutcome> {
    this.rows.set(c.id, { state: 'restarting' });
    // A save of a connector startup left "Not working" is a repair: its previous values are not known to be good.
    const repairing = this.heldAtStart.has(c.id) || existsSync(this.notWorkingPath(c.id));
    const before = this.readState();
    let previousKey: string | null = null;
    const fields = [next.mapping ? 'fields' : next.disconnect ? 'disconnect' : 'address', ...(next.key !== null ? ['key'] : [])].join('+');
    const mapping = this.mappingAfter(c, before.connectors[c.id], next);
    try {
      previousKey = this.readKey(c);
      // The consumers were kept from starting by themselves before the change was accepted (holdBeforeChange).
      this.writeJournal(c.id, previousKey, before);
      if (next.key !== null) this.writeKey(c, next.key);
      // First save on an upgraded installation with only the address changed: the key moves to its own place now,
      // because once the saved entry exists the consumers mount that file, not the one the old bindings named.
      else if (!next.disconnect && previousKey !== null && !existsSync(this.keyPath(c))) this.writeKey(c, previousKey);
      if (next.disconnect) this.writeKey(c, null);
      const state: State = { version: 1, connectors: { ...before.connectors, [c.id]: { address: next.address, ...(next.choice ? { choice: next.choice } : {}), ...(mapping ? { mapping } : {}), changedAt: (this.deps.now?.() ?? new Date()).toISOString(), changedBy: actor } } };
      this.writeState(state);
      await this.deps.reseal();
      const { failed } = await this.deps.restartConsumers(c);
      if (failed.length) throw new Error(`restart failed for ${failed.length} consumer(s)`);
      this.rows.delete(c.id);
      // restartConsumers kept each consumer from starting by itself again right after its restart.
      // Durable "fully applied" mark first: a stop before the journal is removed must not roll this back.
      this.writeJournal(c.id, previousKey, before, 'committed');
      try { await this.deps.afterCommit?.(c); }
      catch (error) { this.log(`keeper: connector ${c.id}: the after-change step did not finish (${(error as Error).name})`); }
      // The change has fully applied and is kept even if its journal cannot be deleted: the journal says committed, so
      // the next start settles it without putting anything back. Until then every change is refused.
      try { this.clearJournal(); }
      catch (error) { this.refused = true; this.log(`keeper: connector ${c.id}: the finished change's journal could not be deleted (${(error as Error).name}); the change is kept and no connector change is accepted until the keeper restarts`); }
      await this.releaseConsumers(c);
      this.heldAtStart.delete(c.id);
      // The change worked, so a "Not working" left by startup recovery no longer applies. If the mark cannot be
      // removed, the next start keeps the connector held (fails closed) and says so here.
      try { unlinkSync(this.notWorkingPath(c.id)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`keeper: connector ${c.id}: the not-working mark could not be removed (${(error as Error).name}); the next start keeps it held`); }
      this.log(`keeper: connector ${c.id} ${word} (${fields}) by ${actor}: ok`);
      return 'ok';
    } catch (cause) {
      try {
        if (next.key !== null || next.disconnect) this.writeKey(c, previousKey);
        this.writeState(before);
        await this.deps.reseal();
        if (repairing) {
          // A repair that did not work: the values put back are the ones startup could not trust, so the connector
          // stays "Not working", its mark and its hold stay, and its consumers are stopped again, not restarted.
          const stopped = await this.deps.stopConsumers?.(c) ?? { failed: [] };
          if (stopped.failed.length) throw new Error('stop failed after a failed repair');
          this.clearJournal();
          this.heldAtStart.add(c.id);
          this.rows.set(c.id, { state: 'not-working', note: 'The repair did not work, so this service is still not working and the agents that use it are stopped. Save it again to repair it. Other services are not affected.' });
          this.log(`keeper: connector ${c.id} repair (${fields}) by ${actor}: did not work, still not working, its consumers are stopped (${(cause as Error).name})`);
          return 'repair-failed';
        }
        // The candidate's log explains why the change failed: kept before the put-back recreates the consumers. If it
        // cannot be kept, nothing is recreated and the connector is not working (its journal is kept).
        await this.deps.saveConsumerLogs?.(c);
        const again = await this.deps.restartConsumers(c);
        if (again.failed.length) throw new Error('restart failed after put-back');
        this.clearJournal(); await this.releaseConsumers(c);
        this.rows.set(c.id, { state: 'put-back', note: 'The change did not work, so the previous setting was put back.' });
        this.log(`keeper: connector ${c.id} change (${fields}) by ${actor}: put back (${(cause as Error).name})`);
        return 'put-back';
      } catch {
        this.rows.set(c.id, { state: 'not-working', note: 'This service is not working and the previous setting could not be put back. Other services are not affected.' });
        this.log(`keeper: connector ${c.id} change (${fields}) by ${actor}: NOT working, put-back failed (${(cause as Error).name})`);
        this.keepJournal(c);
        return 'not-working';
      }
    }
  }
}
