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
