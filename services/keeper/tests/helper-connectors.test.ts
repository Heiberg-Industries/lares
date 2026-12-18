import { describe, expect, it } from 'vitest';
import { CONNECTORS, HELPER_CONNECTORS } from '../lib/connectors.js';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HELPER_SOCKET_NAME, HelperConnectors, HelperUnreachableError, socketTransport, type HelperRequest } from '../lib/helper-connectors.js';

const KEY = 'sk-test-secret-key-123';

describe('helper connectors', () => {
  it('declares OpenAI and Mistral with no address, the gateway as consumer, and leaves the others as they were', () => {
    expect(HELPER_CONNECTORS.map(c => c.id)).toEqual(['openai', 'mistral']);
    for (const c of HELPER_CONNECTORS) { expect(c).not.toHaveProperty('addressEnv'); expect(c.consumers).toEqual({ gateway: true }); }
    expect(CONNECTORS.map(c => c.id)).toEqual(['readability', 'karakeep', 'crm']);
  });

  it('asks the helper to set a key, then asks again with the same id until it is done', async () => {
    const seen: HelperRequest[] = [];
    const states = ['running', 'running', 'done'];
    const connectors = new HelperConnectors({ pollMs: 1, transport: async request => { seen.push(request); return { ok: true, result: { state: states.shift()!, message: 'saved' } }; } });
    expect(await connectors.set('mistral', KEY)).toEqual({ state: 'done', message: 'saved' });
    expect(seen).toHaveLength(3);
    expect(new Set(seen.map(r => r.id)).size).toBe(1);
    expect(seen[0]).toMatchObject({ action: 'vendor-key.set', input: { vendor: 'mistral', key: KEY } });
  });

  it('asks the helper to remove, and passes its refusal on in its own words', async () => {
    const connectors = new HelperConnectors({ pollMs: 1, transport: async request => {
      expect(request).toMatchObject({ action: 'vendor-key.remove', input: { vendor: 'mistral' } });
      expect(request.input).not.toHaveProperty('key');
      return { ok: true, result: { state: 'refused', message: 'Move Gate off Mistral first. The Mistral key was not removed.' } };
    } });
    expect(await connectors.remove('mistral')).toEqual({ state: 'refused', message: 'Move Gate off Mistral first. The Mistral key was not removed.' });
  });

  it('refuses an unknown connector and an unusable key without calling the helper', async () => {
    let calls = 0;
    const connectors = new HelperConnectors({ transport: async () => { calls++; return { ok: true, result: { state: 'done' } }; } });
    await expect(connectors.set('crm', KEY)).rejects.toThrow('no such connector');
    await expect(connectors.set('openai', 'has space')).rejects.toThrow();
    expect(calls).toBe(0);
  });

  it('never puts the key in an error or a log line', async () => {
    const lines: string[] = [];
    const down = new HelperConnectors({ pollMs: 1, timeoutMs: 5, log: l => lines.push(l), transport: async () => { throw new Error(`boom ${KEY}`); } });
    const error = await down.set('openai', KEY).catch(e => e as Error);
    expect(String((error as Error).message) + lines.join('\n')).not.toContain(KEY);
    const refused = new HelperConnectors({ transport: async () => ({ ok: false, error: 'The request could not be read.' }) });
    await expect(refused.set('openai', KEY)).rejects.toThrow('could not be read');
  });

  it('rejects when the helper closes the socket without a complete answer', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'helper-eof-'));
    const server = createServer(socket => { socket.on('data', () => socket.end()); });
    await new Promise<void>(resolve => server.listen(join(directory, HELPER_SOCKET_NAME), resolve));
    try {
      const error = await socketTransport(directory, 5_000)({ id: 'x', action: 'vendor-key.remove', input: { vendor: 'openai' } }).catch(e => e as Error);
      expect(error).toBeInstanceOf(HelperUnreachableError);
      // The request was written before the helper hung up, so it may have been taken.
      expect((error as HelperUnreachableError).sent).toBe(true);
    } finally { server.close(); }
  });

  it('says the request was never sent when there is no helper to connect to', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'helper-none-'));
    const error = await socketTransport(directory, 5_000)({ id: 'x', action: 'models.set', input: {} }).catch(e => e as Error);
    expect(error).toBeInstanceOf(HelperUnreachableError);
    expect((error as HelperUnreachableError).sent).toBe(false);
  });
});
