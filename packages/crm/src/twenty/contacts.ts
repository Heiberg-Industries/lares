/**
 * Twenty's contacts side: look up, read, list, note. Every Twenty REST path and field name for
 * people and companies lives in this adapter, behind the ContactsHome contract (../contract.ts).
 *
 * Moved verbatim from the chief of staff's twenty_* tool files; the tools are now thin callers.
 */
import { twentyGet, twentyPatch, twentyPost } from "./client.js";
import { CrmNotFoundError } from "../errors.js";
import { crmWrite } from "../write.js";
import type { OutreachState } from "../field-mapping.js";
import { onRecord, personFieldNames, resolveMapping, sayOnce } from "./mapping.js";
import { FIELD_GONE } from "../field-mapping.js";
import type {
  CrmCompany,
  CrmCompanyLite,
  CrmCompanyNotFound,
  CrmLookupResult,
  CrmNoteInput,
  CrmPerson,
  CrmPersonLite,
  CrmPersonNotFound,
  OutreachStateResult,
} from "../contract.js";


export interface LookupQuery {
  kind: "people-email" | "people-name" | "company-name";
  path: string;
}

const MAX_NAME_TOKENS = 4;
const MAX_SUB_QUERIES = 10;
const MAX_PEOPLE = 10;
const PER_QUERY_LIMIT = 20;

/** Lowercase, strip accents; letters that do not decompose are spelled out. */
export function foldName(s: string): string {
  return s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/ø/g, "o")
    .replace(/æ/g, "ae")
    .replace(/ß/g, "ss");
}

/** Name tokens worth searching: letters only, two or more of them, at most four. */
function nameTokens(term: string): string[] {
  const out: string[] = [];
  for (const raw of term.normalize("NFC").split(/[^\p{L}]+/u)) {
    const tok = raw.toLowerCase();
    if (tok.length >= 2 && !out.includes(tok)) out.push(tok);
    if (out.length === MAX_NAME_TOKENS) break;
  }
  return out;
}

/** Consonants a-z stay; every vowel and every other letter becomes the one-character
 *  wildcard `_`, so "gluck" and "glück" both give `gl_ck`. */
function accentPattern(token: string): string {
  return [...token].map((ch) => (/[b-df-hj-np-tv-xz]/.test(ch) ? ch : "_")).join("");
}

/** The original, narrow builder: first token on firstName, last token on lastName, literal
 *  ilike, limit 5. Note linking needs "exactly one person", so it must not use the wider
 *  accent-tolerant queries below. */
export function buildStrictPersonQueries(term: string): LookupQuery[] {
  const t = term.trim();
  if (!t) return [];
  const enc = (s: string) => encodeURIComponent(s);
  if (t.includes("@")) {
    return [{ kind: "people-email", path: `/people?filter=emails.primaryEmail[eq]:${enc(t)}&limit=5` }];
  }
  const tokens = t.split(/\s+/);
  const first = tokens[0]!;
  const last = tokens[tokens.length - 1]!;
  return [
    { kind: "people-name", path: `/people?filter=name.firstName[ilike]:${enc(`%${first}%`)}&limit=5` },
    { kind: "people-name", path: `/people?filter=name.lastName[ilike]:${enc(`%${last}%`)}&limit=5` },
    { kind: "company-name", path: `/companies?filter=name[ilike]:${enc(`%${t}%`)}&limit=5` },
  ];
}

