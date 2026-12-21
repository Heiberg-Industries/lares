import { z } from 'zod';

/** What the console may show about one connector. Never a key. Same shape as the keeper's status. */
const fieldName = z.string().trim().min(1).max(100);
/** The owner's CRM field choices, the same shape the keeper stores. Field names and option values only. */
export const mappingSchema = z.strictObject({
  orgNumber: fieldName.optional(),
  doNotContact: fieldName.optional(),
  doNotContactReason: fieldName.optional(),
  outreachState: z.strictObject({ field: fieldName, values: z.partialRecord(z.enum(['NEVER_CONTACTED', 'EMAIL_SENT', 'REPLIED_POSITIVE', 'REPLIED_NEGATIVE', 'BOUNCED', 'DO_NOT_CONTACT']), z.string().min(1).max(200)) }).optional(),
  pipelines: z.strictObject({
    field: fieldName,
    tracks: z.record(z.string().min(1).max(200), z.strictObject({ purpose: z.string().trim().max(300).optional(), won: z.string().min(1).max(200).optional(), lost: z.string().min(1).max(200).optional() })),
  }).optional(),
});
export type FieldMapping = z.infer<typeof mappingSchema>;
/** A field of the connected CRM, for the drop-downs. Names and labels only. */
export const crmFieldSchema = z.strictObject({
  object: z.enum(['person', 'company', 'deal']), name: z.string().max(200), label: z.string().max(200), kind: z.string().max(60),
  options: z.array(z.strictObject({ value: z.string().max(200), label: z.string().max(200) })).max(500).optional(),
});
export type CrmField = z.infer<typeof crmFieldSchema>;

export const connectorStatusSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/),
  label: z.string().max(80),
  state: z.enum(['connected', 'not-connected', 'restarting', 'put-back', 'not-working']),
  address: z.string().max(200).nullable(),
  addressKind: z.enum(['public', 'private']).nullable(),
  hasKey: z.boolean(),
  disconnectable: z.boolean(),
  changedAt: z.string().max(40).nullable(),
  changedBy: z.string().max(200).nullable(),
  /** Which service, for a connector with a choice (the CRM row). */
  choice: z.string().max(40).nullable().default(null),
  choices: z.array(z.strictObject({ id: z.string().max(40), label: z.string().max(80) })).max(10).default([]),
  /** The owner's saved field choices (the CRM row); null while none are saved. */
  mapping: mappingSchema.nullable().optional(),
  note: z.string().max(300).optional(),
  /** A vendor key (OpenAI, Mistral): no address, the key is all there is. */
  keyOnly: z.boolean().default(false),
});
export type ConnectorStatus = z.infer<typeof connectorStatusSchema>;
export const connectorStatusList = z.strictObject({ connectors: z.array(connectorStatusSchema), privateNote: z.string().max(300) });
export type ConnectorView = { kind: 'status'; connectors: ConnectorStatus[]; privateNote: string } | { kind: 'unavailable' };

const id = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/);
const address = z.string().min(1).max(200).optional();
const key = z.string().min(1).max(4096);
const choice = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
export const connectorRequest = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('status') }),
  z.strictObject({ operation: z.literal('check'), id, address, key: key.optional(), choice: choice.optional() }),
  z.strictObject({ operation: z.literal('save'), id, address, key: key.optional(), choice: choice.optional() }),
  z.strictObject({ operation: z.literal('disconnect'), id }),
  z.strictObject({ operation: z.literal('fields'), id }),
  z.strictObject({ operation: z.literal('mapping'), id, mapping: mappingSchema }),
]);
export const checkAnswer = z.strictObject({ result: z.enum(['ok', 'unreachable', 'refused', 'unexpected', 'invalid']), private: z.boolean().optional(), message: z.string().max(300) });
export type CheckAnswer = z.infer<typeof checkAnswer>;
