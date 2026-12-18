import { afterEach, describe, expect, it, vi } from 'vitest';
import { TwentyTracksHome, parseTwentyOpportunitySchema, type TwentyTracksClient } from '../src/twenty/tracks.js';

// Synthetic API-shaped fixtures exercise the adapter contract; they are not live Twenty evidence.
const brandField = { name: 'brand', type: 'SELECT', options: [
      { id: 'b1', value: 'ALPHA', label: 'Alpha', position: 0 },
      { id: 'b2', value: 'BETA', label: 'Beta', position: 1 },
] };
const stageField = { name: 'stage', type: 'SELECT', options: [
      { id: 's2', value: 'MEETING', label: 'Meeting', position: 1 },
      { id: 's1', value: 'NEW', label: 'New', position: 0 },
      { id: 's3', value: 'DONE', label: 'Done', position: 2 },
] };
// The shape of GET /rest/metadata/objects: a list of objects, each with its fields.
const objects = (...opportunityFields: unknown[]) => [
  { nameSingular: 'person', fields: [{ name: 'stage', type: 'TEXT' }] },
  { nameSingular: 'opportunity', fields: [{ name: 'name', type: 'TEXT' }, ...opportunityFields] },
];
const fields = { data: objects(brandField, stageField), pageInfo: { hasNextPage: false } };
const map = (pipelines: unknown) => JSON.stringify({ pipelines });
const settings = map({ field: 'brand', tracks: {
  ALPHA: { purpose: 'First workflow', won: 'DONE', lost: 'NEW' },
  BETA: { purpose: 'Second workflow' },
} });

function client(overrides: Partial<TwentyTracksClient> = {}): TwentyTracksClient {
  return {
    get: vi.fn(async (path: string) => {
      if (path === '/metadata/objects') return fields;
      if (path.startsWith('/opportunities?')) return { data: { opportunities: [
        { id: 'open-1', brand: 'ALPHA', stage: 'MEETING', pointOfContactId: 'person-1', createdAt: '2026-10-20T12:00:00Z' },
        { id: 'closed-1', brand: 'ALPHA', stage: 'DONE', pointOfContactId: 'person-1', createdAt: '2026-10-19T12:00:00Z' },
      ] } };
      if (path === '/opportunities/open-1') return { data: { opportunity: { id: 'open-1', brand: 'ALPHA', stage: 'MEETING' } } };
      throw new Error(`unexpected GET ${path}`);
    }) as TwentyTracksClient['get'],
    post: vi.fn(async () => ({ data: { opportunity: { id: 'created-1' } } })) as TwentyTracksClient['post'],
    patch: vi.fn(async () => ({})) as TwentyTracksClient['patch'],
    now: () => new Date('2026-10-26T12:00:00Z'),
    ...overrides,
  };
}

