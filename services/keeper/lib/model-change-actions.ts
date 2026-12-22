// The owner's way to change a job's model (writer, utility or gate) from the console, with typed prices or Not counted
// (ADR-0042), by asking the host helper's `models.set` (ADR-0043). The helper checks the request against the terminal
// command's rules and refuses in plain words; this file only checks that the caller is the designated owner, asks, and
// records how the change ended. A model change carries no key, so nothing here ever holds one.
//
// A model change recreates the keeper, so the keeper never waits for it inside the call: `models.change` returns as soon as
// the helper has taken the request, and its audit row's id is the helper's request id. How it ended is written to the
// action trail as `models.change.result` (who, when, which job, from which model to which, typed prices or Not counted),
// by a watcher in this keeper, by the next keeper after a restart, or when the owner asks with `models.change.status`.
//
// `models.vendors` is the read-only question the model picker needs: for Anthropic, OpenAI and Mistral, whether a key is saved and,
// with a key, the vendor's chat models. The keys stay with the helper; the keeper asks `vendor-models.list` and passes the
// answer on unchanged, or refuses it whole when it is not that shape, so nothing else the helper might say reaches the console.
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { KeeperRefusedError, registerAction, type AuditRecord } from './actions.js';
import { requireDesignatedOwner } from './connector-actions.js';
import { HelperUnreachableError, type HelperAnswer, type HelperTransport } from './helper-connectors.js';

export const MODEL_CHANGE_ACTION = 'models.change';
export const MODEL_CHANGE_RESULT = 'models.change.result';
const HELPER_ACTION = 'models.set';
export const VENDOR_MODELS_ACTION = 'models.vendors';
const LIST_ACTION = 'vendor-models.list';
const OWNER_ONLY = 'Only the designated owner can change a job\'s model.';
const LIST_UNREACHABLE = 'The server\'s helper could not be reached, so the vendors\' models could not be listed. If it is not turned on, '
  + 'turn it on with: sudo lares host-helper enable. Then check with: sudo lares doctor';
const LIST_UNREADABLE = 'The server\'s helper gave an answer about the vendors\' models that could not be read. Check with: sudo lares doctor';
const UNREACHABLE = 'The server\'s helper could not be reached, so the change was not started. If it is not turned on, turn it on with: '
  + 'sudo lares host-helper enable. Then check with: sudo lares doctor';
const ANSWER_LOST = 'The change was sent to the server\'s helper, but its answer did not come back, so it is not known yet whether the change '
  + 'started. Nothing is sent again. Ask for its result in a minute; if the helper never received it, nothing was changed.';

const sessionToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
// Shapes only, and bounded. The rules (which jobs, which prices, never both) are the helper's, so its plain refusal reaches the owner.
const name = z.string().min(1).max(40);
const bounded = <T extends z.ZodType>(value: T) => z.record(name, value).refine(r => Object.keys(r).length <= 8);
const changeInput = z.strictObject({
  sessionToken,
  models: bounded(z.string().min(1).max(200)),
  prices: bounded(bounded(z.string().min(1).max(40))).optional(),
  notCounted: z.array(name).max(8).optional(),
});
const statusInput = z.strictObject({ sessionToken, request: z.uuid() });
const listInput = z.strictObject({ sessionToken });

/** The helper's answer to `vendor-models.list`: a vendor with no key, one with its chat models, or one whose list is unavailable. */
const vendorName = { vendor: z.enum(['anthropic', 'openai', 'mistral']), name: z.string().max(40), main: z.literal(true).optional() };
const vendorList = z.array(z.union([
  z.strictObject({ ...vendorName, key: z.literal('none') }),
  z.strictObject({ ...vendorName, key: z.literal('saved'),
    models: z.array(z.strictObject({ id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/), name: z.string().max(120).optional() })).max(300) }),
  z.strictObject({ ...vendorName, key: z.literal('saved'), unavailable: z.string().max(200) }),
])).max(3);
export type VendorModels = z.infer<typeof vendorList>;

/** What the helper says moved. Anything else in its answer is dropped before it reaches the trail. */
const changeRecord = z.array(z.strictObject({
  job: z.enum(['writer', 'utility', 'gate']),
  from: z.string().max(200), to: z.string().max(200),
  pricing: z.enum(['typed', 'not-counted', 'table', 'main', 'kept']),
  prices: z.strictObject({ input: z.string().max(40), output: z.string().max(40), cacheRead: z.string().max(40), cacheWrite: z.string().max(40) }).optional(),
})).max(3);
export type ModelChangeRecord = z.infer<typeof changeRecord>;