/** Pure: turn a free-text term into the REST sub-queries to try (at most ten). */
export function buildLookupQueries(term: string): LookupQuery[] {
  const t = term.trim();
  if (!t) return [];
  const enc = (s: string) => encodeURIComponent(s);
  if (t.includes("@")) {
    const local = t.slice(0, t.indexOf("@"));
    const queries: LookupQuery[] = [
      { kind: "people-email", path: `/people?filter=emails.primaryEmail[eq]:${enc(t)}&limit=5` },
    ];
    if (local) {
      queries.push({
        kind: "people-email",
        path: `/people?filter=emails.primaryEmail[ilike]:${enc(`${local}@%`)}&limit=${PER_QUERY_LIMIT}`,
      });
    }
    return queries;
  }
  const toks = nameTokens(t);
  const q = (field: string, pat: string): LookupQuery => ({
    kind: "people-name",
    path: `/people?filter=name.${field}[ilike]:${enc(`%${pat}%`)}&limit=${PER_QUERY_LIMIT}`,
  });
  // Literal spellings first, so an exact spelling is never crowded out by the wildcard ones.
  const names: LookupQuery[] = [];
  for (const tok of toks) names.push(q("firstName", tok), q("lastName", tok));
  // Then accent-tolerant patterns, for tokens of 4+ letters whose pattern differs, longest first.
  const wild = toks
    .filter((tok) => tok.length >= 4 && accentPattern(tok) !== tok)
    .sort((a, b) => b.length - a.length);
  for (const tok of wild) names.push(q("firstName", accentPattern(tok)), q("lastName", accentPattern(tok)));
  return [
    ...names.slice(0, MAX_SUB_QUERIES - 1),
    { kind: "company-name", path: `/companies?filter=name[ilike]:${enc(`%${t}%`)}&limit=${PER_QUERY_LIMIT}` },
  ];
}

/** How many of the term's tokens appear in this person's folded name or email. */
function matchScore(tokens: string[], p: CrmPersonLite): number {
  const hay = foldName(`${p.name} ${p.email ?? ""}`);
  return tokens.filter((tok) => hay.includes(tok)).length;
}

function mapPerson(r: any): CrmPersonLite {
  const fn = r?.name?.firstName ?? "";
  const ln = r?.name?.lastName ?? "";
  return {
    id: r?.id ?? "",
    name: `${fn} ${ln}`.trim() || (r?.emails?.primaryEmail ?? "(unnamed)"),
    email: r?.emails?.primaryEmail ?? null,
    companyId: r?.companyId ?? null,
  };
}

function mapCompany(r: any): CrmCompanyLite {
  const name = typeof r?.name === "string" ? r.name : (r?.name?.text ?? "");
  return { id: r?.id ?? "", name };
}

/** Shared with `lib/person-sources.ts` (person_lookup's `crm` source) so neither
 *  re-implements this fetch loop. */
