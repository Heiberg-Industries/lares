import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkVendorKey, VENDOR_CHECK_URL, type CheckSender } from '../lib/connectors.js';
import { HelperConnectors, type HelperRequest } from '../lib/helper-connectors.js';
import { VendorKeys } from '../lib/vendor-keys.js';

const KEY = 'sk-test-secret-key-123';
const list = JSON.stringify({ object: 'list', data: [{ id: 'm' }] });
const sender = (status: number, body: string, seen: { url: string; auth: string; method?: string }[] = []): CheckSender =>
  async (url, init) => { seen.push({ url, auth: init.headers.authorization ?? '', ...(init.method ? { method: init.method } : {}) }); return { status, body }; };
const PROXY = 'http://proxy.test:8888';

describe('the vendor key check', () => {
  it('asks each vendor for its list of models, with the key as a bearer token, and nothing else', async () => {
    for (const vendor of ['openai', 'mistral'] as const) {
      const seen: { url: string; auth: string; method?: string }[] = [];
      expect(await checkVendorKey(vendor, { key: KEY, proxyUrl: PROXY, send: sender(200, list, seen) })).toBe('ok');
      expect(seen).toEqual([{ url: VENDOR_CHECK_URL[vendor], auth: `Bearer ${KEY}`, method: 'GET' }]);
    }
    expect(VENDOR_CHECK_URL).toEqual({ openai: 'https://api.openai.com/v1/models', mistral: 'https://api.mistral.ai/v1/models' });
  });
  it('tells a wrong key, an odd answer, a cut-off list and an unreachable vendor apart', async () => {
    expect(await checkVendorKey('openai', { key: KEY, proxyUrl: PROXY, send: sender(401, '{}') })).toBe('refused');
    expect(await checkVendorKey('openai', { key: KEY, proxyUrl: PROXY, send: sender(403, '{}') })).toBe('refused');
    expect(await checkVendorKey('mistral', { key: KEY, proxyUrl: PROXY, send: sender(200, '{"error":1}') })).toBe('unexpected');
    expect(await checkVendorKey('mistral', { key: KEY, proxyUrl: PROXY, send: sender(500, '') })).toBe('unexpected');
    expect(await checkVendorKey('openai', { key: KEY, proxyUrl: PROXY, send: sender(200, '{"object":"list","data":[{"id":"gpt') })).toBe('ok');
    expect(await checkVendorKey('openai', { key: KEY, proxyUrl: PROXY, send: async () => { throw new Error(KEY); } })).toBe('unreachable');
    // Without the proxy the keeper has no way out, so it does not try.
    expect(await checkVendorKey('openai', { key: KEY, send: sender(200, list) })).toBe('unreachable');
  });
});

function setup(transport: (r: HelperRequest) => Promise<{ ok: boolean; result?: { state: string; message?: string } }>, send?: CheckSender) {
  const stateDir = mkdtempSync(join(tmpdir(), 'vendor-keys-'));
  const lines: string[] = [];
  const prepared: number[] = [];
  const vendors = new VendorKeys({ stateDir, proxyUrl: PROXY, prepare: async () => { prepared.push(1); }, send: send ?? sender(200, list),
    helper: new HelperConnectors({ pollMs: 1, timeoutMs: 20, transport }), log: l => lines.push(l) });
  return { vendors, stateDir, lines, prepared };
}

