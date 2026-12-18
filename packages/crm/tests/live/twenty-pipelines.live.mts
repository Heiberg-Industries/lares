/**
 * tests/live/twenty-pipelines.live.mts — the LIVE check for what the pipeline reading believes the
 * Twenty metadata answers.
 *
 * A fixture is what we believe the API does; only a live call is what it does. `src/twenty/tracks.ts`
 * believes `GET /rest/metadata/fields` answers `{ data: { fields: [...] } }`, that each Opportunity
 * choice-list field carries `options` with a `value`, `label`, `id` and `position`, and that the
 * owner's pipeline field and the `stage` field are among them. (The run record in
 * twenty-field-mapping.live.mts says that route answered `data: [field]` on a real Twenty, so this
 * probe is expected to FAIL there until the reading is moved to the objects answer.)
 *
 * It prints the pipeline field name, the pipeline option values and the stage option values, and which
 * pipelines have a won and lost pair chosen. No record, no key. NOT part of `pnpm test`: it needs the
 * CRM key. Run it where the chief of staff runs, by hand:
 *
 *   tsx packages/crm/tests/live/twenty-pipelines.live.mts
 *
 * Read-only: GETs only. Exits non-zero when it reads no pipelines.
 *
 * Run record: not run yet.
 */
import { TwentyTracksHome } from "../../src/twenty/tracks.js";

const tracks = await new TwentyTracksHome().listTracks();
console.log(`pipelines read: ${tracks.length}`);
for (const t of tracks) {
  console.log(`- ${t.id}: stages=[${t.steps.join(", ")}] closing=[${t.closingSteps.join(", ")}]${t.note ? ` note="${t.note}"` : ""}`);
}
if (tracks.length === 0) {
  console.error("FAILED: read no pipelines");
  process.exit(1);
}
