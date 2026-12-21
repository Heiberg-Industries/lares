import { z } from 'zod';

/** What the console may show about one connector. Never a key. Same shape as the keeper's status. */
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
]);
export const checkAnswer = z.strictObject({ result: z.enum(['ok', 'unreachable', 'refused', 'unexpected', 'invalid']), private: z.boolean().optional(), message: z.string().max(300) });
export type CheckAnswer = z.infer<typeof checkAnswer>;
