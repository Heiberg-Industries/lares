/**
 * The paged `listPeople` capability — the ONE place allowed to call it directly.
 *
 * There is deliberately no `listPeople` tool ("the full-contact-dump guard"):
 * handing the model a raw dump of every CRM person is exactly the surface the
 * `commercial_who_to_contact` tool exists to gate — it pulls the full universe here, then
 * filters/scores/ranks it down to a handful of names before anything reaches a model.
 *
 * One function holds the per-page REST call, the field mapping and the paging loop (the
 * 2000-record cap), since chief-of-staff has no integration-registry layer.
 */
import { twentyGet } from "./client.js";
import type { CrmListedPerson } from "../contract.js";
import { onRecord, resolveMapping, type ResolvedMapping } from "./mapping.js";

interface ListPeoplePage {
  data?: { people?: Record<string, unknown>[] };
  pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
}

function mapPerson(r: Record<string, any>, map: ResolvedMapping): CrmListedPerson {
  const rawState = map.outreach && onRecord(r, map.outreach.field, "Outreach state") ? r?.[map.outreach.field] : null;
  const fn = r?.name?.firstName ?? "";
  const ln = r?.name?.lastName ?? "";
  return {
    id: r?.id ?? "",
    name: `${fn} ${ln}`.trim() || (r?.emails?.primaryEmail ?? "(unnamed)"),
    email: r?.emails?.primaryEmail ?? null,
    companyId: r?.companyId ?? null,
    companyName: null,
    warmth: r?.strength ?? null,
    lastContactedAt: r?.lastContactedAt ?? null,
    brand: r?.brand ?? null,
    outreachState: typeof rawState === "string" ? (map.outreach?.fromCrm.get(rawState) ?? rawState) : null,
    doNotContact: map.doNotContact && onRecord(r, map.doNotContact, "Do-not-contact") ? r?.[map.doNotContact] === true : false,
    source: r?.createdBy?.source ?? null,
    hasLinkedin: !!r?.linkedinLink?.primaryLinkUrl,
    hasPhone: !!r?.phones?.primaryPhoneNumber,
  };
}

/**
 * List CRM people with the commercial radar's signal fields, paging with Twenty's
 * `starting_after` cursor convention until the cursor runs out or `cap` is reached (default
 * 2000, the hard fan-out cap). A genuine Twenty failure
 * (`CrmUnavailableError`) on any page propagates — it is not swallowed into a partial
 * result, so a partial list can never look like a complete one.
 */
export async function listPeopleCapped(opts: { cap?: number; pageSize?: number } = {}): Promise<CrmListedPerson[]> {
  const cap = opts.cap ?? 2000;
  const pageSize = opts.pageSize ?? 60;
  const map = resolveMapping();
  const all: CrmListedPerson[] = [];
  let cursor: string | undefined;
  for (;;) {
    const path = cursor
      ? `/people?limit=${pageSize}&starting_after=${encodeURIComponent(cursor)}`
      : `/people?limit=${pageSize}`;
    const page = await twentyGet<ListPeoplePage>(path);
    const records = page?.data?.people ?? [];
    for (const r of records) all.push(mapPerson(r, map));
    const nextCursor = page?.pageInfo?.hasNextPage && page?.pageInfo?.endCursor ? page.pageInfo.endCursor : null;
    if (!nextCursor || all.length >= cap) break;
    cursor = nextCursor;
  }
  return all.slice(0, cap);
}