export type ModelChangeState = 'running' | 'done' | 'refused' | 'failed' | 'unknown';
export interface ModelChangeAnswer { request: string; state: ModelChangeState; message: string; changes?: ModelChangeRecord }

export interface ModelChangeOptions {
  pool: Pool;
  transport: HelperTransport;
  designatedOwnerId?: string;
  audit(record: AuditRecord): Promise<void>;
  pollMs?: number;
  /** How long a watcher asks before it leaves the result to the next ask (a change rebuilds the gateway and the keeper). */
  watchMs?: number;
  /** How long `models.change` tries to reach the helper before it gives up. */
  reachMs?: number;
  /** The transport for `vendor-models.list`, whose answer is longer and slower than a change's. Defaults to `transport`. */
  listTransport?: HelperTransport;
  log?(line: string): void;
}

const OUTCOME = { done: 'ok', refused: 'refused', failed: 'failed' } as const;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export class ModelChanges {
  private readonly recorded = new Set<string>();
  private readonly watching = new Set<string>();
  constructor(private readonly options: ModelChangeOptions) {}

  /** Asks the helper about a request it already has. A request with no models can never start a change. */
  async ask(request: string): Promise<ModelChangeAnswer> {
    let answer: HelperAnswer;
    try { answer = await this.options.transport({ id: request, action: HELPER_ACTION, input: {} }); }
    catch { return { request, state: 'unknown', message: 'The server\'s helper could not be reached. Ask again in a minute, or check with: sudo lares doctor' }; }
    const state = answer.result?.state;
    if (!answer.ok || (state !== 'running' && state !== 'done' && state !== 'refused' && state !== 'failed'))
      return { request, state: 'unknown', message: 'The server\'s helper has no record of this change (it may have restarted since). Check with: sudo lares doctor' };
    const changes = changeRecord.safeParse(answer.result?.changes);
    return { request, state, message: String(answer.result?.message ?? '').slice(0, 1000), ...(changes.success ? { changes: changes.data } : {}) };
  }

  /** Asks once and, when the change has ended, writes its result to the action trail (once). */
  async settle(request: string): Promise<ModelChangeAnswer> {
    const answer = await this.ask(request);
    const { state } = answer;
    if (state === 'done' || state === 'refused' || state === 'failed') await this.record({ ...answer, state });
    return answer;
  }

  /** Watches a change in the background until it ends or the watch runs out. Never throws. */
  watch(request: string): void {
    if (this.watching.has(request)) return;
    this.watching.add(request);
    const deadline = Date.now() + (this.options.watchMs ?? 900_000);
    void (async () => {
      try {
        while (Date.now() < deadline) {
          try { const { state } = await this.settle(request); if (state !== 'running' && state !== 'unknown') return; }
          catch { (this.options.log ?? console.error)(`keeper: how model change ${request} ended could not be written to the action trail yet; asking again`); }
          await wait(this.options.pollMs ?? 5_000);
        }
      } finally { this.watching.delete(request); }
    })();
  }

  /** At start: the changes an earlier keeper accepted and never saw end (a change recreates the keeper). */
  async resume(): Promise<void> {
    try {
      const { rows } = await this.options.pool.query(`SELECT a.operation_id::text AS request FROM keeper_audit a
        WHERE a.action=$1 AND a.outcome IN ('pending','ok') AND a.operation_id IS NOT NULL AND a.at > now() - interval '2 days'
          AND NOT EXISTS (SELECT 1 FROM keeper_audit r WHERE r.action=$2 AND r.input->>'accepted'=a.operation_id::text)`,
      [MODEL_CHANGE_ACTION, MODEL_CHANGE_RESULT]);
      for (const row of rows as { request: string }[]) this.watch(row.request);
    } catch { (this.options.log ?? console.error)('keeper: unfinished model changes could not be read; their results are written when the owner asks'); }
  }

  /** The accepted request's own trail row, so a status question can only name a change the owner made. */
  async accepted(request: string): Promise<{ actor: string } | undefined> {
    const { rows } = await this.options.pool.query(`SELECT actor FROM keeper_audit WHERE operation_id=$1 AND action=$2
      AND outcome IN ('pending','ok') ORDER BY id LIMIT 1`, [request, MODEL_CHANGE_ACTION]);
    return rows[0] as { actor: string } | undefined;
  }

  private async record(answer: ModelChangeAnswer & { state: 'done' | 'refused' | 'failed' }): Promise<void> {
    if (this.recorded.has(answer.request)) return;
    const { rows } = await this.options.pool.query('SELECT 1 FROM keeper_audit WHERE action=$1 AND input->>\'accepted\'=$2 LIMIT 1',
      [MODEL_CHANGE_RESULT, answer.request]);
    if (rows.length === 0) {
      const actor = (await this.accepted(answer.request))?.actor ?? 'unknown';
      await this.options.audit({ action: MODEL_CHANGE_RESULT, actor, outcome: OUTCOME[answer.state], detail: answer.message.slice(0, 500),
        input: { accepted: answer.request, changes: answer.changes ?? 'not reported' } });
    }
    this.recorded.add(answer.request);
  }

  /** The vendors' chat models, as the helper lists them. Changes nothing, so nothing is recorded but the call itself. */
  async vendors(): Promise<{ vendors: VendorModels }> {
    let answer: HelperAnswer;
    const transport = this.options.listTransport ?? this.options.transport;
    try { answer = await transport({ id: randomUUID(), action: LIST_ACTION, input: {} }); }
    catch { throw new KeeperRefusedError(LIST_UNREACHABLE); }
    if (!answer.ok) throw new KeeperRefusedError(String(answer.error ?? LIST_UNREADABLE).slice(0, 1000));
    const vendors = vendorList.safeParse(answer.result?.vendors);
    if (answer.result?.state !== 'done' || !vendors.success) throw new KeeperRefusedError(LIST_UNREADABLE);
    return { vendors: vendors.data };
  }

  /** Sends a new request and returns once the helper has taken it (or refused it with its reason). */
  async start(request: string, input: Record<string, unknown>): Promise<ModelChangeAnswer> {
    const deadline = Date.now() + (this.options.reachMs ?? 15_000);
    // Whether any attempt may have reached the helper. Only a connection that never opened proves it did not.
    let maybeTaken = false;
    for (;;) {
      let answer: HelperAnswer;
      try { answer = await this.options.transport({ id: request, action: HELPER_ACTION, input }); }
      catch (error) {
        if (!(error instanceof HelperUnreachableError && !error.sent)) maybeTaken = true;
        // Asking again with the same id is safe: the helper never repeats a change it has already taken.
        if (Date.now() >= deadline) {
          if (!maybeTaken) throw new KeeperRefusedError(UNREACHABLE);
          // The helper may be running the change: keep the trail row open to the watcher, the next keeper and status questions.
          this.watch(request);
          return { request, state: 'unknown', message: ANSWER_LOST };
        }
        await wait(this.options.pollMs ?? 2_000);
        continue;
      }
      if (!answer.ok) throw new KeeperRefusedError(String(answer.error ?? 'The server\'s helper refused the change. Nothing was changed.').slice(0, 1000));
      this.watch(request);
      return { request, state: 'running', message: 'The change has started. The model gateway and the keeper restart while it runs; ask for its result in a minute.' };
    }
  }
}

