import type { CrmField, FieldMapping } from './connector-schema';

/** Lares's six outreach states, with the words the owner sees. */
export const OUTREACH_STATES = [
  ['NEVER_CONTACTED', 'Never contacted'], ['EMAIL_SENT', 'Email sent'], ['REPLIED_POSITIVE', 'Replied, interested'],
  ['REPLIED_NEGATIVE', 'Replied, not interested'], ['BOUNCED', 'Email bounced'], ['DO_NOT_CONTACT', 'Do not contact'],
] as const;

/** What is off in the saved choices, one plain line each, judged against the CRM's real fields. Empty when all is well. */
export function mappingProblems(mapping: FieldMapping | null | undefined, fields: readonly CrmField[]): string[] {
  if (!mapping) return [];
  const out: string[] = [];
  const find = (object: CrmField['object'], name: string) => fields.find(f => f.object === object && f.name === name);
  const gone = (what: string, object: CrmField['object'], name: string | undefined) => {
    if (name !== undefined && !find(object, name)) out.push(`${what}: the CRM no longer has a field called "${name}". Choose another.`);
  };
  gone('Organisation number', 'company', mapping.orgNumber);
  gone('Do not contact', 'person', mapping.doNotContact);
  gone('Reason', 'person', mapping.doNotContactReason);
  if (mapping.doNotContactReason && !mapping.doNotContact) out.push('Reason: choose the do-not-contact field too, or clear the reason.');
  const state = mapping.outreachState;
  if (state) {
    const field = find('person', state.field);
    if (!field) out.push(`Outreach state: the CRM no longer has a field called "${state.field}". Choose another.`);
    else for (const [key, value] of Object.entries(state.values))
      if (!(field.options ?? []).some(o => o.value === value)) out.push(`Outreach state: "${value}" is no longer an option of "${state.field}" (${key}). Choose it again.`);
  }
  const pipes = mapping.pipelines;
  if (pipes) {
    const split = find('deal', pipes.field);
    if (!split) out.push(`Pipelines: the CRM no longer has a deal field called "${pipes.field}". Choose another.`);
    else {
      const stages = find('deal', 'stage')?.options ?? [];
      for (const [track, pick] of Object.entries(pipes.tracks)) {
        if (!(split.options ?? []).some(o => o.value === track)) out.push(`Pipelines: "${track}" is no longer an option of "${pipes.field}".`);
        if (!pick.won || !pick.lost) out.push(`Pipeline "${track}": choose both its won stage and its lost stage. Until then none of its deals are used.`);
        for (const [word, stage] of [['won', pick.won], ['lost', pick.lost]] as const)
          if (stage && !stages.some(o => o.value === stage)) out.push(`Pipeline "${track}": the ${word} stage "${stage}" is no longer in the CRM. Choose it again.`);
      }
    }
  }
  return out;
}

/** Drops anything empty so a cleared choice is not saved as an empty name. */
export function tidyMapping(m: FieldMapping): FieldMapping {
  const out: FieldMapping = {};
  if (m.orgNumber) out.orgNumber = m.orgNumber;
  if (m.doNotContact) { out.doNotContact = m.doNotContact; if (m.doNotContactReason) out.doNotContactReason = m.doNotContactReason; }
  if (m.outreachState?.field) out.outreachState = { field: m.outreachState.field, values: Object.fromEntries(Object.entries(m.outreachState.values).filter(([, v]) => v)) };
  if (m.pipelines?.field) out.pipelines = { field: m.pipelines.field, tracks: Object.fromEntries(Object.entries(m.pipelines.tracks).map(([k, t]) => [k, {
    ...(t.purpose?.trim() ? { purpose: t.purpose.trim() } : {}), ...(t.won ? { won: t.won } : {}), ...(t.lost ? { lost: t.lost } : {}) }])) };
  return out;
}
