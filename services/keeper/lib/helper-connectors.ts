// Applies a change to a helper connector (a vendor key, ADR-0043) by asking the host helper. The helper checks the key
// with the vendor, writes, restarts the gateway and puts the previous key back on any failure; this file only asks and
// waits. A key is sent once, over the helper's own socket, and is never logged or put in an error.
import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { KeeperRefusedError } from './actions.js';
import { helperConnectorById, keyProblem } from './connectors.js';

export interface HelperRequest { id: string; action: string; input: Record<string, unknown> }
/** `changes` is the record of a model change (what moved); the helper never puts a key in an answer. */
export interface HelperAnswer { ok: boolean; error?: string; result?: { state: string; message?: string; changes?: unknown; vendors?: unknown } }
/** One question to the helper. Rejects when the helper cannot be reached. */
export type HelperTransport = (request: HelperRequest) => Promise<HelperAnswer>;

export const HELPER_SOCKET_NAME = 'helper.sock';
/** Where the keeper container sees the helper's socket folder (compose.lares-keeper.yaml, LARES_HOST_HELPER_TARGET). */
export const HOST_HELPER_DIRECTORY = '/run/lares-host-helper';
const MAX_ANSWER_BYTES = 16_384;
/** The vendors' model lists (`vendor-models.list`) are longer than any change's answer, and take up to the helper's own
 * per-vendor deadline to come back. */
export const LIST_ANSWER_BYTES = 262_144;
export const LIST_TIMEOUT_MS = 30_000;

/** The helper gave no answer. `sent` is false only when the connection never opened, so the request cannot have reached it. */
export class HelperUnreachableError extends Error {
  constructor(readonly sent: boolean) { super('host helper unreachable'); }
}

/** The real transport: one JSON line out, one JSON line back, over the socket folder the keeper has mounted. */
export function socketTransport(directory: string, timeoutMs = 10_000, maxAnswerBytes = MAX_ANSWER_BYTES): HelperTransport {
  return request => new Promise((resolve, reject) => {
    const socket = createConnection(join(directory, HELPER_SOCKET_NAME));
    let data = '';
    let done = false;
    let sent = false;
    const fail = () => { socket.destroy(); reject(new HelperUnreachableError(sent)); };
    socket.setTimeout(timeoutMs, fail);
    socket.on('error', fail);
    // A clean close with no complete answer (the helper dropped the connection) must not leave this waiting forever.
    socket.on('close', () => { if (!done) fail(); });
    socket.on('connect', () => { sent = true; socket.write(JSON.stringify(request) + '\n'); });
    socket.on('data', chunk => {
      data += chunk.toString('utf8');
      if (data.length > maxAnswerBytes) return fail();
      if (!data.endsWith('\n')) return;
      done = true;
      socket.destroy();
      try { resolve(JSON.parse(data) as HelperAnswer); } catch { reject(new Error('host helper unreadable')); }
    });
  });
}

export interface HelperConnectorsOptions {
  transport: HelperTransport;
  pollMs?: number;
  /** The longest to wait for the helper to finish (a gateway restart and its watch). */
  timeoutMs?: number;
  log?(line: string): void;
}

/** How a helper change ended. `message` is the helper's own plain sentence (it never holds a key). */
export interface HelperOutcome { state: 'done' | 'refused' | 'failed'; message: string }

export class HelperConnectors {
  private readonly poll: number; private readonly timeout: number;
  constructor(private readonly options: HelperConnectorsOptions) { this.poll = options.pollMs ?? 2_000; this.timeout = options.timeoutMs ?? 300_000; }

  async set(id: string, key: string): Promise<HelperOutcome> {
    const c = this.declared(id);
    const problem = keyProblem(key);
    if (problem) throw new KeeperRefusedError(problem);
    return this.run(c.id, c.apply.set, { vendor: c.vendor, key });
  }
  async remove(id: string): Promise<HelperOutcome> {
    const c = this.declared(id);
    return this.run(c.id, c.apply.remove, { vendor: c.vendor });
  }
  private declared(id: string) {
    const c = helperConnectorById(id);
    if (!c) throw new KeeperRefusedError('There is no such connector.');
    return c;
  }
  /** Asks, then asks again with the same id until the helper says how it ended; a repeated id never repeats the change. */
  private async run(id: string, action: string, input: Record<string, string>): Promise<HelperOutcome> {
    const request: HelperRequest = { id: randomUUID(), action, input };
    const log = this.options.log ?? (() => undefined);
    const deadline = Date.now() + this.timeout;
    for (;;) {
      let answer: HelperAnswer;
      try { answer = await this.options.transport(request); }
      catch {
        // The helper may be mid-restart of the gateway; only a request it never took is safe to give up on, and asking again is safe.
        if (Date.now() >= deadline) { log(`keeper: connector ${id}: the host helper could not be reached`); throw new KeeperRefusedError('The server\'s helper could not be reached, so it is not known whether the key changed. Check with: sudo lares doctor'); }
        await new Promise(r => setTimeout(r, this.poll));
        continue;
      }
      if (!answer.ok) throw new KeeperRefusedError(answer.error ?? 'The server\'s helper refused the request. Nothing was changed.');
      const state = answer.result?.state;
      if (state === 'done' || state === 'refused' || state === 'failed') {
        log(`keeper: connector ${id}: ${state}`);
        return { state, message: answer.result?.message ?? '' };
      }
      if (Date.now() >= deadline) throw new KeeperRefusedError('The change is taking too long. Check with: sudo lares doctor');
      await new Promise(r => setTimeout(r, this.poll));
    }
  }
}
