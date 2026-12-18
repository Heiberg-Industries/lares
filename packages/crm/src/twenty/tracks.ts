import type { FindWhoResult, Track, TrackItem, TrackWho, TracksHome } from '@lares/agent-kit/tracks';
import { twentyGet, twentyPatch, twentyPost } from './client.js';
import { fieldMapping, FIELD_GONE, FEATURE_OFF, NEEDS_WON_LOST, STAGE_GONE, type FieldMapping } from '../field-mapping.js';
import { twentyLookup } from './contacts.js';

const METADATA_TTL_MS = 30_000;

type SelectOption = { id: string; label: string; value: string; position: number };
type SelectField = { name: string; objectName: string; options: SelectOption[] };
type OpportunitySchema = { brand: SelectField | undefined; stage: SelectField };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function parseOptions(value: unknown, fieldName: string): SelectOption[] {
  if (!Array.isArray(value)) throw new Error(`Twenty ${fieldName} field has no select options`);
  const options = value.map((raw, index): SelectOption => {
    const option = record(raw);
    if (!option || typeof option.value !== 'string' || option.value.length === 0) {
      throw new Error(`Twenty ${fieldName} field metadata is invalid`);
    }
    // `position` gives the order the CRM shows; without one, the order of the answer stands.
    const position = Number.isFinite(option.position) ? option.position as number : index;
    const label = typeof option.label === 'string' && option.label.length > 0 ? option.label : option.value;
    return { id: typeof option.id === 'string' ? option.id : option.value, label, value: option.value, position };
  });
  if (options.length === 0 || new Set(options.map((o) => o.value)).size !== options.length) {
    throw new Error(`Twenty ${fieldName} field metadata is invalid`);
  }
  if (new Set(options.map((o) => o.position)).size !== options.length) {
    throw new Error(`Twenty ${fieldName} field metadata has ambiguous option positions`);
  }
  return options.sort((a, b) => a.position - b.position);
}

/**
 * Parse the deal (opportunity) choice-list fields the adapter needs from the objects in Twenty's
 * `GET /rest/metadata/objects` answer (`data: [object, ...]`, each with `nameSingular` and `fields`):
 * the owner's pipeline field and the stage. The same answer the field drop-downs read
 * (`fields.ts`). Fixtures are synthetic, not live evidence; the live check is
 * `tests/live/twenty-pipelines.live.mts`.
 */
export function parseTwentyOpportunitySchema(objects: unknown, splitField = 'brand'): OpportunitySchema {
  if (!Array.isArray(objects)) throw new Error('Twenty metadata response has no objects list');
  const opportunity = objects.map(record).find((obj) => String(obj?.nameSingular ?? '').toLowerCase() === 'opportunity');
  const fields = opportunity?.fields;
  if (!Array.isArray(fields)) throw new Error('Twenty metadata has no opportunity object with fields');
  const selected = new Map<string, SelectField>();
  for (const rawField of fields) {
    const field = record(rawField);
    if (!field || (field.name !== splitField && field.name !== 'stage')) continue;
    // Only a choice-list field can split pipelines or hold the stage.
    if (!Array.isArray(field.options)) continue;
    selected.set(field.name, { name: field.name, objectName: 'opportunity', options: parseOptions(field.options, field.name) });
  }
  const stage = selected.get('stage');
  if (!stage) throw new Error('Twenty opportunity metadata must contain a stage select field');
  // The stage cannot also split pipelines: every pipeline would be a stage.
  return { brand: splitField === 'stage' ? undefined : selected.get(splitField), stage };
}

const MAX_METADATA_PAGES = 20;

/** Every object in Twenty's metadata answer, following `pageInfo` the way `fields.ts` does. */
async function metadataObjects(client: TwentyTracksClient): Promise<unknown[]> {
  const out: unknown[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_METADATA_PAGES; page++) {
    const path: string = cursor ? `/metadata/objects?starting_after=${encodeURIComponent(cursor)}` : '/metadata/objects';
    const body = record(await client.get<unknown>(path));
    if (!Array.isArray(body?.data)) throw new Error('Twenty metadata response has no objects list');
    out.push(...body.data);
    const info = record(body.pageInfo);
    const next = info?.hasNextPage && typeof info.endCursor === 'string' ? info.endCursor : null;
    if (!next) break;
    cursor = next;
  }
  return out;
}

