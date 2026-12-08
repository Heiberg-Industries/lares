import { describe, expect, it } from 'vitest';
import { outsideBindingRefusal, shortenCallResult, OUTSIDE_SHORTENED_NOTE_PREFIX } from '../lib/outside-custody.js';

const capture = (over: { hash?: string; rev?: number; url?: string; scope?: 'read' | 'write-with-confirm'; allow?: string[]; read?: string[]; name?: string; agent?: string; owner?: string } = {}) => ({
  version: 1 as const,
  actor: { memberId: 'member-1', organisationId: 'org', role: 'owner' as never },
  agent: { name: over.agent ?? 'worker', ownerMemberId: over.owner ?? 'member-1', accessRevision: over.rev ?? 1, definitionHash: over.hash ?? 'a'.repeat(64) },
  ownerPolicy: { kind: 'unrestricted' as const },
  outside: { scope: over.scope ?? 'read', autonomy: 'gated' as const,
    connection: { name: over.name ?? 'tools', url: over.url ?? 'https://example.test/mcp', auth: 'bearer' as const, allow: over.allow ?? ['a', 'b'], read: over.read ?? ['a'] } },
  grant: { kind: 'owner' as const, validUntil: null },
});

describe('outsideBindingRefusal', () => {
  const stored = capture();
  it('ignores the definition hash, access revision, allow list and read list', () => {
    expect(outsideBindingRefusal(stored, capture({ hash: 'b'.repeat(64), rev: 9, allow: ['a'], read: [] }))).toBeNull();
  });
  it('accepts a narrower scope but refuses a widened one', () => {
    expect(outsideBindingRefusal(capture({ scope: 'write-with-confirm' }), capture({ scope: 'read' }))).toBeNull();
    expect(outsideBindingRefusal(stored, capture({ scope: 'write-with-confirm' }))).toBe('binding.scope');
  });
  it('refuses a changed address, connection, agent or owner with a named code', () => {
    expect(outsideBindingRefusal(stored, capture({ url: 'https://other.test/mcp' }))).toBe('binding.address');
    expect(outsideBindingRefusal(stored, capture({ name: 'other' }))).toBe('binding.connection');
    expect(outsideBindingRefusal(stored, capture({ agent: 'other' }))).toBe('binding.agent');
    expect(outsideBindingRefusal(stored, capture({ owner: 'member-2' }))).toBe('binding.owner');
  });
});

describe('shortenCallResult', () => {
  it('leaves a small answer alone', () => {
    const r = { content: [{ type: 'text', text: 'hi' }] };
    expect(shortenCallResult(r)).toEqual(r);
  });
  it('cuts a 200 KB answer to 64 KB or less and says so', () => {
    const r = { content: [{ type: 'text', text: 'x'.repeat(200 * 1024) }] };
    const out = shortenCallResult(r);
    expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(65536);
    const last = (out.content as { text: string }[]).at(-1)!;
    expect(last.text.startsWith(OUTSIDE_SHORTENED_NOTE_PREFIX)).toBe(true);
    expect(last.text).toMatch(/bytes were left out/);
  });
  it('keeps an answer full of escaped characters within 64 KB once serialized', () => {
    const r = { content: [{ type: 'text', text: '\n'.repeat(100000), extra: 'kept' }] };
    const out = shortenCallResult(r);
    expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(65536);
  });
});