describe('the vendor key rows', () => {
  it('lists OpenAI and Mistral as key-only rows with no address, connected only when the keeper record says a key is held', () => {
    const { vendors, stateDir } = setup(async () => ({ ok: true, result: { state: 'done' } }));
    writeFileSync(join(stateDir, 'vendor-keys.json'), JSON.stringify({ openai: true, mistral: false }));
    const rows = vendors.status();
    expect(rows.map(r => [r.id, r.state, r.hasKey, r.address, r.keyOnly])).toEqual([['openai', 'connected', true, null, true], ['mistral', 'not-connected', false, null, true]]);
    expect(JSON.stringify(rows)).not.toContain(KEY);
  });

  it('records a finished save and removal, and a refused one changes nothing', async () => {
    const { vendors } = setup(async () => ({ ok: true, result: { state: 'done' } }));
    vendors.save('openai', KEY, 'Owner'); await vendors.settled('openai');
    expect(vendors.status().find(r => r.id === 'openai')).toMatchObject({ state: 'connected', hasKey: true });
    vendors.remove('openai', 'Owner'); await vendors.settled('openai');
    expect(vendors.status().find(r => r.id === 'openai')).toMatchObject({ state: 'not-connected', hasKey: false });
  });

  it('checks a key without saving or asking the helper, after making the way out ready', async () => {
    const asked: HelperRequest[] = [];
    const { vendors, prepared } = setup(async r => { asked.push(r); return { ok: true, result: { state: 'done' } }; });
    expect(await vendors.check('openai', KEY)).toEqual({ result: 'ok', message: 'The check passed.' });
    expect(prepared).toHaveLength(1);
    expect(asked).toEqual([]);
    expect((await vendors.check('openai', 'has space')).result).toBe('invalid');
    await expect(vendors.check('crm', KEY)).rejects.toThrow('no such connector');
  });

  it('saves through the helper in the background and reads Restarting until it is done', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const asked: HelperRequest[] = [];
    const { vendors } = setup(async r => { asked.push(r); await gate; return { ok: true, result: { state: 'done', message: 'saved' } }; });
    expect(vendors.save('mistral', KEY, 'Owner')).toEqual({ state: 'restarting' });
    expect(vendors.status().find(r => r.id === 'mistral')?.state).toBe('restarting');
    expect(() => vendors.remove('mistral', 'Owner')).toThrow('already running');
    release();
    expect(await vendors.settled('mistral')).toEqual({ state: 'done', message: 'saved' });
    const row = vendors.status().find(r => r.id === 'mistral')!;
    expect(row.state).not.toBe('restarting');
    expect(row.changedBy).toBe('Owner');
    expect(asked[0]).toMatchObject({ action: 'vendor-key.set', input: { vendor: 'mistral', key: KEY } });
  });

  it('refuses an unusable key before anything is sent', () => {
    let calls = 0;
    const { vendors } = setup(async () => { calls++; return { ok: true, result: { state: 'done' } }; });
    expect(() => vendors.save('openai', 'has space', 'Owner')).toThrow();
    expect(calls).toBe(0);
  });

  it('passes the helper\'s refusal to remove on, in its words, and leaves the key connected', async () => {
    const { vendors, stateDir } = setup(async r => {
      expect(r).toMatchObject({ action: 'vendor-key.remove', input: { vendor: 'mistral' } });
      return { ok: true, result: { state: 'refused', message: 'Move Gate off Mistral first. The Mistral key was not removed.' } };
    });
    writeFileSync(join(stateDir, 'vendor-keys.json'), JSON.stringify({ mistral: true }));
    vendors.remove('mistral', 'Owner');
    expect((await vendors.settled('mistral'))?.state).toBe('refused');
    const row = vendors.status().find(r => r.id === 'mistral')!;
    expect(row).toMatchObject({ state: 'connected', note: 'Move Gate off Mistral first. The Mistral key was not removed.' });
  });

  it('says put back when a save failed, and never puts the key in a row or a log line', async () => {
    const { vendors, lines } = setup(async () => ({ ok: true, result: { state: 'failed', message: 'The OpenAI key was not changed: the vendor did not answer. The previous setting is back and the model gateway is running with it.' } }));
    vendors.save('openai', KEY, 'Owner');
    await vendors.settled('openai');
    const row = vendors.status().find(r => r.id === 'openai')!;
    expect(row.state).toBe('put-back');
    const unsure = setup(async () => ({ ok: true, result: { state: 'failed', message: 'The OpenAI key was not changed: x. Recovery is incomplete: the previous setting is back on disk, but the model gateway may still be running with the new one.' } }));
    unsure.vendors.save('openai', KEY, 'Owner');
    await unsure.vendors.settled('openai');
    expect(unsure.vendors.status().find(r => r.id === 'openai')!.state).toBe('not-working');
    const down = setup(async () => { throw new Error(`boom ${KEY}`); });
    down.vendors.save('openai', KEY, 'Owner');
    await down.vendors.settled('openai');
    expect(JSON.stringify(down.vendors.status()) + lines.join('') + down.lines.join('')).not.toContain(KEY);
  });

  it('shows an error, not success and not "restarting", when the helper finished but the record could not be saved', async () => {
    const { vendors, stateDir, lines } = setup(async () => ({ ok: true, result: { state: 'done' } }));
    // A file where the state folder should be: the record cannot be written.
    const blocked = join(stateDir, 'blocked'); writeFileSync(blocked, 'x');
    const broken = new VendorKeys({ stateDir: join(blocked, 'inner'), helper: new HelperConnectors({ pollMs: 1, timeoutMs: 20, transport: async () => ({ ok: true, result: { state: 'done' } }) }), log: l => lines.push(l) });
    broken.save('openai', KEY, 'Owner');
    await broken.settled('openai');
    expect(broken.status().find(r => r.id === 'openai')).toMatchObject({ state: 'not-working' });
    expect(broken.status().find(r => r.id === 'openai')!.note).toContain('could not record');
    expect(JSON.stringify(broken.status()) + lines.join('')).not.toContain(KEY);
    void vendors;
  });
});
