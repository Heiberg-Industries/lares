import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TwentyTracksHome } from '../../../packages/crm/src/twenty/tracks.js';
import { tracksApprovalAdapter, crmTracksApprovalAdapter } from '../lib/tracks-approval.js';
import { runApprovedCrmTrackOnce } from '../lib/approvals.js';

// A stand-in for a second CRM: connectedCrm() answers with it while `otherCrm` is set, and with the
// real adapter otherwise, so the gate under test sees a CRM that is not Twenty.
const crmSwitch = vi.hoisted(() => ({ otherCrm: null as unknown }));
vi.mock('@lares/crm', async (importOriginal) => {
  const real = await importOriginal<typeof import('@lares/crm')>();
  return { ...real, connectedCrm: () => (crmSwitch.otherCrm ?? real.connectedCrm()) as ReturnType<typeof real.connectedCrm> };
});

const context = { session: { turn: { id: 'turn-1', sequence: 1 } } } as never;
const track = { id: 'sales', name: 'Sales', purpose: 'Qualified work', steps: ['Open', 'Qualified', 'Won'], closingSteps: ['Won'] };

const memberRow = { id: 'member-1', display_name: 'Owner', org_id: 'org', org_role: 'owner', status: 'active', primary_email: null, automation_mode: 'draft-and-ask' };
const ownerDb = { query: async () => ({ rows: [memberRow] }) } as never;

