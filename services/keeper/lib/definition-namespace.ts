import { AsyncLocalStorage } from 'node:async_hooks';
import type { Pool, PoolClient } from 'pg';

const GATE = 1279349317;
const KEY = 12;
/** The error every refusal here carries: the lock was not had in time, or the scope is not usable. */
export const DEFINITION_NAMESPACE_UNAVAILABLE = 'keeper: definition namespace unavailable';
const REFUSED = DEFINITION_NAMESPACE_UNAVAILABLE;
let tail: Promise<unknown> = Promise.resolve();
type NamespaceOwner = { pool: Pool; client: PoolClient; active: boolean };
const scope = new AsyncLocalStorage<NamespaceOwner>();

export function requireDefinitionNamespace(): PoolClient {
  const current = scope.getStore();
  if (!current?.active) throw new Error(REFUSED);
  return current.client;
}

/** Serialize all definition and route-policy work before borrowing the advisory-lock client.
 * `deadlineAtMs` bounds the whole call: waiting for the lock, the work and the unlock.
 * `waitMs` bounds only the wait for the lock; the work then runs as long as it needs, and nested calls
 * inside it reuse this client (a second client would wait for ever on the lock this one holds). */
export async function withDefinitionNamespace<T>(pool: Pool, work: (client: PoolClient) => Promise<T>, options: { deadlineAtMs?: number; waitMs?: number } = {}): Promise<T> {
  if (options.deadlineAtMs !== undefined && options.waitMs !== undefined) throw new Error(REFUSED);
  const current = scope.getStore();
  if (current) {
    if (!current.active || current.pool !== pool) throw new Error(REFUSED);
    if (options.deadlineAtMs !== undefined && (!Number.isFinite(options.deadlineAtMs) || options.deadlineAtMs <= Date.now())) throw new Error(REFUSED);
    if (!current.active || options.deadlineAtMs !== undefined && options.deadlineAtMs <= Date.now()) throw new Error(REFUSED);
    return work(current.client);
  }
  if (options.waitMs !== undefined && (!Number.isFinite(options.waitMs) || options.waitMs <= 0)) throw new Error(REFUSED);
  // The moment the lock must be held by. With waitMs it is fixed now, so time queued behind other work counts.
  const acquireBy = options.waitMs !== undefined ? Date.now() + options.waitMs : options.deadlineAtMs;
  if (acquireBy !== undefined && (!Number.isFinite(acquireBy) || acquireBy <= Date.now())) throw new Error(REFUSED);
  const next = tail.then(async () => {
    if (acquireBy !== undefined && acquireBy <= Date.now()) throw new Error(REFUSED);
    const pending = pool.connect();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let acquired = false;
    let client: PoolClient;
    try {
      client = acquireBy === undefined ? await pending : await Promise.race([
        pending.then(value => { acquired = true; return value; }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(REFUSED)), Math.max(0, acquireBy! - Date.now())); }),
      ]);
      acquired = true;
    } catch (error) {
      if (!acquired) void pending.then(value => value.release(true), () => {});
      throw error;
    } finally { if (timer) clearTimeout(timer); }
    if (acquireBy !== undefined && acquireBy <= Date.now()) { client.release(true); throw new Error(REFUSED); }
    let locked = false;
    let destroy = false;
    const owner: NamespaceOwner = { pool, client, active: false };
    try {
      if (acquireBy === undefined) {
        try {
          await client.query('SELECT pg_advisory_lock($1,$2)', [GATE, KEY]);
          locked = true;
        } catch (error) {
          // The server may have acquired the lock even when its acknowledgement was lost.
          destroy = true;
          throw error;
        }
      } else {
        while (acquireBy > Date.now()) {
          const remaining = Math.max(1, Math.min(500, acquireBy - Date.now()));
          let result: { rows: { acquired: boolean }[] };
          try {
            const queryWithTimeout = client.query.bind(client) as unknown as (config: { text: string; values: number[]; query_timeout: number }) => Promise<{ rows: { acquired: boolean }[] }>;
            result = await queryWithTimeout({ text: 'SELECT pg_try_advisory_lock($1,$2) AS acquired', values: [GATE, KEY], query_timeout: remaining });
          } catch (error) {
            // A timeout or lost response after acquisition leaves lock ownership unknown.
            destroy = true;
            throw error;
          }
          if (result.rows[0]?.acquired === true) { locked = true; break; }
          await new Promise(resolve => setTimeout(resolve, Math.min(20, Math.max(1, acquireBy! - Date.now()))));
        }
        if (!locked || acquireBy <= Date.now()) throw new Error(REFUSED);
      }
      owner.active = true;
      return await scope.run(owner, () => work(client));
    } finally {
      // AsyncLocalStorage descendants may keep this object after the callback returns. Revoke
      // its authority before unlocking or returning the client to the pool.
      owner.active = false;
      if (locked) {
        try {
          const timeout = options.deadlineAtMs === undefined ? undefined : Math.max(1, Math.min(250, options.deadlineAtMs - Date.now()));
          const result = timeout === undefined
            ? await client.query<{ unlocked: boolean }>('SELECT pg_advisory_unlock($1,$2) AS unlocked', [GATE, KEY])
            : await (client.query.bind(client) as unknown as (config: { text: string; values: number[]; query_timeout: number }) => Promise<{ rows: { unlocked: boolean }[] }>)(
              { text: 'SELECT pg_advisory_unlock($1,$2) AS unlocked', values: [GATE, KEY], query_timeout: timeout });
          if (result.rows[0]?.unlocked !== true) destroy = true;
        } catch { destroy = true; }
      }
      client.release(destroy);
    }
  });
  tail = next.catch(() => {});
  return next;
}
