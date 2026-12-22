import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetActions, runAction, type AuditRecord } from '../lib/actions.js';
import { HelperUnreachableError, type HelperAnswer, type HelperRequest } from '../lib/helper-connectors.js';
import { ModelChanges, registerModelChangeActions } from '../lib/model-change-actions.js';

const token = 'A'.repeat(43);
const OWNER = { id: 'owner-1', display_name: 'Ada', org_role: 'owner' };
const PRICES = { input: '3', output: '15', cacheRead: '0.3', cacheWrite: '3.75' };
const CHANGES = [{ job: 'utility', from: 'anthropic/old', to: 'anthropic/new', pricing: 'typed', prices: PRICES }];

/** A pool that answers the three queries the module asks, from an in-memory trail. */
function trail(member: typeof OWNER | undefined) {
  const rows: AuditRecord[] = [];
  const pool = { query: async (sql: string, values: unknown[]) => {
    if (sql.includes('member_sessions')) return { rows: member ? [member] : [] };
    if (sql.includes("input->>'accepted'=$2")) return { rows: rows.filter(r => r.action === values[0] && (r.input as { accepted?: string }).accepted === values[1]) };
    if (sql.includes('NOT EXISTS')) return { rows: rows.filter(r => r.action === values[0] && ['pending', 'ok'].includes(r.outcome)
      && !rows.some(x => x.action === values[1] && (x.input as { accepted?: string }).accepted === r.operationId)).map(r => ({ request: r.operationId })) };
    if (sql.includes('SELECT actor')) return { rows: rows.filter(r => r.operationId === values[0] && r.action === values[1] && ['pending', 'ok'].includes(r.outcome)) };
    throw new Error(`unexpected query ${sql}`);
  } };
  const audit = async (r: AuditRecord) => {
    const open = r.operationId ? rows.find(x => x.operationId === r.operationId) : undefined;
    if (open && r.outcome !== 'pending') Object.assign(open, { outcome: r.outcome, detail: r.detail }); else rows.push({ ...r });
  };
  return { rows, pool, audit };
}

function rig(options: { member?: typeof OWNER; helper?: (request: HelperRequest) => HelperAnswer | Promise<HelperAnswer> } = {}) {
  resetActions();
  const { rows, pool, audit } = trail('member' in options ? options.member : OWNER);
  const seen: HelperRequest[] = [];
  const helper = options.helper ?? (request => request.input.models
    ? { ok: true, result: { state: 'running' } }
    : { ok: true, result: { state: 'done', message: 'The models are changed.', changes: CHANGES } });
  const changes = new ModelChanges({ pool: pool as never, audit, pollMs: 1, watchMs: 2_000, reachMs: 5,
    transport: async request => { seen.push(request); return helper(request); } });
  registerModelChangeActions(changes, { pool: pool as never, designatedOwnerId: 'owner-1' });
  return { rows, seen, changes, ctx: { actor: 'owner@example.com', audit } };
}
const settled = async (rows: AuditRecord[]) => {
  for (let i = 0; i < 200 && !rows.some(r => r.action === 'models.change.result'); i++) await new Promise(r => setTimeout(r, 5));
};

beforeEach(() => resetActions());

