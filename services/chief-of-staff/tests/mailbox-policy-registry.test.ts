/** When the agent registry's tool list is written again: the start-up write that failed is owed, not forgotten. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

let policy: typeof import('../lib/mailbox-policy.js');
beforeEach(async () => { vi.resetModules(); policy = await import('../lib/mailbox-policy.js'); });

describe('the start-up registration of the mailbox policy', () => {
  it('asks for nothing before any registration was tried', () => {
    expect(policy.registryNeedsRefresh('drafts-only')).toBe(false);
  });

  it('is tried again at the next catalogue resolution when the first write fails, and settles once one holds', async () => {
    const register = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    // The start-up write fails (registerAgent caught a database error and returned false).
    expect(await policy.registerAtBoot('drafts-only', register)).toBe(false);
    // The policy was not noted: the next catalogue resolution sees the registry is owed, even for the same policy.
    expect(policy.registryNeedsRefresh('drafts-only')).toBe(true);
    // That resolution's write holds; the catalogue notes the policy only then (agent/tools/catalogue.ts).
    if (await register()) policy.noteRegisteredPolicy('drafts-only');
    expect(policy.registryNeedsRefresh('drafts-only')).toBe(false);
    expect(register).toHaveBeenCalledTimes(2);
  });

  it('treats a registration that throws like one that failed', async () => {
    expect(await policy.registerAtBoot('drafts-only', async () => { throw new Error('database unavailable'); })).toBe(false);
    expect(policy.registryNeedsRefresh('drafts-only')).toBe(true);
  });

  it('notes the policy when the start-up write holds, and asks again only when the policy changes', async () => {
    expect(await policy.registerAtBoot('drafts-only', async () => true)).toBe(true);
    expect(policy.registryNeedsRefresh('drafts-only')).toBe(false);
    expect(policy.registryNeedsRefresh('send-allowed')).toBe(true);
  });
});

describe('registry writes run one at a time', () => {
  it('ends with the registry saying off when the switch goes on, then off, while the first write is running', async () => {
    await policy.registerAtBoot('drafts-only', async () => true);
    let current: 'drafts-only' | 'send-allowed' = 'send-allowed';
    const stored: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let running = 0, overlap = false;
    const write = async (p: 'drafts-only' | 'send-allowed') => {
      running += 1; overlap ||= running > 1;
      if (stored.length === 0) await gate;
      stored.push(p);
      running -= 1;
      return true;
    };
    const read = async () => current;
    // On: the first write starts and waits.
    expect(policy.registryNeedsRefresh('send-allowed')).toBe(true);
    const first = policy.queueRegistryWrite('send-allowed', read, write);
    // Off, while it still runs: a second write is owed.
    current = 'drafts-only';
    expect(policy.registryNeedsRefresh('drafts-only')).toBe(true);
    const second = policy.queueRegistryWrite('drafts-only', read, write);
    release();
    await Promise.all([first, second]);
    expect(overlap).toBe(false);
    expect(stored.at(-1)).toBe('drafts-only');
    expect(policy.registryNeedsRefresh('drafts-only')).toBe(false);
  });

  it('retries a failed queued write at the next resolution', async () => {
    await policy.registerAtBoot('drafts-only', async () => true);
    expect(await policy.queueRegistryWrite('send-allowed', async () => 'send-allowed', async () => false)).toBe(false);
    expect(policy.registryNeedsRefresh('send-allowed')).toBe(true);
  });
});
