/**
 * The owner's choice of which CRM fields hold three things Lares uses (ADR-0038, Decision 4): the
 * organisation number, the do-not-contact flag (with an optional reason), and the outreach state
 * with the CRM's value for each of Lares's six states.
 *
 * The keeper stores the choice and hands it to the agents as the JSON setting `CRM_FIELD_MAP`.
 * Setting present: it is the whole truth, and a missing part means that feature is off. Setting
 * absent (an installation that never chose): the starting values below stand, so nothing changes.
 * Field names only ever appear here, never a value from a record.
 */
import { z } from "zod";

/** Lares's six outreach states, in the order the owner sees them. */
export const OUTREACH_STATES = [
  "NEVER_CONTACTED",
  "EMAIL_SENT",
  "REPLIED_POSITIVE",
  "REPLIED_NEGATIVE",
  "BOUNCED",
  "DO_NOT_CONTACT",
] as const;
export type OutreachState = (typeof OUTREACH_STATES)[number];

const fieldName = z.string().trim().min(1).max(100);
const optionValue = z.string().min(1).max(200);

export const fieldMappingSchema = z.strictObject({
  orgNumber: fieldName.optional(),
  doNotContact: fieldName.optional(),
  doNotContactReason: fieldName.optional(),
  outreachState: z
    .strictObject({
      field: fieldName,
      /** Lares's state -> the CRM's option value. A state with no entry is not used. */
      values: z.partialRecord(z.enum(OUTREACH_STATES), optionValue),
    })
    .optional(),
});
export type FieldMapping = z.infer<typeof fieldMappingSchema>;

/** The environment name the keeper hands the saved choice under. */
export const FIELD_MAP_ENV = "CRM_FIELD_MAP";

/** What an installation had before the owner could choose: used while nothing is saved. */
export function startingFieldMapping(env: NodeJS.ProcessEnv = process.env): FieldMapping {
  return {
    orgNumber: env["TWENTY_ORG_NUMBER_FIELD"]?.trim() || "orgNumber",
    doNotContact: "doNotContact",
    doNotContactReason: "doNotContactReason",
    outreachState: { field: "commState", values: Object.fromEntries(OUTREACH_STATES.map((s) => [s, s])) },
  };
}

/** The mapping in force. A saved one that cannot be read turns every feature off rather than guessing. */
export function fieldMapping(env: NodeJS.ProcessEnv = process.env): FieldMapping {
  const raw = env["CRM_FIELD_MAP"];
  if (raw === undefined || raw.trim() === "") return startingFieldMapping(env);
  try {
    const parsed = fieldMappingSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/** The plain words an agent says when a feature has no field to use. */
export const FEATURE_OFF = {
  orgNumber: "The organisation number is not used: no CRM field is chosen for it on the CRM page.",
  doNotContact: "Do-not-contact is not used: no CRM field is chosen for it on the CRM page.",
  outreachState: "Outreach state is not used: no CRM field is chosen for it on the CRM page.",
} as const;
export const FIELD_GONE = (what: string) =>
  `${what} is switched off: the CRM field chosen for it is no longer there. Choose it again on the CRM page.`;