export function registerModelChangeActions(changes: ModelChanges, options: { pool: Pool; designatedOwnerId?: string }): void {
  const owner = (token: string) => requireDesignatedOwner(options.pool, options.designatedOwnerId, token, OWNER_ONLY);
  registerAction({
    name: MODEL_CHANGE_ACTION, input: changeInput, secretFields: ['sessionToken'],
    run: async (input, ctx) => {
      await owner(input.sessionToken);
      if (!ctx.operationId) throw new KeeperRefusedError('The change could not be given a reference, so it was not started.');
      // The trail row of this call (who, when, which jobs, to which models, typed prices or Not counted) has this id; the helper's request does too.
      return changes.start(ctx.operationId, {
        models: input.models, ...(input.prices ? { prices: input.prices } : {}), ...(input.notCounted ? { notCounted: input.notCounted } : {}),
      });
    },
    successDetail: result => result.state === 'unknown'
      ? `model change sent, but the server's helper's answer was lost; how it ended follows as ${MODEL_CHANGE_RESULT} if the helper took it`
      : `model change taken by the server's helper; how it ended follows as ${MODEL_CHANGE_RESULT}`,
  });
  registerAction({
    name: 'models.change.status', input: statusInput, secretFields: ['sessionToken'],
    run: async input => {
      await owner(input.sessionToken);
      if (!(await changes.accepted(input.request))) throw new KeeperRefusedError('There is no such model change.');
      return changes.settle(input.request);
    },
    successDetail: () => 'model change status read',
  });
  registerAction({
    name: VENDOR_MODELS_ACTION, input: listInput, secretFields: ['sessionToken'],
    run: async input => { await owner(input.sessionToken); return changes.vendors(); },
    successDetail: () => 'vendor model lists read',
  });
}
