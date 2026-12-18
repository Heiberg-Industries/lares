// The owner's CRM field choices, as the keeper stores them (ADR-0038, Decision 4). The same shape the agents' CRM
// adapter reads from CRM_FIELD_MAP (packages/crm/src/field-mapping.ts); the keeper keeps its own copy of the shape so
// it does not depend on the agents' packages. Field names and option values only, never a value from a record.
import { z } from 'zod';
import type { ConnectorField } from './connectors.js';

/** Lares's six outreach states. */
export const OUTREACH_STATES = ['NEVER_CONTACTED', 'EMAIL_SENT', 'REPLIED_POSITIVE', 'REPLIED_NEGATIVE', 'BOUNCED', 'DO_NOT_CONTACT'] as const;
const name = z.string().trim().min(1).max(100);
export const mappingSchema = z.strictObject({
  orgNumber: name.optional(),
  doNotContact: name.optional(),
  doNotContactReason: name.optional(),
  outreachState: z.strictObject({ field: name, values: z.partialRecord(z.enum(OUTREACH_STATES), z.string().min(1).max(200)) }).optional(),
  /** Which deal field splits pipelines, and for each pipeline (by option value) its purpose line, won stage and lost stage. */
  pipelines: z.strictObject({
    field: name,
    tracks: z.record(z.string().min(1).max(200), z.strictObject({ purpose: z.string().trim().max(300).optional(), won: z.string().min(1).max(200).optional(), lost: z.string().min(1).max(200).optional() })),
  }).optional(),
});
export type FieldMapping = z.infer<typeof mappingSchema>;

/** What is wrong with a choice, in plain words, or undefined when every chosen field is really there. */
export function mappingProblem(mapping: FieldMapping, fields: readonly ConnectorField[]): string | undefined {
  const find = (object: ConnectorField['object'], field: string) => fields.find(f => f.object === object && f.name === field);
  const need = (what: string, object: 'person' | 'company', field: string | undefined, kind: string, kindWords: string) => {
    if (field === undefined) return undefined;
    const found = find(object, field);
    if (!found) return `${what}: the CRM has no field called "${field}" on ${object === 'person' ? 'people' : 'companies'}.`;
    return found.kind.toUpperCase() === kind ? undefined : `${what}: "${field}" must be ${kindWords} field.`;
  };
  const problem = need('Organisation number', 'company', mapping.orgNumber, 'TEXT', 'a text')
    ?? need('Do not contact', 'person', mapping.doNotContact, 'BOOLEAN', 'a yes/no')
    ?? need('Reason', 'person', mapping.doNotContactReason, 'TEXT', 'a text')
    ?? need('Outreach state', 'person', mapping.outreachState?.field, 'SELECT', 'a choice-list');
  if (problem) return problem;
  if (mapping.doNotContactReason && !mapping.doNotContact) return 'Reason: choose the do-not-contact field too, or leave the reason empty.';
  const out = mapping.outreachState;
  if (out) {
    const options = find('person', out.field)?.options ?? [];
    const used = new Map<string, string>();
    for (const [state, value] of Object.entries(out.values)) {
      if (!options.some(o => o.value === value)) return `Outreach state: "${value}" is not one of the options of "${out.field}" (${state}).`;
      const other = used.get(value);
      if (other) return `Outreach state: "${value}" is chosen for both ${other} and ${state}. Give each state its own option.`;
      used.set(value, state);
    }
  }
  const pipes = mapping.pipelines;
  if (pipes) {
    // The stage cannot also split pipelines: every pipeline would be a stage, and the adapter could not use it.
    if (pipes.field === 'stage') return 'Pipelines: the stage cannot also split pipelines. Choose another choice-list field.';
    const split = find('deal', pipes.field);
    if (!split) return `Pipelines: the CRM has no field called "${pipes.field}" on deals.`;
    if (split.kind.toUpperCase() !== 'SELECT') return `Pipelines: "${pipes.field}" must be a choice-list field.`;
    const stages = find('deal', 'stage')?.options ?? [];
    for (const [value, pick] of Object.entries(pipes.tracks)) {
      if (!(split.options ?? []).some(o => o.value === value)) return `Pipelines: "${value}" is not one of the options of "${pipes.field}".`;
      for (const [word, stage] of [['won', pick.won], ['lost', pick.lost]] as const)
        if (stage !== undefined && !stages.some(o => o.value === stage)) return `Pipelines: "${stage}" (${word}, for "${value}") is not a stage in the CRM.`;
      if (pick.won !== undefined && pick.won === pick.lost) return `Pipelines: "${value}" cannot use the same stage for won and lost.`;
    }
  }
  return undefined;
}
