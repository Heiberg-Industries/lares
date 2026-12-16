/**
 * @lares/crm: the CRM contract, and the adapter for the connected CRM.
 *
 * Callers import this entry, never an adapter folder. Adding a CRM means adding a folder beside
 * `twenty/` and one line in `connectedCrm`.
 */
import type { Crm } from "./contract.js";
import { makeTwentyCrm } from "./twenty/index.js";

export * from "./contract.js";
export * from "./errors.js";
export { connectedCrmId, CrmNotConnectedError, NO_CRM_CONNECTED, type CrmId } from "./connection.js";
export { crmWrite } from "./write.js";

/** The connected CRM. One CRM per installation; Twenty is the only adapter so far. */
export function connectedCrm(): Crm {
  return makeTwentyCrm();
}

/** Twenty's outreach-state enum, for the tool that sets it. */
export { COMM_STATES, commStateSchema, opportunityStageSchema, opportunityBrandSchema } from "./twenty/enums.js";
export { OUTREACH_STATES, fieldMappingSchema, FIELD_MAP_ENV, type FieldMapping, type OutreachState } from "./field-mapping.js";
