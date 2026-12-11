/**
 * The mapping in force for Twenty, and the one line said when a mapped field has gone from the CRM.
 *
 * Reads check the record they already fetched: a Twenty record carries every field it has, so a
 * mapped field missing from the record is a field that is gone. A write that reads nothing first
 * (do not contact) asks the CRM's field list instead. Either way only that one feature is off, the
 * line is said once per field, and the CRM keeps working.
 */
import { FEATURE_OFF, FIELD_GONE, FIELD_MAP_ENV, fieldMapping, type FieldMapping, type OutreachState } from "../field-mapping.js";
import { listTwentyFields } from "./fields.js";

export interface ResolvedMapping {
  orgNumber: string | null;
  doNotContact: string | null;
  doNotContactReason: string | null;
  outreach: { field: string; /** True while the starting values stand: the state is written exactly as given. */ identity: boolean; toCrm: Partial<Record<OutreachState, string>>; fromCrm: Map<string, OutreachState> } | null;
  /** Plain words for each feature that has no field chosen, by feature. */
  off: { orgNumber?: string; doNotContact?: string; outreachState?: string };
}

const said = new Set<string>();
/** Test seam: forget the lines already said. */
export function resetMappingCache(): void {
  said.clear();
}
/** One line per message, never a value from a record. */
export function sayOnce(line: string): void {
  if (said.has(line)) return;
  said.add(line);
  console.warn(line);
}

export function resolveMapping(env: NodeJS.ProcessEnv = process.env): ResolvedMapping {
  const m: FieldMapping = fieldMapping(env);
  const off: ResolvedMapping["off"] = {};
  if (!m.orgNumber) off.orgNumber = FEATURE_OFF.orgNumber;
  if (!m.doNotContact) off.doNotContact = FEATURE_OFF.doNotContact;
  let outreach: ResolvedMapping["outreach"] = null;
  if (m.outreachState) {
    const toCrm = m.outreachState.values as Partial<Record<OutreachState, string>>;
    const fromCrm = new Map<string, OutreachState>();
    for (const [state, value] of Object.entries(toCrm)) fromCrm.set(value as string, state as OutreachState);
    outreach = { field: m.outreachState.field, identity: env[FIELD_MAP_ENV] === undefined || env[FIELD_MAP_ENV]!.trim() === "", toCrm, fromCrm };
  } else off.outreachState = FEATURE_OFF.outreachState;
  return { orgNumber: m.orgNumber ?? null, doNotContact: m.doNotContact ?? null, doNotContactReason: m.doNotContactReason ?? null, outreach, off };
}

/** Is the field on this fetched record? When it is not, say so once and report false. */
export function onRecord(record: Record<string, unknown> | null | undefined, field: string, what: string): boolean {
  if (!record || field in record) return true;
  sayOnce(FIELD_GONE(what));
  return false;
}

/** The person fields the CRM has now, or null when the list could not be read (the mapping is then trusted: the write that follows reports the real failure). */
export async function personFieldNames(): Promise<Set<string> | null> {
  try {
    return new Set((await listTwentyFields()).filter((f) => f.object === "person").map((f) => f.name));
  } catch {
    return null;
  }
}