function mapTracks(schema: OpportunitySchema, mapping: FieldMapping): Track[] {
  const chosen = mapping.pipelines;
  if (!chosen) throw new Error(FEATURE_OFF.pipelines);
  if (chosen.field === 'stage') throw new Error('Pipelines are switched off: the stage cannot also split pipelines. Choose another field on the CRM page.');
  if (!schema.brand) throw new Error(FIELD_GONE('Pipelines'));
  const stepValues = new Set(schema.stage.options.map((option) => option.value));
  return schema.brand.options.map((option) => {
    const pick = chosen.tracks[option.value];
    const notes: string[] = [];
    let closingSteps: string[] = [];
    if (!pick?.won || !pick?.lost) notes.push(NEEDS_WON_LOST(option.label));
    else {
      const goneWon = !stepValues.has(pick.won), goneLost = !stepValues.has(pick.lost);
      if (goneWon) notes.push(STAGE_GONE(option.label, 'won'));
      if (goneLost) notes.push(STAGE_GONE(option.label, 'lost'));
      if (!goneWon && !goneLost) {
        if (pick.won === pick.lost) notes.push(NEEDS_WON_LOST(option.label));
        else closingSteps = [pick.won, pick.lost];
      }
    }
    return {
      id: option.value,
      name: option.label,
      purpose: pick?.purpose ?? '',
      steps: schema.stage.options.map((step) => step.value),
      closingSteps,
      ...(notes.length ? { note: notes.join(' ') } : {}),
    };
  });
}

type TwentyOpportunity = {
  id: string;
  name?: string;
  stage?: string;
  pointOfContactId?: string | null;
  companyId?: string | null;
  createdAt?: string;
  description?: string;
  /** The pipeline field's value, under whatever name the owner chose. */
  [field: string]: unknown;
};

function itemFromOpportunity(trackId: string, opportunity: TwentyOpportunity): TrackItem {
  const since = opportunity.createdAt?.slice(0, 10);
  if (!since || !/^\d{4}-\d{2}-\d{2}$/.test(since) || Number.isNaN(Date.parse(`${since}T00:00:00Z`))) {
    throw new Error('Twenty opportunity has no valid creation date');
  }
  const who: TrackWho = {};
  if (opportunity.pointOfContactId) who.personId = opportunity.pointOfContactId;
  if (opportunity.companyId) who.organisationId = opportunity.companyId;
  return {
    id: opportunity.id,
    trackId,
    who,
    step: opportunity.stage ?? '',
    since,
    note: opportunity.description ?? opportunity.name ?? '',
    sourceSignal: `twenty:${opportunity.id}`,
  };
}

export interface TwentyTracksClient {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
  patch<T>(path: string, body: unknown): Promise<T>;
  now(): Date;
}

const defaultClient: TwentyTracksClient = { get: twentyGet, post: twentyPost, patch: twentyPatch, now: () => new Date() };

/** Twenty-backed Tracks home. Metadata supplies all track and step values; local settings only annotate them. */
export class TwentyTracksHome implements TracksHome {
  private schemaCache?: { expiresAt: number; value: Promise<OpportunitySchema> };

  constructor(private readonly client: TwentyTracksClient = defaultClient, private readonly env: Record<string, string | undefined> = process.env) {}

  private mapping(): FieldMapping { return fieldMapping(this.env as NodeJS.ProcessEnv); }
  private splitField(): string { return this.mapping().pipelines?.field ?? 'brand'; }

  private async schema(): Promise<OpportunitySchema> {
    if (this.schemaCache && this.schemaCache.expiresAt > this.client.now().getTime()) return this.schemaCache.value;
    const split = this.splitField();
    const value = metadataObjects(this.client).then((objects) => parseTwentyOpportunitySchema(objects, split));
    this.schemaCache = { expiresAt: this.client.now().getTime() + METADATA_TTL_MS, value };
    try { return await value; } catch (error) { this.schemaCache = undefined; throw error; }
  }

  async listTracks(): Promise<Track[]> {
    const mapping = this.mapping();
    if (!mapping.pipelines) return [];
    return mapTracks(await this.schema(), mapping);
  }

  /** A pipeline with no won and lost pair lists, routes and proposes nothing. */
  private usable(track: Track): boolean { return track.closingSteps.length > 0; }
  private refuseUnusable(track: Track): void { if (!this.usable(track)) throw new Error(track.note ?? 'Twenty track is not ready: choose its won and lost stages on the CRM page'); }

  async findWho(query: string): Promise<FindWhoResult> {
    try {
      const found = await twentyLookup(query);
      if (found.people[0]) return { state: 'found', who: { personId: found.people[0].id } };
      if (found.companies[0]) return { state: 'found', who: { organisationId: found.companies[0].id } };
      return { state: 'empty' };
    } catch (error) {
      return { state: 'failed', reason: error instanceof Error ? error.message : 'Twenty lookup failed' };
    }
  }

