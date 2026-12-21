import { z } from 'zod';
import { recommendedModel } from '@lares/agent-box/lib/recommended-models.js';
import { actingAddress } from './auth';
import { keeper } from './keeper-client';

/** The jobs the owner can move from the console. The main (brain) model is the installation's AI key and its own
 * model, and the embedding name is fixed: both are shown, neither is changed here (ADR-0034, ADR-0043). */
export const CHANGEABLE_JOBS = ['writer', 'utility', 'gate'] as const;
export type ChangeableJob = (typeof CHANGEABLE_JOBS)[number];
export const VENDORS = ['anthropic', 'openai', 'mistral'] as const;
export const VENDOR_NAME: Record<string, string> = { anthropic: 'Anthropic', openai: 'OpenAI', mistral: 'Mistral' };
export const PRICE_PAGE: Record<string, string> = {
  anthropic: 'https://www.anthropic.com/pricing', openai: 'https://openai.com/api/pricing', mistral: 'https://mistral.ai/pricing',
};

/** The keeper's `models.vendors` answer (it has already refused any other shape; this is read again, never trusted). */
const vendorName = { vendor: z.enum(['openai', 'mistral']), name: z.string().max(40), main: z.literal(true).optional() };
const vendorsSchema = z.object({ vendors: z.array(z.union([
  z.object({ ...vendorName, key: z.literal('none') }),
  z.object({ ...vendorName, key: z.literal('saved'), models: z.array(z.object({ id: z.string().max(128), name: z.string().max(120).optional() })).max(300) }),
  z.object({ ...vendorName, key: z.literal('saved'), unavailable: z.string().max(200) }),
])).max(2) });
export type VendorList = z.infer<typeof vendorsSchema>['vendors'];

/** Every state is its own value: a keeper that cannot list is not "no vendor has a key". */
export type VendorModelsView = { kind: 'ok'; vendors: VendorList } | { kind: 'unavailable' };

export async function getVendorModelsView(sessionToken: string | undefined): Promise<VendorModelsView> {
  const actor = await actingAddress('owner');
  if (!actor || !sessionToken) return { kind: 'unavailable' };
  try {
    const parsed = vendorsSchema.safeParse(await keeper('models.vendors', { sessionToken }, actor, { timeoutMs: 40_000 }));
    return parsed.success ? { kind: 'ok', vendors: parsed.data.vendors } : { kind: 'unavailable' };
  } catch { return { kind: 'unavailable' }; }
}

/** Lares's recommended model for each changeable job on each vendor, as `vendor/model` ids. Only a model whose live probe has passed. */
export function recommendedByJob(): Record<ChangeableJob, string[]> {
  const out = { writer: [], utility: [], gate: [] } as Record<ChangeableJob, string[]>;
  for (const job of CHANGEABLE_JOBS) for (const vendor of VENDORS) {
    const model = recommendedModel(vendor, job);
    if (model) out[job].push(`${vendor}/${model}`);
  }
  return out;
}

export interface PickerOption { id: string; label: string; recommended: boolean }

/** The choices for one job: the recommended model first, then the current one, then every chat model of a vendor that has a key.
 * A recommended or current model is offered even when its vendor's list cannot load. */
export function optionsFor(current: string | null, recommended: string[], vendors: VendorList | null): { options: PickerOption[]; notes: string[] } {
  const seen = new Set<string>(); const options: PickerOption[] = []; const notes: string[] = [];
  const add = (id: string, label: string, rec: boolean) => { if (!seen.has(id)) { seen.add(id); options.push({ id, label, recommended: rec }); } };
  for (const id of recommended) add(id, id, true);
  if (current) add(current, current, recommended.includes(current));
  if (vendors === null) notes.push('The vendors\' model lists could not be loaded, so only the recommended and the current model are offered.');
  else for (const v of vendors) {
    if (v.key === 'none') continue;
    if ('unavailable' in v) { notes.push(`${v.name}'s model list could not be loaded (${v.unavailable}). Only its recommended and current models are offered.`); continue; }
    for (const m of v.models) add(`${v.vendor}/${m.id}`, `${v.vendor}/${m.name ?? m.id}`, recommended.includes(`${v.vendor}/${m.id}`));
  }
  options.sort((a, b) => Number(b.recommended) - Number(a.recommended));
  return { options, notes };
}

/** The jobs a helper refusal says need typed prices (`--writer-prices ...`). */
export function jobsNeedingPrices(message: string): ChangeableJob[] {
  return CHANGEABLE_JOBS.filter(job => message.includes(`--${job}-prices`) && message.includes('price table'));
}

const PRICE = /^\d{1,6}(\.\d{1,6})?$/;
export const PRICE_FIELDS = [['input', 'Input'], ['output', 'Output'], ['cacheRead', 'Cache read'], ['cacheWrite', 'Cache write']] as const;
export type Prices = Record<(typeof PRICE_FIELDS)[number][0], string>;
export const pricesValid = (p: Partial<Prices> | undefined): p is Prices => !!p && PRICE_FIELDS.every(([k]) => PRICE.test((p[k] ?? '').trim()));
