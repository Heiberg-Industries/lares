/**
 * tests/live/twenty-field-mapping.live.mts — the LIVE check for what the field drop-downs and the
 * mapping check believe `GET /rest/metadata/fields` answers.
 *
 * A fixture is what we believe the API does; only a live call is what it does. The code in
 * `src/twenty/fields.ts` (and the keeper's own copy in `services/keeper/lib/connectors.ts`) believes:
 *   - each field has `name`, `label`, `type` and an object name at `objectMetadata.nameSingular`;
 *   - a SELECT field carries `options`, each with a `value` (the stored text) and a `label`;
 *   - the outreach state field on a person is a SELECT whose values are the six states.
 *
 * It prints counts, field names and option VALUES of person fields of kind SELECT. It prints no
 * record and no key. NOT part of `pnpm test`: it needs the CRM key. Run it where the chief of staff
 * runs, by hand, whenever the reading changes (see twenty-org-number.live.mts for how to run one):
 *
 *   tsx packages/crm/tests/live/twenty-field-mapping.live.mts
 *
 * Read-only: one GET.
 */
import { listTwentyFields } from "../../src/twenty/fields.js";
import { fieldMapping } from "../../src/field-mapping.js";

const fields = await listTwentyFields();
console.log(`fields read: ${fields.length} (person ${fields.filter((f) => f.object === "person").length}, company ${fields.filter((f) => f.object === "company").length})`);
for (const f of fields.filter((x) => x.object === "person" && x.options)) {
  console.log(`- person.${f.name} (${f.kind}): options=[${f.options!.map((o) => o.value).join(", ")}]`);
}
const m = fieldMapping();
const has = (object: string, name?: string) => (name ? fields.some((f) => f.object === object && f.name === name) : false);
console.log(`orgNumber field present:        ${has("company", m.orgNumber)}`);
console.log(`doNotContact field present:     ${has("person", m.doNotContact)}`);
console.log(`doNotContactReason present:     ${has("person", m.doNotContactReason)}`);
console.log(`outreachState field present:    ${has("person", m.outreachState?.field)}`);
