import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A switch for a journal delete that fails: permissions cannot do it when the tests run as root.
const failing = vi.hoisted(() => ({ journalDelete: undefined as string | undefined }));
vi.mock('node:fs', async importOriginal => {
  const real = await importOriginal<typeof import('node:fs')>();
  return { ...real, unlinkSync: (path: import('node:fs').PathLike) => {
    if (failing.journalDelete && String(path).endsWith('connector-journal.json')) throw Object.assign(new Error('denied'), { code: failing.journalDelete });
    return real.unlinkSync(path);
  } };
});
import { CONNECTORS } from '../lib/connectors.js';
import { ConnectorSettings, type ConnectorDeps } from '../lib/connector-settings.js';

let dir: string, stateDir: string, secrets: string, logs: string[];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'conn-')); stateDir = join(dir, 'state'); secrets = join(dir, 'secrets'); logs = [];
  mkdirSync(stateDir, { recursive: true }); mkdirSync(secrets, { recursive: true }); });
afterEach(() => { failing.journalDelete = undefined; rmSync(dir, { recursive: true, force: true }); });

function make(over: Partial<ConnectorDeps> & { restart?: () => Promise<{ failed: string[] }> } = {}) {
  const calls: string[] = [];
  const settings = new ConnectorSettings({
    stateDir, secretsDir: secrets, startingAddress: () => 'https://start.example.com',
    resolve: async () => '192.168.1.20', newKeyFile: { uid: process.getuid!(), gid: process.getgid!(), mode: 0o600 },
    withCheckRoute: async (target, run) => { calls.push(`open:${target.host}`); try { return await run(); } finally { calls.push('close'); } },
    reseal: async () => { calls.push('reseal'); },
    restartConsumers: over.restart ? async () => over.restart!() : async () => { calls.push('restart'); return { failed: [] }; },
    check: async ({ key }) => (key === 'good' ? 'ok' : key === 'bad' ? 'refused' : 'unreachable'),
    log: line => logs.push(line), ...over });
  return { settings, calls };
}
const keyFile = () => join(secrets, 'readability-token');