  async listItems(trackId: string, who?: TrackWho): Promise<TrackItem[]> {
    const track = (await this.listTracks()).find((candidate) => candidate.id === trackId);
    if (!track) throw new Error('Twenty track is unavailable');
    if (!this.usable(track)) return [];
    const field = this.splitField();
    const filters = [`${field}[eq]:${trackId}`];
    if (who?.personId) filters.push(`pointOfContactId[eq]:${who.personId}`);
    if (who?.organisationId) filters.push(`companyId[eq]:${who.organisationId}`);
    const path = `/opportunities?filter=${filters.map(encodeURIComponent).join('&filter=')}&limit=100`;
    const response = await this.client.get<{ data?: { opportunities?: TwentyOpportunity[] } }>(path);
    return (response.data?.opportunities ?? [])
      .filter((opportunity) => opportunity[field] === track.id)
      .filter((opportunity) => !track.closingSteps.includes(opportunity.stage ?? ''))
      .map((opportunity) => itemFromOpportunity(track.id, opportunity));
  }

  async listItemsForPerson(personId: string): Promise<TrackItem[]> {
    const items: TrackItem[] = [];
    for (const track of await this.listTracks()) items.push(...(await this.listItems(track.id, { personId })));
    return items;
  }

  async addItem(trackId: string, who: TrackWho, step: string, note: string, _sourceSignal: string): Promise<TrackItem> {
    const track = (await this.listTracks()).find((candidate) => candidate.id === trackId);
    if (!track || !track.steps.includes(step)) throw new Error('Twenty track or step is unavailable');
    this.refuseUnusable(track);
    if (!who.personId && !who.organisationId) throw new Error('Twenty track items need a person or organisation');
    const created = await this.createOpportunity({
      name: note.trim() || `${track.name} — ${who.personId ?? who.organisationId}`,
      brand: trackId,
      stage: step,
      ...(who.personId ? { pointOfContactId: who.personId } : {}),
      ...(who.organisationId ? { companyId: who.organisationId } : {}),
    });
    return itemFromOpportunity(trackId, { ...created, pointOfContactId: who.personId, companyId: who.organisationId });
  }

  async moveItem(itemId: string, step: string, note: string, _sourceSignal: string, expectedTrackId?: string): Promise<TrackItem> {
    const current = await this.getOpportunity(itemId);
    const currentTrack = current[this.splitField()];
    if (expectedTrackId !== undefined && currentTrack !== expectedTrackId) throw new Error('Twenty opportunity track changed');
    const track = (await this.listTracks()).find((candidate) => candidate.id === currentTrack);
    if (!track || !track.steps.includes(step)) throw new Error('Twenty track or step is unavailable');
    this.refuseUnusable(track);
    await this.setOpportunityStage(itemId, step, track.id);
    return itemFromOpportunity(track.id, { ...current, stage: step, description: note || current.description });
  }

  /** Called by the existing approval-gated Twenty tools after their exact approval check. */
  async createOpportunity(input: { name: string; brand: string; stage: string; pointOfContactId?: string; companyId?: string }): Promise<TwentyOpportunity> {
    const track = (await this.listTracks()).find((candidate) => candidate.id === input.brand);
    if (!track || !track.steps.includes(input.stage)) throw new Error('Twenty track or step is unavailable');
    this.refuseUnusable(track);
    const { brand, ...rest } = input;
    const response = await this.client.post<{ data?: Record<string, TwentyOpportunity> }>('/opportunities', { ...rest, [this.splitField()]: brand });
    const opportunity = Object.values(response.data ?? {}).find((candidate) => typeof candidate?.id === 'string');
    if (!opportunity) throw new Error('Twenty create opportunity returned no record id');
    return { ...opportunity, [this.splitField()]: input.brand, stage: input.stage };
  }

  /** Reads the opportunity's current track before moving it, then validates the exact live step. */
  async setOpportunityStage(itemId: string, stage: string, expectedTrackId?: string): Promise<void> {
    const current = await this.getOpportunity(itemId);
    const currentTrack = current[this.splitField()];
    if (typeof currentTrack !== 'string' || !currentTrack || (expectedTrackId && currentTrack !== expectedTrackId)) throw new Error('Twenty opportunity track changed');
    const track = (await this.listTracks()).find((candidate) => candidate.id === currentTrack);
    if (!track || !track.steps.includes(stage)) throw new Error('Twenty track or step is unavailable');
    this.refuseUnusable(track);
    await this.client.patch(`/opportunities/${encodeURIComponent(itemId)}`, { stage });
  }

  private async getOpportunity(itemId: string): Promise<TwentyOpportunity> {
    const response = await this.client.get<{ data?: { opportunity?: TwentyOpportunity } }>(`/opportunities/${encodeURIComponent(itemId)}`);
    const opportunity = response.data?.opportunity;
    if (!opportunity?.id) throw new Error('Twenty opportunity is unavailable');
    return opportunity;
  }

  async createTrack(_track: Track): Promise<Track> { throw new Error('Create tracks in Twenty; the live metadata owns available tracks'); }
  async setSteps(_trackId: string, _steps: string[], _closingSteps: string[]): Promise<Track> { throw new Error('Change steps in Twenty; the live metadata owns available steps'); }
}