describe('Twenty Tracks adapter', () => {
  afterEach(() => { delete process.env.CRM_FIELD_MAP; delete process.env.CRM_BRANDS; });

  it('parses option values in the metadata-defined order', () => {
    const schema = parseTwentyOpportunitySchema(fields.data);
    expect(schema.stage.options.map((option) => option.value)).toEqual(['NEW', 'MEETING', 'DONE']);
  });

  it('lists live pipelines with the owner purpose and won/lost pair; one without a pair still shows but is not usable', async () => {
    process.env.CRM_FIELD_MAP = settings;
    const api = client();
    const home = new TwentyTracksHome(api);
    const tracks = await home.listTracks();
    expect(tracks[0]).toMatchObject({ id: 'ALPHA', name: 'Alpha', purpose: 'First workflow', steps: ['NEW', 'MEETING', 'DONE'], closingSteps: ['DONE', 'NEW'] });
    expect(tracks[1]).toMatchObject({ id: 'BETA', name: 'Beta', purpose: 'Second workflow', closingSteps: [] });
    expect(tracks[1]!.note).toMatch(/Choose both on the CRM page/);
    await home.listTracks();
    expect(api.get).toHaveBeenCalledTimes(1);
    // The other pipeline is unaffected: no deals are listed for BETA, none created or moved in it.
    await expect(home.listItems('BETA')).resolves.toEqual([]);
    await expect(home.createOpportunity({ name: 'x', brand: 'BETA', stage: 'NEW' })).rejects.toThrow(/Choose both/);
    expect(api.post).not.toHaveBeenCalled();
  });

  it('treats a picked stage that has gone from the CRM as not picked, and says which to pick again', async () => {
    process.env.CRM_FIELD_MAP = map({ field: 'brand', tracks: { ALPHA: { won: 'GONE', lost: 'MEETING' } } });
    const [alpha] = await new TwentyTracksHome(client()).listTracks();
    expect(alpha!.closingSteps).toEqual([]);
    expect(alpha!.note).toBe('The won stage chosen for the pipeline "Alpha" is no longer in the CRM, so its deals are not listed or proposed. Pick the won stage again on the CRM page.');
  });

  it('splits pipelines on the field the owner chose', async () => {
    process.env.CRM_FIELD_MAP = map({ field: 'segment', tracks: { ONE: { won: 'DONE', lost: 'NEW' } } });
    const withSegment = { data: objects({ name: 'segment', type: 'SELECT', options: [{ id: 'g1', value: 'ONE', label: 'One', position: 0 }] }, stageField) };
    const api = client({ get: vi.fn(async (path: string) => {
      if (path === '/metadata/objects') return withSegment;
      return { data: { opportunities: [{ id: 'o1', segment: 'ONE', stage: 'MEETING', createdAt: '2026-10-20T12:00:00Z' }] } };
    }) as TwentyTracksClient['get'] });
    const home = new TwentyTracksHome(api);
    await expect(home.listItems('ONE')).resolves.toMatchObject([{ id: 'o1', trackId: 'ONE' }]);
    expect(api.get).toHaveBeenLastCalledWith('/opportunities?filter=segment%5Beq%5D%3AONE&limit=100');
    await home.createOpportunity({ name: 'n', brand: 'ONE', stage: 'NEW' });
    expect(api.post).toHaveBeenCalledWith('/opportunities', { name: 'n', stage: 'NEW', segment: 'ONE' });
  });

  it('starts from CRM_BRANDS purposes while nothing is saved', async () => {
    process.env.CRM_BRANDS = JSON.stringify([{ id: 'ALPHA', description: 'Old purpose', closingSteps: ['DONE'] }]);
    const [alpha] = await new TwentyTracksHome(client()).listTracks();
    expect(alpha).toMatchObject({ id: 'ALPHA', purpose: 'Old purpose', closingSteps: [] });
  });

  it('follows the pages of the metadata answer to find the deal fields', async () => {
    process.env.CRM_FIELD_MAP = settings;
    const api = client({ get: vi.fn(async (path: string) => {
      if (path === '/metadata/objects') return { data: [{ nameSingular: 'person', fields: [] }], pageInfo: { hasNextPage: true, endCursor: 'c1' } };
      if (path === '/metadata/objects?starting_after=c1') return { data: objects(brandField, stageField), pageInfo: { hasNextPage: false } };
      throw new Error(`unexpected GET ${path}`);
    }) as TwentyTracksClient['get'] });
    await expect(new TwentyTracksHome(api).listTracks()).resolves.toHaveLength(2);
  });

  it('says which stage to pick again when only the lost stage has gone', async () => {
    process.env.CRM_FIELD_MAP = map({ field: 'brand', tracks: { ALPHA: { won: 'DONE', lost: 'GONE' }, BETA: { won: 'DONE', lost: 'NEW' } } });
    const [alpha, beta] = await new TwentyTracksHome(client()).listTracks();
    expect(alpha!.note).toMatch(/lost stage chosen for the pipeline "Alpha" is no longer in the CRM.*Pick the lost stage again/);
    expect(beta).toMatchObject({ closingSteps: ['DONE', 'NEW'] });
    expect(beta!.note).toBeUndefined();
  });

  it('moves no deal in a pipeline without a won and lost pair', async () => {
    process.env.CRM_FIELD_MAP = map({ field: 'brand', tracks: { ALPHA: { purpose: 'p' } } });
    const api = client();
    await expect(new TwentyTracksHome(api).moveItem('open-1', 'DONE', '', 'signal')).rejects.toThrow(/Choose both on the CRM page/);
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('switches pipelines off, with a plain line, when the chosen field is gone or is the stage', async () => {
    process.env.CRM_FIELD_MAP = map({ field: 'removed', tracks: {} });
    await expect(new TwentyTracksHome(client()).listTracks()).rejects.toThrow(/Pipelines is switched off: the CRM field chosen for it is no longer there/);
    process.env.CRM_FIELD_MAP = map({ field: 'stage', tracks: {} });
    await expect(new TwentyTracksHome(client()).listTracks()).rejects.toThrow(/stage cannot also split pipelines/);
  });

  it('lists no pipelines when the saved choices name no pipeline field (after a switch of CRM)', async () => {
    process.env.CRM_FIELD_MAP = '{}';
    const api = client();
    await expect(new TwentyTracksHome(api).listTracks()).resolves.toEqual([]);
    expect(api.get).not.toHaveBeenCalled();
  });

  it('lists only open items and filters by the exact track and person', async () => {
    process.env.CRM_FIELD_MAP = settings;
    const api = client();
    const items = await new TwentyTracksHome(api).listItems('ALPHA', { personId: 'person-1' });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: 'open-1', trackId: 'ALPHA', step: 'MEETING', who: { personId: 'person-1' } });
    expect(api.get).toHaveBeenLastCalledWith('/opportunities?filter=brand%5Beq%5D%3AALPHA&filter=pointOfContactId%5Beq%5D%3Aperson-1&limit=100');
  });

  it('routes a create through metadata validation and the existing approval-gated caller', async () => {
    process.env.CRM_FIELD_MAP = settings;
    const api = client();
    const home = new TwentyTracksHome(api);
    await expect(home.createOpportunity({ name: 'Alpha intro', brand: 'ALPHA', stage: 'MEETING', pointOfContactId: 'person-1' })).resolves.toMatchObject({ id: 'created-1' });
    await expect(home.createOpportunity({ name: 'bad', brand: 'ALPHA', stage: 'MISSING' })).rejects.toThrow('Twenty track or step is unavailable');
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('rechecks the current item track before applying an exact live step', async () => {
    process.env.CRM_FIELD_MAP = settings;
    const api = client();
    const home = new TwentyTracksHome(api);
    await expect(home.setOpportunityStage('open-1', 'DONE')).resolves.toBeUndefined();
    await expect(home.setOpportunityStage('open-1', 'MISSING')).rejects.toThrow('Twenty track or step is unavailable');
    expect(api.patch).toHaveBeenCalledTimes(1);
  });
});