describe('changing a job\'s model through the host helper', () => {
  it('asks the helper with typed prices and Not counted, under the trail row\'s own id', async () => {
    const { seen, rows, ctx } = rig();
    const answer = await runAction('models.change', { sessionToken: token, models: { utility: 'anthropic/new', gate: 'anthropic/other' },
      prices: { utility: PRICES }, notCounted: ['gate'] }, ctx) as { request: string; state: string };
    expect(answer.state).toBe('running');
    expect(seen[0]).toEqual({ id: answer.request, action: 'models.set',
      input: { models: { utility: 'anthropic/new', gate: 'anthropic/other' }, prices: { utility: PRICES }, notCounted: ['gate'] } });
    const accepted = rows.find(r => r.action === 'models.change')!;
    expect(accepted.operationId).toBe(answer.request);
    expect(accepted).toMatchObject({ actor: 'owner@example.com', outcome: 'ok' });
    expect(accepted.input).toMatchObject({ prices: { utility: PRICES }, notCounted: ['gate'] });
    expect(JSON.stringify(accepted.input)).not.toContain(token);
  });

  it('records how it ended once: who, which job, from which model to which, and the typed prices', async () => {
    const { rows, ctx, changes } = rig();
    const { request } = await runAction('models.change', { sessionToken: token, models: { utility: 'anthropic/new' }, prices: { utility: PRICES } }, ctx) as { request: string };
    await settled(rows);
    await changes.settle(request);
    const results = rows.filter(r => r.action === 'models.change.result');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ actor: 'owner@example.com', outcome: 'ok', detail: 'The models are changed.',
      input: { accepted: request, changes: CHANGES } });
  });

  it('passes the helper\'s plain refusal on and starts nothing', async () => {
    const reason = 'A job is either given prices or not counted, not both: utility. Nothing was changed.';
    const { rows, ctx } = rig({ helper: () => ({ ok: false, error: reason }) });
    await expect(runAction('models.change', { sessionToken: token, models: { utility: 'anthropic/new' }, prices: { utility: PRICES },
      notCounted: ['utility'] }, ctx)).rejects.toThrow(reason);
    expect(rows.find(r => r.action === 'models.change')).toMatchObject({ outcome: 'refused', detail: reason });
    expect(rows.some(r => r.action === 'models.change.result')).toBe(false);
  });

  it('lets only the designated owner change a model or ask about one', async () => {
    const { seen, ctx } = rig({ member: { id: 'admin-1', display_name: 'Admin', org_role: 'member' } });
    await expect(runAction('models.change', { sessionToken: token, models: { utility: 'anthropic/new' } }, ctx)).rejects.toThrow(/owner/);
    await expect(runAction('models.change.status', { sessionToken: token, request: crypto.randomUUID() }, ctx)).rejects.toThrow(/owner/);
    const nobody = rig({ member: undefined });
    await expect(runAction('models.change', { sessionToken: token, models: { utility: 'anthropic/new' } }, nobody.ctx)).rejects.toThrow(/owner/);
    expect(seen).toHaveLength(0);
    expect(nobody.seen).toHaveLength(0);
  });

  it('says plainly when the helper cannot be reached', async () => {
    const { ctx, rows } = rig({ helper: () => { throw new HelperUnreachableError(false); } });
    await expect(runAction('models.change', { sessionToken: token, models: { utility: 'anthropic/new' } }, ctx)).rejects.toThrow(/host-helper enable/);
    expect(rows.find(r => r.action === 'models.change')).toMatchObject({ outcome: 'refused' });
  });

  it('keeps a change whose answer was lost open, and records how it ended once the helper answers', async () => {
    let calls = 0;
    const { rows, ctx } = rig({ helper: request => {
      // The helper takes the change, but every answer to the change request itself is lost.
      if (request.input.models) { calls++; throw new HelperUnreachableError(true); }
      return { ok: true, result: { state: 'done', message: 'The models are changed.', changes: CHANGES } };
    } });
    const answer = await runAction('models.change', { sessionToken: token, models: { utility: 'anthropic/new' } }, ctx) as { request: string; state: string; message: string };
    expect(calls).toBeGreaterThan(0);
    expect(answer.state).toBe('unknown');
    expect(answer.message).toMatch(/not known yet/);
    expect(answer.message).not.toMatch(/was not started/);
    expect(rows.find(r => r.action === 'models.change')).toMatchObject({ outcome: 'ok' });
    await settled(rows);
    expect(rows.find(r => r.action === 'models.change.result')).toMatchObject({ outcome: 'ok', input: { accepted: answer.request, changes: CHANGES } });
    const status = await runAction('models.change.status', { sessionToken: token, request: answer.request }, ctx);
    expect(status).toMatchObject({ request: answer.request, state: 'done' });
  });

  it('treats a failure it cannot place as a change that may have been taken', async () => {
    const { rows, ctx } = rig({ helper: request => { if (request.input.models) throw new Error('boom'); return { ok: true, result: { state: 'running' } }; } });
    const answer = await runAction('models.change', { sessionToken: token, models: { utility: 'anthropic/new' } }, ctx) as { state: string };
    expect(answer.state).toBe('unknown');
    expect(rows.find(r => r.action === 'models.change')).not.toMatchObject({ outcome: 'refused' });
  });

  it('answers a status question only about a change that was made, and never sends models with it', async () => {
    const { seen, ctx } = rig();
    await expect(runAction('models.change.status', { sessionToken: token, request: crypto.randomUUID() }, ctx)).rejects.toThrow('no such model change');
    const { request } = await runAction('models.change', { sessionToken: token, models: { utility: 'anthropic/new' } }, ctx) as { request: string };
    const status = await runAction('models.change.status', { sessionToken: token, request }, ctx);
    expect(status).toMatchObject({ request, state: 'done', changes: CHANGES });
    expect(seen.filter(r => r.id === request && !r.input.models).every(r => Object.keys(r.input).length === 0)).toBe(true);
  });

  it('after a restart, settles the changes an earlier keeper accepted', async () => {
    const first = rig({ helper: request => request.input.models ? { ok: true, result: { state: 'running' } } : { ok: true, result: { state: 'running' } } });
    const { request } = await runAction('models.change', { sessionToken: token, models: { gate: 'anthropic/new' }, notCounted: ['gate'] }, first.ctx) as { request: string };
    // A new keeper with the same trail.
    const notCounted = [{ job: 'gate', from: 'anthropic/old', to: 'anthropic/new', pricing: 'not-counted' }];
    const again = new ModelChanges({ pool: { query: async (sql: string, values: unknown[]) => {
      if (sql.includes('NOT EXISTS')) return { rows: [{ request }] };
      if (sql.includes("input->>'accepted'=$2")) return { rows: first.rows.filter(r => r.action === 'models.change.result') };
      return { rows: first.rows.filter(r => r.operationId === values[0]) };
    } } as never, audit: async r => { first.rows.push(r); }, pollMs: 1, watchMs: 2_000,
    transport: async () => ({ ok: true, result: { state: 'failed', message: 'The models were not changed: x. Everything is put back as it was.', changes: notCounted } }) });
    await again.resume();
    await settled(first.rows);
    expect(first.rows.find(r => r.action === 'models.change.result')).toMatchObject({ outcome: 'failed', input: { accepted: request, changes: notCounted } });
  });

  it('drops anything in the helper\'s change record that is not a change record', async () => {
    const { changes } = rig({ helper: () => ({ ok: true, result: { state: 'done', message: 'ok', changes: [{ job: 'utility', key: 'sk-secret' }] } }) });
    const answer = await changes.ask(crypto.randomUUID());
    expect(answer).not.toHaveProperty('changes');
    expect(JSON.stringify(answer)).not.toContain('sk-secret');
  });

  it('refuses input that is not the shape of a model change', async () => {
    const { seen, ctx } = rig();
    for (const input of [{ sessionToken: token }, { sessionToken: token, models: { utility: 5 } }, { sessionToken: token, models: {}, key: 'x' },
      { sessionToken: token, models: { utility: 'a/b' }, prices: { utility: { input: 3 } } }])
      await expect(runAction('models.change', input, ctx)).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });
});