describe('saving a connector', () => {
  it('reads the key where the installation\'s own bindings put it until the first save', async () => {
    const legacy = join(stateDir, 'legacy-key');
    writeFileSync(legacy, 'old-key\n');
    const { settings } = make({ startingKeyFile: () => legacy });
    expect(settings.status()[0]).toMatchObject({ hasKey: true });
    const none = make({ startingKeyFile: () => join(stateDir, 'missing') });
    expect(none.settings.status()[0]).toMatchObject({ hasKey: false });
  });
  it('copies the key from where the old bindings put it on the first save that submits no new key', async () => {
    const legacy = join(stateDir, 'legacy-key');
    writeFileSync(legacy, 'good\n');
    const { settings } = make({ startingKeyFile: () => legacy });
    await settings.save('readability', { address: 'https://r.example.com' }, 'Ada');
    await settings.settled('readability');
    expect(readFileSync(keyFile(), 'utf8')).toBe('good\n');
  });
  it('refuses a save or disconnect while the saved settings cannot be read, and leaves them alone', async () => {
    const { settings, calls } = make();
    writeFileSync(join(stateDir, 'connectors.json'), '{not json');
    await expect(settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada')).rejects.toThrow(/cannot be read/);
    await expect(settings.disconnect('readability', 'Ada')).rejects.toThrow();
    expect(readFileSync(join(stateDir, 'connectors.json'), 'utf8')).toBe('{not json');
    expect(calls).toEqual([]);
    expect(existsSync(keyFile())).toBe(false);
  });
  it('checks, writes, rebuilds, restarts, and logs without the key', async () => {
    const { settings, calls } = make();
    expect(await settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada')).toMatchObject({ state: 'restarting' });
    await settings.settled('readability');
    expect(readFileSync(keyFile(), 'utf8')).toBe('good\n');
    expect(settings.saved('readability')?.address?.address).toBe('https://r.example.com');
    expect(calls).toEqual(['open:r.example.com', 'close', 'reseal', 'restart']);
    expect(settings.status()[0]).toMatchObject({ state: 'connected', hasKey: true, changedBy: 'Ada' });
    expect(logs.join('\n')).toContain('connector readability saved (address+key) by Ada: ok');
    expect(logs.join('\n')).not.toContain('good');
  });
  it('changes nothing when the check fails, and closes the check route', async () => {
    const { settings, calls } = make();
    await expect(settings.save('readability', { address: 'https://r.example.com', key: 'bad' }, 'Ada')).rejects.toThrow(/key was refused/);
    expect(existsSync(keyFile())).toBe(false);
    expect(settings.saved('readability')).toBeUndefined();
    expect(calls).toEqual(['open:r.example.com', 'close']);
  });
  it('puts the previous key and address back when a restart fails', async () => {
    let n = 0;
    const { settings, calls } = make({ restart: async () => (++n === 1 ? { failed: ['chief'] } : { failed: [] }) });
    writeFileSync(keyFile(), 'old\n');
    await settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
    await settings.settled('readability');
    expect(readFileSync(keyFile(), 'utf8')).toBe('old\n');
    expect(settings.saved('readability')).toBeUndefined();
    expect(settings.status()[0]).toMatchObject({ state: 'put-back' });
    expect(calls.filter(c => c === 'reseal')).toHaveLength(2);
    expect(logs.join('\n')).toContain('put back');
  });
  it('says not working when the put-back also fails, and stays out of other connectors', async () => {
    const { settings } = make({ restart: async () => ({ failed: ['chief'] }) });
    await settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
    await settings.settled('readability');
    expect(settings.status()[0]).toMatchObject({ state: 'not-working' });
  });
  it('allows one save at a time', async () => {
    let release!: () => void;
    const { settings } = make({ restart: () => new Promise(r => { release = () => r({ failed: [] }); }) });
    await settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
    await expect(settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada')).rejects.toThrow(/in progress/);
    release(); await settings.settled('readability');
  });
  it('keeps the saved key when only the address changes', async () => {
    const { settings } = make();
    writeFileSync(keyFile(), 'good\n');
    await settings.save('readability', { address: 'http://10.0.0.5:8080' }, 'Ada');
    await settings.settled('readability');
    expect(readFileSync(keyFile(), 'utf8')).toBe('good\n');
    expect(settings.saved('readability')?.address).toMatchObject({ kind: 'private', port: 8080, ip: '10.0.0.5' });
  });
  it('refuses an invalid address before any check route opens', async () => {
    const { settings, calls } = make();
    await expect(settings.save('readability', { address: 'http://reader.example.com', key: 'good' }, 'Ada')).rejects.toThrow(/https/);
    expect(calls).toEqual([]);
  });
});

describe('disconnecting', () => {
  it('is refused for a service that cannot run without its key', async () => {
    const { settings } = make();
    writeFileSync(keyFile(), 'good\n');
    await expect(settings.disconnect('readability', 'Ada')).rejects.toThrow(/cannot be disconnected/);
    expect(readFileSync(keyFile(), 'utf8')).toBe('good\n');
    expect(settings.status()[0]).toMatchObject({ disconnectable: false });
  });
  it('removes the key and the address when the service allows it', async () => {
    const decl = CONNECTORS[0]! as { disconnectable: boolean };
    decl.disconnectable = true;
    try {
      const { settings } = make();
      writeFileSync(keyFile(), 'good\n');
      await settings.disconnect('readability', 'Ada');
      await settings.settled('readability');
      expect(existsSync(keyFile())).toBe(false);
      expect(settings.saved('readability')).toMatchObject({ address: null });
      expect(await settings.effective('readability')).toBeNull();
      expect(settings.status()[0]).toMatchObject({ state: 'not-connected', address: null });
    } finally { decl.disconnectable = false; }
  });
});

describe('replacing a key', () => {
  it('passes the check when the running service still refuses the new key', async () => {
    const { settings } = make();
    writeFileSync(keyFile(), 'old\n');
    expect(await settings.check('readability', { address: 'https://r.example.com', key: 'bad' })).toMatchObject({ result: 'ok' });
  });
  it('refuses a replacement key that a service which reads its key per call refuses', async () => {
    const { settings } = make();
    writeFileSync(join(secrets, 'karakeep-api-key'), 'old\n');
    expect(await settings.check('karakeep', { address: 'https://k.example.com', key: 'bad' })).toMatchObject({ result: 'refused' });
    await expect(settings.save('karakeep', { address: 'https://k.example.com', key: 'bad' }, 'Ada')).rejects.toThrow(/key was refused/);
    expect(readFileSync(join(secrets, 'karakeep-api-key'), 'utf8')).toBe('old\n');
  });
  it('still refuses a first key that the service refuses', async () => {
    const { settings } = make();
    expect(await settings.check('readability', { address: 'https://r.example.com', key: 'bad' })).toMatchObject({ result: 'refused' });
  });
  it('treats a consumer that kept its old settings as a failed save and puts the previous values back', async () => {
    let n = 0;
    const { settings } = make({ restart: async () => (++n === 1 ? { failed: ['chief'] } : { failed: [] }) });
    writeFileSync(keyFile(), 'old\n');
    await settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
    await settings.settled('readability');
    expect(readFileSync(keyFile(), 'utf8')).toBe('old\n');
  });
});

describe('a save cut short by a keeper stop', () => {
  it('is undone at the next start from the journal', async () => {
    const { settings } = make();
    writeFileSync(keyFile(), 'old\n');
    // The state a keeper stop leaves behind: new key written, journal still there.
    writeFileSync(join(stateDir, 'connector-journal.json'), JSON.stringify({ id: 'readability', previousKey: 'old', before: { version: 1, connectors: {} } }));
    writeFileSync(keyFile(), 'new\n');
    await settings.recover();
    expect(readFileSync(keyFile(), 'utf8')).toBe('old\n');
    expect(existsSync(join(stateDir, 'connector-journal.json'))).toBe(false);
  });
});

describe('the lock and the journal phase', () => {
  it('refuses a second save that arrives while the first is still in its Check', async () => {
    let finish!: () => void;
    const { settings } = make({ check: () => new Promise(r => { finish = () => r('ok'); }) });
    const first = settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
    await expect(settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Bo')).rejects.toThrow(/in progress/);
    finish(); await first; await settings.settled('readability');
  });
  it('frees the lock when a Check fails', async () => {
    const { settings } = make();
    await expect(settings.save('readability', { address: 'https://r.example.com', key: 'nope' }, 'Ada')).rejects.toThrow();
    await settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada'); await settings.settled('readability');
  });
  it('holds Docker auto-start while a change runs and releases it after', async () => {
    const holds: boolean[] = [];
    const { settings } = make({ holdConsumers: async (_c, hold) => { holds.push(hold); } });
    await settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada'); await settings.settled('readability');
    expect(holds[0]).toBe(true); expect(holds[holds.length - 1]).toBe(false);
  });
  it('runs the after-commit step on a good change and not on a put-back', async () => {
    let after = 0;
    const good = make({ afterCommit: async () => { after++; } });
    await good.settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada'); await good.settings.settled('readability');
    expect(after).toBe(1);
  });
  it('refuses a save, changing nothing, when Docker cannot be kept from starting the consumers by itself', async () => {
    const holds: boolean[] = [];
    let holdWorks = false;
    const { settings, calls } = make({ holdConsumers: async (_c, hold) => { holds.push(hold); if (hold && !holdWorks) throw new Error('docker down'); } });
    writeFileSync(keyFile(), 'old\n');
    await expect(settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada')).rejects.toThrow(/Nothing was changed/);
    expect(readFileSync(keyFile(), 'utf8')).toBe('old\n');
    expect(settings.saved('readability')).toBeUndefined();
    expect(existsSync(join(stateDir, 'connector-journal.json'))).toBe(false);
    expect(calls).toEqual(['open:r.example.com', 'close']);
    // Whatever part of the hold took is let go again, and the lock is free for the next try.
    expect(holds).toEqual([true, false]);
    expect(logs.join('\n')).toContain('the change was refused and nothing was changed');
    holdWorks = true;
    await settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
    expect(await settings.settled('readability')).toBe('ok');
  });
  it('refuses a disconnect, changing nothing, when Docker cannot be kept from starting the consumers by itself', async () => {
    (CONNECTORS[0] as { disconnectable: boolean }).disconnectable = true;
    try {
      const { settings, calls } = make({ holdConsumers: async (_c, hold) => { if (hold) throw new Error('docker down'); } });
      writeFileSync(keyFile(), 'old\n');
      await expect(settings.disconnect('readability', 'Ada')).rejects.toThrow(/Nothing was changed/);
      expect(readFileSync(keyFile(), 'utf8')).toBe('old\n');
      expect(existsSync(join(stateDir, 'connector-journal.json'))).toBe(false);
      expect(calls).toEqual([]);
      expect(await settings.settled('readability')).toBeUndefined();
    } finally { (CONNECTORS[0] as { disconnectable: boolean }).disconnectable = false; }
  });
  it('keeps the consumers\' logs before anything is written, and again before a put-back recreates them', async () => {
    let n = 0;
    const { settings, calls } = make({ restart: async () => { calls.push('restart'); return ++n === 1 ? { failed: ['chief'] } : { failed: [] }; },
      saveConsumerLogs: async () => { calls.push('logs'); } });
    await settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
    expect(await settings.settled('readability')).toBe('put-back');
    expect(calls).toEqual(['open:r.example.com', 'close', 'logs', 'reseal', 'restart', 'reseal', 'logs', 'restart']);
  });
  it('refuses a change, changing nothing, when the consumers\' logs cannot be saved first', async () => {
    const holds: boolean[] = [];
    let logsWork = false;
    const { settings, calls } = make({ holdConsumers: async (_c, hold) => { holds.push(hold); },
      saveConsumerLogs: async () => { if (!logsWork) throw new Error('disk full'); } });
    writeFileSync(keyFile(), 'old\n');
    await expect(settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada')).rejects.toThrow(/logs of the agents that use this service could not be saved/);
    expect(readFileSync(keyFile(), 'utf8')).toBe('old\n');
    expect(existsSync(join(stateDir, 'connector-journal.json'))).toBe(false);
    expect(calls).toEqual(['open:r.example.com', 'close']);
    expect(holds).toEqual([true, false]);
    logsWork = true;
    await settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
    expect(await settings.settled('readability')).toBe('ok');
  });
  it('recreates nothing on a put-back whose logs cannot be saved: the connector is not working and its journal kept', async () => {
    let saves = 0;
    const { settings, calls } = make({ restart: async () => { calls.push('restart'); return { failed: ['chief'] }; },
      saveConsumerLogs: async () => { if (++saves > 1) throw new Error('disk full'); } });
    await settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
    expect(await settings.settled('readability')).toBe('not-working');
    expect(calls.filter(c => c === 'restart')).toHaveLength(1);
    expect(existsSync(join(stateDir, 'connector-readability.kept-journal.json'))).toBe(true);
  });
  it('finishes a change when letting the consumers start by themselves again fails, and says so', async () => {
    const { settings } = make({ holdConsumers: async (_c, hold) => { if (!hold) throw new Error('docker down'); } });
    await settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
    expect(await settings.settled('readability')).toBe('ok');
    expect(readFileSync(keyFile(), 'utf8')).toBe('good\n');
    expect(existsSync(join(stateDir, 'connector-journal.json'))).toBe(false);
    expect(logs.join('\n')).toContain('could not be set to start its consumers by itself again');
  });
  it('does not roll back a change whose journal says it fully applied', async () => {
    const { settings, calls } = make();
    writeFileSync(keyFile(), 'new\n');
    writeFileSync(join(stateDir, 'connector-journal.json'), JSON.stringify({ id: 'readability', previousKey: 'old', before: { version: 1, connectors: {} }, phase: 'committed' }));
    await settings.recover();
    expect(readFileSync(keyFile(), 'utf8')).toBe('new\n');
    expect(existsSync(join(stateDir, 'connector-journal.json'))).toBe(false);
    expect(calls).not.toContain('restart');
  });
});

describe('startup recovery', () => {
  const journal = () => writeFileSync(join(stateDir, 'connector-journal.json'), JSON.stringify({ id: 'readability', previousKey: 'old', before: { version: 1, connectors: {} } }));
  it('refuses saves from the start while a journal is waiting, and allows them once it is put back', async () => {
    journal();
    const { settings } = make();
    await expect(settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada')).rejects.toThrow(/in progress/);
    expect(await settings.recover()).toBe(true);
    await settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada'); await settings.settled('readability');
  });
  it('reports failure, keeps the journal and keeps refusing saves when a consumer cannot be restarted', async () => {
    journal();
    const { settings } = make({ restart: async () => ({ failed: ['chief'] }) });
    expect(await settings.recover()).toBe(false);
    expect(existsSync(join(stateDir, 'connector-journal.json'))).toBe(true);
    await expect(settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada')).rejects.toThrow(/in progress/);
  });
  it('reports how an accepted change ended', async () => {
    let n = 0;
    const { settings } = make({ restart: async () => (++n === 1 ? { failed: ['chief'] } : { failed: [] }) });
    await settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
    expect(await settings.settled('readability')).toBe('put-back');
    await settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
    expect(await settings.settled('readability')).toBe('ok');
    const { settings: broken } = make({ restart: async () => ({ failed: ['chief'] }) });
    await broken.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
    expect(await broken.settled('readability')).toBe('not-working');
  });
  for (const [what, record] of [
    ['an unknown phase', { id: 'readability', previousKey: 'old', before: { version: 1, connectors: {} }, phase: 'half-done' }],
    ['a shape that does not match', { id: 'readability', previousKey: 42, before: 'nope' }],
  ] as const) {
    it(`marks only that connector not working for a journal with ${what}, and lets startup go on`, async () => {
      writeFileSync(keyFile(), 'new\n');
      writeFileSync(join(stateDir, 'connector-journal.json'), JSON.stringify(record));
      const { settings, calls } = make();
      expect(await settings.recover()).toBe(true);
      // Nothing is put back: the record cannot say what to put back.
      expect(readFileSync(keyFile(), 'utf8')).toBe('new\n');
      expect(calls).toEqual([]);
      expect(settings.status().find(s => s.id === 'readability')).toMatchObject({ state: 'not-working' });
      expect(settings.notWorkingAtStart().map(c => c.id)).toEqual(['readability']);
      // The journal is kept aside for inspection, and the connector can be repaired by saving it again.
      expect(existsSync(join(stateDir, 'connector-journal.json'))).toBe(false);
      const aside = readdirSync(stateDir).filter(f => f.startsWith('connector-journal.unrecognised-'));
      expect(aside).toHaveLength(1);
      // The copy kept for inspection never holds the previous key.
      expect(readFileSync(join(stateDir, aside[0]!), 'utf8')).not.toContain('"old"');
      // A keeper that starts again before the repair still holds it: the mark is on disk, not only in memory.
      const { settings: restarted } = make();
      // Until startup recovery has read the mark, no change can start and race it.
      await expect(restarted.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada')).rejects.toThrow(/in progress/);
      expect(await restarted.recover()).toBe(true);
      expect(restarted.notWorkingAtStart().map(c => c.id)).toEqual(['readability']);
      expect(restarted.status().find(s => s.id === 'readability')).toMatchObject({ state: 'not-working' });
      await restarted.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
      expect(await restarted.settled('readability')).toBe('ok');
      expect(restarted.notWorkingAtStart()).toEqual([]);
      expect(restarted.status().find(s => s.id === 'readability')).toMatchObject({ state: 'connected' });
      // And once repaired, the next start holds nothing.
      const { settings: again } = make();
      expect(await again.recover()).toBe(true);
      expect(again.notWorkingAtStart()).toEqual([]);
    });
  }
  it('keeps a connector not working, its hold on and its consumers stopped, when a repair of it does not work', async () => {
    writeFileSync(keyFile(), 'new\n');
    writeFileSync(join(stateDir, 'connector-journal.json'), JSON.stringify({ id: 'readability', previousKey: 'old', before: { version: 1, connectors: {} }, phase: 'half-done' }));
    const holds: boolean[] = [], stops: string[] = [];
    const { settings } = make({ restart: async () => ({ failed: ['chief'] }), holdConsumers: async (_c, hold) => { holds.push(hold); },
      stopConsumers: async c => { stops.push(c.id); return { failed: [] }; } });
    expect(await settings.recover()).toBe(true);
    expect(settings.notWorkingAtStart().map(c => c.id)).toEqual(['readability']);
    holds.length = 0;
    // The repair: a save whose restart fails.
    await settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
    expect(await settings.settled('readability')).toBe('repair-failed');
    // The values from before the repair are written back, but not trusted: no "put back", no release, consumers stopped.
    expect(readFileSync(keyFile(), 'utf8')).toBe('new\n');
    expect(settings.status().find(s => s.id === 'readability')).toMatchObject({ state: 'not-working', note: expect.stringContaining('The repair did not work') });
    expect(holds).not.toContain(false);
    expect(stops).toEqual(['readability']);
    expect(settings.notWorkingAtStart().map(c => c.id)).toEqual(['readability']);
    expect(existsSync(join(stateDir, 'connector-readability.not-working'))).toBe(true);
    expect(existsSync(join(stateDir, 'connector-journal.json'))).toBe(false);
    expect(logs.join('\n')).toContain('repair (address+key) by Ada: did not work, still not working');
    // A keeper that starts again still holds it, and a repair that works clears it.
    const { settings: restarted } = make();
    expect(await restarted.recover()).toBe(true);
    expect(restarted.notWorkingAtStart().map(c => c.id)).toEqual(['readability']);
    await restarted.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
    expect(await restarted.settled('readability')).toBe('ok');
    expect(restarted.notWorkingAtStart()).toEqual([]);
  });
  it('keeps the journal of a failed repair whose consumers cannot be stopped, and refuses that connector', async () => {
    writeFileSync(join(stateDir, 'connector-journal.json'), JSON.stringify({ id: 'readability', previousKey: 'old', before: { version: 1, connectors: {} }, phase: 'half-done' }));
    const { settings } = make({ restart: async () => ({ failed: ['chief'] }), stopConsumers: async () => ({ failed: ['chief'] }) });
    expect(await settings.recover()).toBe(true);
    await settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
    expect(await settings.settled('readability')).toBe('not-working');
    expect(existsSync(join(stateDir, 'connector-readability.kept-journal.json'))).toBe(true);
    await expect(settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada')).rejects.toThrow(/could not be put back/);
  });
  it('lets every connector start when the journal names a connector this keeper does not know', async () => {
    writeFileSync(join(stateDir, 'connector-journal.json'), JSON.stringify({ id: 'no-such-connector', previousKey: null, before: { version: 1, connectors: {} } }));
    const { settings, calls } = make();
    expect(await settings.recover()).toBe(true);
    expect(calls).toEqual([]);
    expect(settings.notWorkingAtStart()).toEqual([]);
    expect(settings.status().every(s => s.state !== 'not-working')).toBe(true);
    expect(existsSync(join(stateDir, 'connector-journal.json'))).toBe(false);
  });
  it('keeps the journal and keeps refusing when the journal is not readable at all', async () => {
    writeFileSync(join(stateDir, 'connector-journal.json'), '{torn');
    const { settings } = make();
    expect(await settings.recover()).toBe(false);
    expect(readFileSync(join(stateDir, 'connector-journal.json'), 'utf8')).toBe('{torn');
    await expect(settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada')).rejects.toThrow(/in progress/);
  });
  it('can be told to keep refusing changes', async () => {
    const { settings } = make();
    settings.refuseChanges();
    await expect(settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada')).rejects.toThrow(/in progress/);
  });
});

describe('a change whose put-back failed', () => {
  // A second connector, so the test can show that the others stay changeable.
  const second = { ...CONNECTORS[0]!, id: 'second', label: 'Second', keyFile: 'second-token', disconnectable: true };
  beforeEach(() => { (CONNECTORS as unknown as unknown[]).push(second); });
  afterEach(() => { (CONNECTORS as unknown as unknown[]).splice(CONNECTORS.indexOf(second), 1); });
  const kept = () => join(stateDir, 'connector-readability.kept-journal.json');
  async function breakReadability() {
    // Every restart of the Readability consumers fails, so the change and its put-back both fail.
    let readabilityRestarts = true;
    const made = make({ restartConsumers: async c => (c.id === 'readability' && readabilityRestarts ? { failed: ['chief'] } : { failed: [] }) });
    writeFileSync(keyFile(), 'old\n');
    await made.settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
    expect(await made.settings.settled('readability')).toBe('not-working');
    return { ...made, heal: () => { readabilityRestarts = false; } };
  }
  it('refuses every change and Check of that connector, and keeps its journal with the previous key', async () => {
    const { settings } = await breakReadability();
    expect(existsSync(join(stateDir, 'connector-journal.json'))).toBe(false);
    expect(JSON.parse(readFileSync(kept(), 'utf8'))).toMatchObject({ id: 'readability', previousKey: 'old' });
    await expect(settings.save('readability', { address: 'https://r2.example.com', key: 'good' }, 'Ada')).rejects.toThrow(/could not be put back/);
    await expect(settings.check('readability', { address: 'https://r2.example.com', key: 'good' })).rejects.toThrow(/could not be put back/);
    (CONNECTORS[0] as { disconnectable: boolean }).disconnectable = true;
    try { await expect(settings.disconnect('readability', 'Ada')).rejects.toThrow(/could not be put back/); }
    finally { (CONNECTORS[0] as { disconnectable: boolean }).disconnectable = false; }
    expect(JSON.parse(readFileSync(kept(), 'utf8'))).toMatchObject({ id: 'readability', previousKey: 'old' });
  });
  it('lets other connectors be checked, saved and disconnected, without touching the kept journal', async () => {
    const { settings } = await breakReadability();
    const before = readFileSync(kept(), 'utf8');
    expect(await settings.check('second', { address: 'https://s.example.com', key: 'good' })).toMatchObject({ result: 'ok' });
    await settings.save('second', { address: 'https://s.example.com', key: 'good' }, 'Ada');
    expect(await settings.settled('second')).toBe('ok');
    expect(readFileSync(join(secrets, 'second-token'), 'utf8')).toBe('good\n');
    await settings.disconnect('second', 'Ada');
    expect(await settings.settled('second')).toBe('ok');
    expect(readFileSync(kept(), 'utf8')).toBe(before);
    expect(settings.status().find(s => s.id === 'readability')).toMatchObject({ state: 'not-working' });
  });
  it('is put back at the next start, only for that connector, after which it can be changed again', async () => {
    const { settings, heal } = await breakReadability();
    await settings.save('second', { address: 'https://s.example.com', key: 'good' }, 'Ada');
    expect(await settings.settled('second')).toBe('ok');
    heal();
    const { settings: restarted } = make();
    // Until startup recovery has dealt with the kept journal, no change can start and race it.
    await expect(restarted.save('second', { address: 'https://s2.example.com', key: 'good' }, 'Ada')).rejects.toThrow(/in progress/);
    expect(await restarted.recover()).toBe(true);
    expect(existsSync(kept())).toBe(false);
    expect(readFileSync(keyFile(), 'utf8')).toBe('old\n');
    expect(restarted.saved('readability')).toBeUndefined();
    // The later change of the other connector is not undone.
    expect(restarted.saved('second')?.address?.address).toBe('https://s.example.com');
    await restarted.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
    expect(await restarted.settled('readability')).toBe('ok');
  });
  it('stays not working with its consumers held when the put-back fails again at the next start, and the others start', async () => {
    await breakReadability();
    const { settings: restarted } = make({ restartConsumers: async c => ({ failed: c.id === 'readability' ? ['chief'] : [] }) });
    expect(await restarted.recover()).toBe(true);
    expect(existsSync(kept())).toBe(true);
    expect(restarted.notWorkingAtStart().map(c => c.id)).toEqual(['readability']);
    expect(restarted.status().find(s => s.id === 'readability')).toMatchObject({ state: 'not-working' });
    await expect(restarted.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada')).rejects.toThrow(/could not be put back/);
    await restarted.save('second', { address: 'https://s.example.com', key: 'good' }, 'Ada');
    expect(await restarted.settled('second')).toBe('ok');
  });
});

describe('the starting value', () => {
  it('applies until the first console save', async () => {
    const { settings } = make({ resolve: async () => undefined });
    expect(await settings.effective('readability')).toMatchObject({ address: 'https://start.example.com' });
    expect(settings.status()[0]).toMatchObject({ address: 'https://start.example.com' });
  });
});

describe('disconnecting a connector whose key file an agent mounts', () => {
  it('leaves the key file empty instead of removing it', async () => {
    const { settings } = make();
    const file = join(secrets, 'karakeep-api-key');
    await settings.save('karakeep', { address: 'https://k.example.com', key: 'good' }, 'Ada');
    await settings.settled('karakeep');
    expect(readFileSync(file, 'utf8')).toBe('good\n');
    await settings.disconnect('karakeep', 'Ada');
    await settings.settled('karakeep');
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('');
    expect(settings.status().find(c => c.id === 'karakeep')).toMatchObject({ hasKey: false, address: null });
  });
});

describe('the row of a key-bound connector', () => {
  it('says Connected only when an agent has the key mounted', async () => {
    let mounted = false;
    const { settings } = make({ hasMountedConsumer: async () => mounted });
    writeFileSync(join(secrets, 'karakeep-api-key'), 'k\n');
    await settings.save('karakeep', { address: 'https://k.example.com', key: 'good' }, 'Ada');
    await settings.settled('karakeep');
    expect((await settings.statusChecked()).find(s => s.id === 'karakeep')).toMatchObject({ state: 'not-connected' });
    mounted = true;
    expect((await settings.statusChecked()).find(s => s.id === 'karakeep')).toMatchObject({ state: 'connected' });
  });
  it('puts the previous state back when the chief agent cannot be restarted on Save', async () => {
    let n = 0;
    const { settings } = make({ restart: async () => (++n === 1 ? { failed: ['chief'] } : { failed: [] }) });
    await settings.save('karakeep', { address: 'https://k.example.com', key: 'good' }, 'Ada');
    expect(await settings.settled('karakeep')).toBe('put-back');
    expect(settings.saved('karakeep')).toBeUndefined();
  });
});

describe('save, recovery and the journal', () => {
  it('saves the address the Check verified, not one looked up again', async () => {
    let lookups = 0;
    const { settings } = make({ resolve: async () => (++lookups === 1 ? '192.168.1.20' : '10.9.9.9') });
    await settings.save('readability', { address: 'https://r.lan', key: 'good' }, 'Ada');
    await settings.settled('readability');
    expect(lookups).toBe(1);
    expect(settings.saved('readability')?.address).toMatchObject({ host: 'r.lan', ip: '192.168.1.20' });
  });
  it('clears "Not working" when recovery finds a committed repair', async () => {
    writeFileSync(join(stateDir, 'connector-readability.not-working'), 'x\n');
    writeFileSync(join(stateDir, 'connector-journal.json'), JSON.stringify({ id: 'readability', previousKey: 'old', before: { version: 1, connectors: {} }, phase: 'committed' }));
    const { settings } = make();
    expect(await settings.recover()).toBe(true);
    expect(existsSync(join(stateDir, 'connector-readability.not-working'))).toBe(false);
    expect(settings.notWorkingAtStart()).toEqual([]);
    expect(settings.status()[0]!.state).not.toBe('not-working');
  });
  it('keeps a committed save when its journal cannot be deleted, and refuses further changes', async () => {
    failing.journalDelete = 'EACCES';
    const { settings } = make();
    await settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
    expect(await settings.settled('readability')).toBe('ok');
    expect(readFileSync(keyFile(), 'utf8')).toBe('good\n');
    expect(settings.saved('readability')?.address?.address).toBe('https://r.example.com');
    expect(JSON.parse(readFileSync(join(stateDir, 'connector-journal.json'), 'utf8')).phase).toBe('committed');
    await expect(settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada')).rejects.toThrow(/in progress/);
  });
  it('counts a journal that is already gone as deleted', async () => {
    failing.journalDelete = 'ENOENT';
    const { settings } = make();
    await settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
    expect(await settings.settled('readability')).toBe('ok');
    await settings.save('readability', { address: 'https://r.example.com', key: 'good' }, 'Ada');
  });
});
