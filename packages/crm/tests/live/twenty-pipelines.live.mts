/**
 * tests/live/twenty-pipelines.live.mts — the LIVE check for what the pipeline reading in
 * `src/twenty/tracks.ts` believes Twenty answers.
 *
 * A fixture is what we believe the API does; only a live call is what it does. The reading believes:
 *   - `GET /rest/metadata/objects` answers `{ data: [object, ...], pageInfo }`, paged, and the object
 *     whose `nameSingular` is `opportunity` carries a `fields` array (the same answer the field
 *     drop-downs read, whose shape twenty-field-mapping.live.mts confirmed);
 *   - the owner's pipeline field and `stage` are choice-list fields there, each option with a string
 *     `value` and a `label`, and a numeric `position` giving the order (without one, the answer's order);
 *   - `GET /rest/opportunities?filter=<field>[eq]:<value>` filters deals on the owner's pipeline field,
 *     and each deal carries that field and `stage` by name.
 *
 * It prints the pipeline field name, each pipeline's option value, its stage values, its won and lost
 * stages, its note, and how many open deals it lists. No record, no key. NOT part of `pnpm test`: it
 * needs the CRM key. Run it where the chief of staff runs, by hand (see twenty-org-number.live.mts):
 *
 *   tsx packages/crm/tests/live/twenty-pipelines.live.mts
 *
 * Read-only: GETs only. Exits non-zero when it reads no pipelines. Compare the open deal counts with
 * what the CRM shows for each pipeline: a count of 0 where the CRM shows open deals means the filter or
 * the field name on a deal is not what the reading believes.
 *
 * Run record, 18 Dec 2026, against a real Twenty workspace, read-only: the deal object's pipeline
 * field was a choice list with 6 options and `stage` one with 7; 6 pipelines read, each with its 7
 * stages in order; with no won and lost stage chosen, each listed 0 open deals and carried the note
 * asking for both, as designed. A separate raw read of `/rest/opportunities?filter=<field>[eq]:<value>`
 * per pipeline returned 26 deals in all, every one carrying that pipeline's value and a `stage`;
 * none came from another pipeline.
 */
import { TwentyTracksHome } from "../../src/twenty/tracks.js";
import { fieldMapping } from "../../src/field-mapping.js";

const home = new TwentyTracksHome();
console.log(`pipeline field: ${fieldMapping().pipelines?.field ?? "(none chosen)"}`);
const tracks = await home.listTracks();
console.log(`pipelines read: ${tracks.length}`);
for (const t of tracks) {
  const items = await home.listItems(t.id);
  console.log(`- ${t.id}: stages=[${t.steps.join(", ")}] won/lost=[${t.closingSteps.join(", ")}] open deals=${items.length}${t.note ? ` note="${t.note}"` : ""}`);
}
if (tracks.length === 0) {
  console.error("FAILED: read no pipelines");
  process.exit(1);
}