describe('exact CRM Tracks approval binding', () => {
  beforeEach(() => { vi.stubEnv('AGENT_OWNER_USER_ID', 'member-1'); });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it('reads nothing from the CRM for anyone but the designated owner still in the owner role', async () => {
    const listTracks = vi.spyOn(TwentyTracksHome.prototype, 'listTracks').mockResolvedValue([track]);
    const input = { home: 'crm', trackId: 'sales', who: { personId: 'person-1' }, step: 'Open', note: 'n', sourceSignal: 's' };
    await expect(crmTracksApprovalAdapter.readTarget(ownerDb, input, 'member-2', 'track_add_item', context)).rejects.toThrow('unavailable');
    const demoted = { query: async () => ({ rows: [{ ...memberRow, org_role: 'member' }] }) } as never;
    await expect(crmTracksApprovalAdapter.readTarget(demoted, input, 'member-1', 'track_add_item', context)).rejects.toThrow('unavailable');
    const removed = { query: async () => ({ rows: [] }) } as never;
    await expect(crmTracksApprovalAdapter.readTarget(removed, input, 'member-1', 'track_add_item', context)).rejects.toThrow('unavailable');
    vi.stubEnv('AGENT_OWNER_USER_ID', '');
    await expect(crmTracksApprovalAdapter.readTarget(ownerDb, input, 'member-1', 'track_add_item', context)).rejects.toThrow('unavailable');
    expect(listTracks).not.toHaveBeenCalled();
  });

  it('gives a CRM that is not Twenty the same gate: owner only, the same home, the same exact target', async () => {
    const listTracks = vi.fn(async () => [track]);
    crmSwitch.otherCrm = { tracks: () => ({ listTracks, listItems: async () => [] }) };
    try {
      const input = { home: 'crm', trackId: 'sales', who: { personId: 'person-1' }, step: 'Open', note: 'n', sourceSignal: 's' };
      await expect(crmTracksApprovalAdapter.readTarget(ownerDb, input, 'member-2', 'track_add_item', context)).rejects.toThrow('unavailable');
      expect(listTracks).not.toHaveBeenCalled();
      const target = await crmTracksApprovalAdapter.readTarget(ownerDb, input, 'member-1', 'track_add_item', context);
      expect(target.id).toBe('crm:sales');
      expect(listTracks).toHaveBeenCalledTimes(1);
      await expect(crmTracksApprovalAdapter.readTarget(ownerDb, { ...input, home: 'twenty' }, 'member-1', 'track_add_item', context)).rejects.toThrow('unavailable');
    } finally { crmSwitch.otherCrm = null; }
  });

  it('makes no card for a pipeline without a chosen won and lost stage', async () => {
    const note = 'The pipeline "Sales" has no won and lost stage chosen.';
    vi.spyOn(TwentyTracksHome.prototype, 'listTracks').mockResolvedValue([{ ...track, closingSteps: [], note }]);
    await expect(crmTracksApprovalAdapter.readTarget(ownerDb, {
      home: 'crm', trackId: 'sales', who: { personId: 'person-1' }, step: 'Open', note: 'n', sourceSignal: 's',
    }, 'member-1', 'track_add_item', context)).rejects.toThrow(note);
    await expect(crmTracksApprovalAdapter.readTarget(ownerDb, {
      home: 'crm', trackId: 'sales', itemId: 'deal-1', step: 'Open', note: 'n', sourceSignal: 's',
    }, 'member-1', 'track_move_item', context)).rejects.toThrow(note);
  });

  it('rejects a Vault home and refuses a step removed from current metadata', async () => {
    vi.spyOn(TwentyTracksHome.prototype, 'listTracks').mockResolvedValue([track]);
    await expect(crmTracksApprovalAdapter.readTarget(ownerDb, {
      home: 'vault:shared-area', trackId: 'sales', who: { personId: 'person-1' }, step: 'Open', note: 'n', sourceSignal: 's',
    }, 'member-1', 'track_add_item', context)).rejects.toThrow('Exact CRM track target is unavailable');
    await expect(crmTracksApprovalAdapter.readTarget(ownerDb, {
      home: 'crm', trackId: 'sales', who: { personId: 'person-1' }, step: 'Stale', note: 'n', sourceSignal: 's',
    }, 'member-1', 'track_add_item', context)).rejects.toThrow('Exact CRM track target is unavailable');
  });

  it('binds exact input and current metadata so changed payload or stale track data cannot reuse approval', async () => {
    const listTracks = vi.spyOn(TwentyTracksHome.prototype, 'listTracks').mockResolvedValue([track]);
    const input = { home: 'crm', trackId: 'sales', who: { personId: 'person-1' }, step: 'Open', note: 'n', sourceSignal: 's' };
    const original = await crmTracksApprovalAdapter.readTarget(ownerDb, input, 'member-1', 'track_add_item', context);
    const changedPayload = await crmTracksApprovalAdapter.readTarget(ownerDb, { ...input, step: 'Qualified' }, 'member-1', 'track_add_item', context);
    expect(changedPayload.fingerprint).not.toBe(original.fingerprint);
    listTracks.mockResolvedValue([{ ...track, purpose: 'Different current purpose' }]);
    const changedMetadata = await crmTracksApprovalAdapter.readTarget(ownerDb, input, 'member-1', 'track_add_item', context);
    expect(changedMetadata.fingerprint).not.toBe(original.fingerprint);
    await expect(crmTracksApprovalAdapter.readTarget(ownerDb, input, 'member-1', 'track_add_item', context, original))
      .rejects.toThrow('Exact CRM track target changed');
  });

  it('binds an existing item to its exact home, track and current item metadata', async () => {
    vi.spyOn(TwentyTracksHome.prototype, 'listTracks').mockResolvedValue([track]);
    vi.spyOn(TwentyTracksHome.prototype, 'listItems').mockResolvedValue([{
      id: 'item-1', trackId: 'sales', who: { personId: 'person-1' }, step: 'Open', since: '2026-10-26', note: 'background', sourceSignal: 's',
    }]);
    const input = { home: 'crm', trackId: 'sales', itemId: 'item-1', step: 'Qualified', note: 'n', sourceSignal: 's' };
    const target = await crmTracksApprovalAdapter.readTarget(ownerDb, input, 'member-1', 'track_move_item', context);
    expect(target.id).toBe('crm:sales:item-1');
    await expect(crmTracksApprovalAdapter.readTarget(ownerDb, { ...input, trackId: 'other' }, 'member-1', 'track_move_item', context, target))
      .rejects.toThrow('Exact CRM track target is unavailable');
  });

  it('accepts current provider track IDs with uppercase and underscore characters', async () => {
    const current = { ...track, id: 'Legacy_Sales_2024' };
    vi.spyOn(TwentyTracksHome.prototype, 'listTracks').mockResolvedValue([current]);
    const input = { home: 'crm', trackId: current.id, who: { personId: 'person-1' }, step: 'Open', note: 'n', sourceSignal: 's' };
    const target = await crmTracksApprovalAdapter.readTarget(ownerDb, input, 'member-1', 'track_add_item', context);
    expect(target.id).toBe('crm:Legacy_Sales_2024');
  });

  it('claims an exact CRM approval once before calling the provider, even under replay races', async () => {
    let used = false, writes = 0;
    const db = { async query(sql: string, values: unknown[]) {
      expect(sql).toContain("used_at IS NULL");
      expect(values).toEqual(['request-1', 'call-1', 'track_add_item', 'hash-1', 'member-1', 'session-1', 'chief-of-staff']);
      if (used) return { rows: [] };
      used = true;
      return { rows: [{ request_id: 'request-1' }] };
    } } as never;
    const approved = { callId: 'call-1', toolName: 'track_add_item', payloadHash: 'hash-1',
      authority: { origin: 'approval-resume', requestId: 'request-1', actingMemberId: 'member-1', sessionId: 'session-1', agentId: 'chief-of-staff' } } as never;
    const run = () => runApprovedCrmTrackOnce(approved, async () => { writes += 1; return 'sent'; }, db);
    const results = await Promise.allSettled([run(), run()]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(writes).toBe(1);
    await expect(run()).rejects.toThrow('already used');
    expect(writes).toBe(1);
  });

  it('refuses a sequential reuse of a previously claimed approval before another provider call', async () => {
    let used = false, writes = 0;
    const db = { async query() { if (used) return { rows: [] }; used = true; return { rows: [{ request_id: 'request-1' }] }; } } as never;
    const approved = { callId: 'call-1', toolName: 'track_move_item', payloadHash: 'hash-1',
      authority: { origin: 'approval-resume', requestId: 'request-1', actingMemberId: 'member-1', sessionId: 'session-1', agentId: 'chief-of-staff' } } as never;
    const run = () => runApprovedCrmTrackOnce(approved, async () => { writes += 1; return 'sent'; }, db);
    await expect(run()).resolves.toBe('sent');
    await expect(run()).rejects.toThrow('already used');
    expect(writes).toBe(1);
  });
});

describe('exact Vault Tracks approval answers', () => {
  const input = { trackId: 'follow-up', name: 'Follow up', purpose: 'Open work', steps: ['Open', 'Done'], closingSteps: ['Done'] };
  const reserved = { kind: 'track-create' as const, id: 'tracks/follow-up/track.md', ownerMemberId: 'member-1', fingerprint: 'a'.repeat(64), approvedOrigin: 'agent' as const };
  // An approval answer is never a human turn with a Vault capability, so any read would refuse.
  const answer = { session: { id: 'session-1', turn: { id: '', sequence: 2 }, auth: {
    current: { authenticator: 'lares-console', attributes: { lares_member_id: 'member-1', lares_admission_nonce: 'a'.repeat(43), lares_purpose: 'resolver' } } } } } as never;

  it('checks the reserved target without reading the Vault', async () => {
    await expect(tracksApprovalAdapter.readTarget({} as never, input, 'member-1', 'track_create', answer, reserved)).resolves.toEqual(reserved);
  });
  it('refuses another member, another track and a first reservation from an answer', async () => {
    await expect(tracksApprovalAdapter.readTarget({} as never, input, 'member-2', 'track_create', answer, reserved)).rejects.toThrow('Exact Tracks target changed');
    await expect(tracksApprovalAdapter.readTarget({} as never, { ...input, trackId: 'another' }, 'member-1', 'track_create', answer, reserved)).rejects.toThrow('Exact Tracks target changed');
    await expect(tracksApprovalAdapter.readTarget({} as never, input, 'member-1', 'track_create', answer)).rejects.toThrow('Track access');
  });
});
