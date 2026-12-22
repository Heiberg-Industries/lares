import { z } from 'zod';
import { actingAddress } from './auth';
import { keeper } from './keeper-client';
import type { VendorList } from './model-picker';

/** The keeper's `models.vendors` answer (it has already refused any other shape; this is read again, never trusted). */
const vendorName = { vendor: z.enum(['anthropic', 'openai', 'mistral']), name: z.string().max(40), main: z.literal(true).optional() };
export const vendorsSchema = z.object({ vendors: z.array(z.union([
  z.object({ ...vendorName, key: z.literal('none') }),
  z.object({ ...vendorName, key: z.literal('saved'), models: z.array(z.object({ id: z.string().max(128), name: z.string().max(120).optional() })).max(300) }),
  z.object({ ...vendorName, key: z.literal('saved'), unavailable: z.string().max(200) }),
])).max(3) });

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