describe('listing the vendors\' chat models through the host helper', () => {
  const VENDORS = [
    { vendor: 'anthropic', name: 'Anthropic', main: true, key: 'saved', models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }] },
    { vendor: 'openai', name: 'OpenAI', key: 'saved', models: [{ id: 'gpt-5.2' }, { id: 'o4-mini' }] },
    { vendor: 'mistral', name: 'Mistral', key: 'saved', unavailable: 'the vendor did not answer in time' },
  ];
  const listed = (vendors: unknown = VENDORS) => (request: HelperRequest): HelperAnswer =>
    request.action === 'vendor-models.list' ? { ok: true, result: { state: 'done', vendors } as never } : { ok: false, error: 'unexpected' };

  it('asks the helper with nothing but the question and passes its answer on unchanged', async () => {
    const { seen, rows, ctx } = rig({ helper: listed() });
    const answer = await runAction('models.vendors', { sessionToken: token }, ctx);
    expect(answer).toEqual({ vendors: VENDORS });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ action: 'vendor-models.list', input: {} });
    expect(rows.find(r => r.action === 'models.vendors')).toMatchObject({ outcome: 'ok', detail: 'vendor model lists read' });
  });

  it('reports every vendor with no key as no key', async () => {
    const none = [{ vendor: 'anthropic', name: 'Anthropic', key: 'none' }, { vendor: 'openai', name: 'OpenAI', key: 'none' }, { vendor: 'mistral', name: 'Mistral', key: 'none' }];
    const { ctx } = rig({ helper: listed(none) });
    expect(await runAction('models.vendors', { sessionToken: token }, ctx)).toEqual({ vendors: none });
  });

  it('lets only the designated owner ask, with the same refusal as a model change', async () => {
    const member = rig({ member: { id: 'admin-1', display_name: 'Admin', org_role: 'member' }, helper: listed() });
    await expect(runAction('models.vendors', { sessionToken: token }, member.ctx)).rejects.toThrow('Only the designated owner can change a job\'s model.');
    const nobody = rig({ member: undefined, helper: listed() });
    await expect(runAction('models.vendors', { sessionToken: token }, nobody.ctx)).rejects.toThrow('Only the designated owner can change a job\'s model.');
    expect(member.seen).toHaveLength(0);
    expect(nobody.seen).toHaveLength(0);
  });

  it('refuses an answer that is not the list shape whole, so no key text it carried reaches the console, the trail or the log', async () => {
    const key = 'sk-test-LEAKED-KEY-24680';
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation(line => { lines.push(String(line)); });
    const error = vi.spyOn(console, 'error').mockImplementation(line => { lines.push(String(line)); });
    try {
      for (const vendors of [[{ ...VENDORS[0], key }], [{ ...VENDORS[0], apiKey: key }], [{ ...VENDORS[2], models: [{ id: 'x' }] }],
        [{ ...VENDORS[0], vendor: 'elsewhere' }], [...VENDORS, VENDORS[0]], 'nope']) {
        const { rows, ctx } = rig({ helper: listed(vendors) });
        const failure = await runAction('models.vendors', { sessionToken: token }, ctx).then(() => undefined, (e: Error) => e);
        expect(failure?.message).toMatch(/could not be read/);
        expect(JSON.stringify(rows) + failure?.message + lines.join('\n')).not.toContain(key);
      }
    } finally { log.mockRestore(); error.mockRestore(); }
  });

  it('says plainly when the helper cannot be reached, and passes on its refusal', async () => {
    const away = rig({ helper: () => { throw new HelperUnreachableError(false); } });
    await expect(runAction('models.vendors', { sessionToken: token }, away.ctx)).rejects.toThrow(/host-helper enable/);
    const refused = rig({ helper: () => ({ ok: false, error: 'installation.env could not be read, so the vendors\' models were not listed.' }) });
    await expect(runAction('models.vendors', { sessionToken: token }, refused.ctx)).rejects.toThrow(/were not listed/);
  });

  it('uses the list transport when one is given', async () => {
    resetActions();
    const { pool, audit } = trail(OWNER);
    const used: string[] = [];
    const changes = new ModelChanges({ pool: pool as never, audit,
      transport: async () => { used.push('change'); return { ok: false }; },
      listTransport: async request => { used.push('list'); return listed()(request); } });
    registerModelChangeActions(changes, { pool: pool as never, designatedOwnerId: 'owner-1' });
    await runAction('models.vendors', { sessionToken: token }, { actor: 'owner@example.com', audit });
    expect(used).toEqual(['list']);
  });
});