export async function twentyLookup(term: string): Promise<CrmLookupResult> {
  const out: CrmLookupResult = { people: [], companies: [] };
  const t = term.trim();
  if (!t) return out;
  const seenPeople = new Set<string>();
  const seenCompanies = new Set<string>();
  for (const q of buildLookupQueries(t)) {
    const body = await twentyGet<{ data?: Record<string, any[]> }>(q.path);
    if (q.kind === "company-name") {
      for (const c of body?.data?.companies ?? []) {
        const m = mapCompany(c);
        if (m.id && !seenCompanies.has(m.id)) {
          seenCompanies.add(m.id);
          out.companies.push(m);
        }
      }
    } else {
      for (const p of body?.data?.people ?? []) {
        const m = mapPerson(p);
        if (m.id && !seenPeople.has(m.id)) {
          seenPeople.add(m.id);
          out.people.push(m);
        }
      }
    }
  }
  const tokens = t.includes("@")
    ? [foldName(t), foldName(t.slice(0, t.indexOf("@")))].filter(Boolean)
    : nameTokens(t).map(foldName);
  out.people = out.people
    .map((p, i) => ({ p, i, score: matchScore(tokens, p) }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, MAX_PEOPLE)
    .map((x) => x.p);
  return out;
}



/** Shared with `crm_company_for_person.ts` so it doesn't re-implement this fetch. */
export async function fetchTwentyPerson(
  recordId: string,
): Promise<CrmPerson | CrmPersonNotFound> {
  let body: { data?: { person?: any } };
  try {
    body = await twentyGet<{ data?: { person?: any } }>(`/people/${recordId}`);
  } catch (err) {
    if (err instanceof CrmNotFoundError) return { ok: false, reason: "not found" };
    throw err;
  }
  const r = body?.data?.person;
  if (!r) return { ok: false, reason: "not found" };
  const primary = r?.emails?.primaryEmail ?? null;
  return {
    recordId: r?.id ?? recordId,
    firstName: r?.name?.firstName ?? "",
    lastName: r?.name?.lastName ?? "",
    emails: primary ? [primary] : [],
    role: r?.jobTitle ?? null,
    linkedinUrl: r?.linkedinLink?.primaryLinkUrl ?? null,
    companyId: r?.companyId ?? null,
  };
}



/** The organisation number, from the company field the owner chose on the CRM page (`field` is null when none is,
 *  or the chosen one is gone: no number is then read). Twenty has no standard field; each CRM names its own. */
function orgNumberOf(company: any, field: string | null): string | null {
  if (!field || !onRecord(company, field, "The organisation number")) return null;
  const value = company?.[field];
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** Shared with `lib/person-sources.ts` (person_lookup's `company` source) so it doesn't
 *  re-implement this two-step fetch. */
export async function twentyCompanyForPerson(recordId: string): Promise<CrmCompany | CrmCompanyNotFound> {
  const person = await fetchTwentyPerson(recordId);
  if ("ok" in person) return { ok: false, reason: "no linked company" };
  if (!person.companyId) return { ok: false, reason: "no linked company" };

  let body: { data?: { company?: any } };
  try {
    body = await twentyGet<{ data?: { company?: any } }>(`/companies/${person.companyId}`);
  } catch (err) {
    if (err instanceof CrmNotFoundError) return { ok: false, reason: "no linked company" };
    throw err;
  }
  const c = body?.data?.company;
  if (!c) return { ok: false, reason: "no linked company" };
  const { orgNumber } = resolveMapping();
  return {
    recordId: c?.id ?? person.companyId,
    name: typeof c?.name === "string" ? c.name : (c?.name?.text ?? ""),
    domain: c?.domainName?.primaryLinkUrl ?? c?.domainName ?? null,
    orgNumber: orgNumberOf(c, orgNumber),
  };
}

/**
 * The CRM company matched BY MAIL DOMAIN, for person_lookup's organisation stage.
 *
 * Lives beside `twentyCompanyForPerson` rather than in `crm_lookup.ts` because it answers a
 * COMPANY question, and because `buildLookupQueries` deliberately matches companies by NAME
 * substring only: handing it "atbridgeco.example" searches for a company literally called
 * "atbridgeco.example", finds nothing, and that nothing then reads as "the CRM does not know them".
 *
 * `domainName` is a Twenty LINKS composite, so the filter addresses its subfield exactly the way
 * `buildLookupQueries` addresses `emails.primaryEmail`. Matching is `ilike` on a contained
 * substring: the stored value is usually a URL (`https://atbridgeco.example`), not a bare host.
 *
 * An empty result is a real answer — the CRM holds no company on that domain — and returns null.
 * Only a genuine `CrmUnavailableError` propagates: the organisation stage must be able to tell
 * "asked, nobody there" from "could not ask".
 *
 * HOST VERIFICATION. The `ilike` is a SUBSTRING match, so a query for `bridgeco.example` matches a stored
 * `https://atbridgeco.example` and hands back the wrong company under the right name. Every candidate is
 * therefore host-verified here: the stored URL's host must BE the queried domain or a subdomain of
 * it (`www.northwind.example` passes, `atbridgeco.example` for `bridgeco.example` does not). The query asks for several
 * rather than one so a coincidental substring hit cannot crowd out the real record behind it, and
 * a company whose host cannot be read at all is rejected rather than assumed — an unverifiable
 * match is not a match.
 */
function hostMatches(stored: string | null | undefined, domain: string): boolean {
  if (!stored) return false;
  const raw = String(stored).trim().toLowerCase();
  if (!raw) return false;
  // Stored values are usually URLs but not always — fall back to treating it as a bare host.
  let host: string;
  try {
    host = new URL(raw.includes("://") ? raw : `https://${raw}`).hostname;
  } catch {
    host = raw.split("/")[0] ?? "";
  }
  return host === domain || host.endsWith(`.${domain}`);
}

export async function twentyCompanyByDomain(domain: string): Promise<CrmCompany | null> {
  const d = domain.trim().toLowerCase();
  if (!d) return null;
  const { orgNumber } = resolveMapping();
  const body = await twentyGet<{ data?: { companies?: any[] } }>(
    `/companies?filter=domainName.primaryLinkUrl[ilike]:${encodeURIComponent(`%${d}%`)}&limit=5`,
  );
  for (const c of body?.data?.companies ?? []) {
    const stored = c?.domainName?.primaryLinkUrl ?? c?.domainName ?? null;
    if (!hostMatches(stored, d)) continue;
    return {
      recordId: c?.id ?? "",
      name: typeof c?.name === "string" ? c.name : (c?.name?.text ?? ""),
      domain: stored,
      orgNumber: orgNumberOf(c, orgNumber),
    };
  }
  return null;
}


const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Twenty wraps create responses under data.<verb> — pull the first object with a string id. */
function extractId(res: unknown): string | undefined {
  const data = (res as { data?: Record<string, unknown> })?.data;
  if (data && typeof data === "object") {
    for (const v of Object.values(data)) {
      if (v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string") {
        return (v as { id: string }).id;
      }
    }
  }
  return undefined;
}

/**
 * Resolve a free-text target to a single person id, or undefined if 0/ambiguous. `swallowErrors`
 * (default true) folds a lookup failure into
 * "didn't resolve" — correct for the default best-effort LINKING use (the note already
 * exists; a lookup hiccup must not surface as this tool failing). `requireResolvedPerson`
 * below passes `false`: there, "Twenty is down" and "this person genuinely isn't in the CRM"
 * must stay distinguishable — the first is an infrastructure failure the caller needs to see
 * and alert on, the second is a normal, silent skip.
 */
async function resolvePersonId(target: string, opts?: { swallowErrors?: boolean }): Promise<string | undefined> {
  const swallowErrors = opts?.swallowErrors ?? true;
  if (UUID_RE.test(target)) return target;
  const seen = new Set<string>();
  for (const q of buildStrictPersonQueries(target)) {
    if (q.kind === "company-name") continue;
    try {
      const body = await twentyGet<{ data?: { people?: any[] } }>(q.path);
      for (const p of body?.data?.people ?? []) if (p?.id) seen.add(p.id);
    } catch (err) {
      if (!swallowErrors) throw err;
      // Best-effort linking only — see file header.
    }
  }
  return seen.size === 1 ? [...seen][0] : undefined;
}


/**
 * The core behaviour, extracted so it has exactly one implementation with two callers: this
 * tool's gated `execute` below, and `meeting_followup_send.ts`'s post-send logging. Carries
 * no approval check of its own — each caller is responsible for deciding whether one is
 * needed (this tool always does; the follow-up send treats the human's approval on the email itself
 * as covering the note, per that file's header comment). Returns `null` only in the
 * `requireResolvedPerson` case, when nothing was created.
 */
export async function createTwentyNote(
  { target, body, title, requireResolvedPerson }: CrmNoteInput,
): Promise<{ id: string } | null> {
  const trimmedBody = body.trim();
  if (!trimmedBody) throw new Error("Twenty note: empty body");
  const noteTitle = (title ?? "").trim() || trimmedBody.slice(0, 60) || "Note from the agent";
  const trimmedTarget = target.trim();

  if (requireResolvedPerson) {
    // swallowErrors: false. A lookup failure here must propagate (Twenty being down is not
    // the same fact as "this recipient isn't in the CRM") so the caller's own containment
    // sees it as a real failure rather than a silent, indistinguishable skip.
    const personId = trimmedTarget ? await resolvePersonId(trimmedTarget, { swallowErrors: false }) : undefined;
    if (!personId) return null;
    const noteRes = await twentyPost<unknown>("/notes", { title: noteTitle, bodyV2: { markdown: trimmedBody } });
    const noteId = extractId(noteRes);
    if (!noteId) throw new Error("Twenty note: no id in create response");
    await twentyPost("/noteTargets", { noteId, targetPersonId: personId });
    return { id: noteId };
  }

  // The default path: `crm_note`'s own `execute` always takes it.
  const noteRes = await twentyPost<unknown>("/notes", { title: noteTitle, bodyV2: { markdown: trimmedBody } });
  const noteId = extractId(noteRes);
  if (!noteId) throw new Error("Twenty note: no id in create response");

  const personId = trimmedTarget ? await resolvePersonId(trimmedTarget) : undefined;
  if (personId) await twentyPost("/noteTargets", { noteId, targetPersonId: personId });

  return { id: noteId };
}


/** Outreach state: read-before-write. `expectedPrevious` OMITTED means "no assertion, just set it";
 *  an explicit `null` asserts "must currently be unset". A mismatch skips the write, so a person's
 *  manual edit is never clobbered. The field and its values are the owner's choice on the CRM page; with
 *  none chosen, or a state with no value, nothing is written and the answer says so in plain words. */
export async function setOutreachState(
  recordId: string,
  state: string,
  expectedPrevious?: string | null,
): Promise<OutreachStateResult> {
  const { outreach, off } = resolveMapping();
  if (!outreach) return { ok: false, reason: "not_mapped", message: off.outreachState ?? "Outreach state is not used." };
  const crmValue = outreach.identity ? state : outreach.toCrm[state.toUpperCase() as OutreachState];
  if (crmValue === undefined)
    return { ok: false, reason: "not_mapped", message: `The state ${state} has no value chosen for it on the CRM page, so it is not written.` };
  let body: { data?: { person?: any } };
  try {
    body = await twentyGet<{ data?: { person?: any } }>(`/people/${recordId}`);
  } catch (err) {
    if (err instanceof CrmNotFoundError) return { ok: false, reason: "not_found" };
    throw err;
  }
  const person = body?.data?.person;
  if (!person) return { ok: false, reason: "not_found" };
  if (!onRecord(person, outreach.field, "Outreach state"))
    return { ok: false, reason: "not_mapped", message: FIELD_GONE("Outreach state") };
  if (expectedPrevious !== undefined) {
    const raw = person[outreach.field];
    const current = typeof raw === "string" ? (outreach.fromCrm.get(raw) ?? raw) : null;
    if (current !== expectedPrevious) return { ok: true, skipped: true, reason: "rep_edit_detected" };
  }
  await crmWrite(() => twentyPatch(`/people/${recordId}`, { [outreach.field]: crmValue }));
  return { ok: true };
}

/** The do-not-contact flag is a BOOLEAN set here; its reason is a TEXT field, set only when one is chosen. */
export async function flagDoNotContact(
  recordId: string,
  reason: string,
): Promise<{ ok: true } | { ok: false; reason: "not_mapped"; message: string }> {
  const { doNotContact, doNotContactReason, off } = resolveMapping();
  if (!doNotContact) return { ok: false, reason: "not_mapped", message: off.doNotContact ?? "Do-not-contact is not used." };
  // Nothing is read first, so ask the CRM whether the chosen fields are still there. A gone reason drops only the reason.
  const there = await personFieldNames();
  if (there && !there.has(doNotContact)) {
    sayOnce(FIELD_GONE("Do-not-contact"));
    return { ok: false, reason: "not_mapped", message: FIELD_GONE("Do-not-contact") };
  }
  const reasonField = doNotContactReason && (!there || there.has(doNotContactReason)) ? doNotContactReason : null;
  if (doNotContactReason && !reasonField) sayOnce(FIELD_GONE("The do-not-contact reason"));
  await crmWrite(() =>
    twentyPatch(`/people/${recordId}`, { [doNotContact]: true, ...(reasonField ? { [reasonField]: reason } : {}) }),
  );
  return { ok: true };
}
