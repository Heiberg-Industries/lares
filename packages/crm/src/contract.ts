/**
 * The CRM contract. Every caller asks "the connected CRM" through these types; only an adapter
 * (one folder per CRM, today `twenty/`) knows a vendor's paths, field names and limits.
 *
 * Two homes, both given by the connected CRM:
 *  - `tracks`: pipelines and stages (`TracksHome`, ADR-0024), plus deals for a person across all
 *    pipelines.
 *  - `contacts`: people and companies (`ContactsHome`).
 *
 * Rules every adapter keeps:
 *  - Stage ids are scoped to their pipeline: the same stage id may exist in two pipelines.
 *  - `createTrack` and `setSteps` refuse on a CRM home; the CRM owns its pipelines.
 *  - Errors are `CrmUnavailableError` (down), `CrmNotAuthorisedError`, `CrmRateLimitedError` and
 *    `CrmNotFoundError`, with no key and no full address in the text. A 429 is retried a little,
 *    then surfaces as rate limited so a scan can defer.
 *  - Every mutation goes through `crmWrite` (./write.ts).
 */
import type { FindWhoResult, TracksHome } from "@lares/agent-kit/tracks";

export interface CrmPersonLite {
  id: string;
  name: string;
  email: string | null;
  companyId: string | null;
}
export interface CrmCompanyLite {
  id: string;
  name: string;
}
export interface CrmLookupResult {
  people: CrmPersonLite[];
  companies: CrmCompanyLite[];
}

export interface CrmPerson {
  recordId: string;
  firstName: string;
  lastName: string;
  emails: string[];
  role: string | null;
  linkedinUrl: string | null;
  companyId: string | null;
}
export type CrmPersonNotFound = { ok: false; reason: "not found" };

export interface CrmCompany {
  recordId: string;
  name: string;
  domain: string | null;
  orgNumber: string | null;
}
export type CrmCompanyNotFound = { ok: false; reason: "no linked company" };

/** One person as `listPeople` returns them: the signals the commercial radar scores on. The fields
 *  after `companyName` are extras; an adapter without them leaves them null or false. */
export interface CrmListedPerson {
  id: string;
  name: string;
  email: string | null;
  companyId: string | null;
  /** Always null: callers join through companyId when they need a name. */
  companyName: string | null;
  /** Extra `warmth`: how strong the relationship is, as the CRM's own scoring writes it. */
  warmth: string | null;
  lastContactedAt: string | null;
  brand: string | null;
  /** Extra `outreachState`: the outreach state machine value. */
  outreachState: string | null;
  /** Extra `doNotContact`. */
  doNotContact: boolean;
  /** How the record came to exist ("EMAIL", "MANUAL", "IMPORT", ...), for the junk classifier. */
  source: string | null;
  hasLinkedin: boolean;
  hasPhone: boolean;
}

export interface CrmNoteInput {
  /** A person id, or a name/email to resolve to exactly one person. */
  target: string;
  body: string;
  title?: string;
  /** When true, skip creating the note entirely unless the target resolves to exactly one person. */
  requireResolvedPerson?: boolean;
}

export type OutreachStateResult =
  | { ok: true; skipped?: true; reason?: "rep_edit_detected" }
  | { ok: false; reason: "not_found" }
  /** No CRM field is chosen for this on the CRM page, or the chosen one is gone. `message` says so in plain words. */
  | { ok: false; reason: "not_mapped"; message: string };

export interface ContactsHome {
  /** Find people and companies by name, email or the part before the @. At most ten people. */
  search(term: string): Promise<CrmLookupResult>;
  getPerson(recordId: string): Promise<CrmPerson | CrmPersonNotFound>;
  companyFor(personId: string): Promise<CrmCompany | CrmCompanyNotFound>;
  /** The company on a mail domain, host-verified, or null when the CRM holds none. */
  companyByDomain(domain: string): Promise<CrmCompany | null>;
  /** Everybody, paged, up to `cap` (default 2000). A failure on any page propagates. */
  listPeople(opts?: { cap?: number; pageSize?: number }): Promise<CrmListedPerson[]>;
  /** Log a note on a person. Returns null only in the `requireResolvedPerson` case. */
  addNote(input: CrmNoteInput): Promise<{ id: string } | null>;
}

/** What a CRM can do beyond the contract. A missing extra means that feature is off. */
export interface CrmExtras {
  /** Set a person's outreach state (read-before-write). */
  outreachState?: { set(recordId: string, state: string, expectedPrevious?: string | null): Promise<OutreachStateResult> };
  doNotContact?: {
    flag(recordId: string, reason: string): Promise<{ ok: true } | { ok: false; reason: "not_mapped"; message: string }>;
  };
  /** Deals created and staged by their own exact ids (the gated deal tools). */
  deals?: {
    create(input: { name: string; brand: string; stage: string; pointOfContactId?: string; companyId?: string }): Promise<{ id: string }>;
    setStage(dealId: string, stage: string): Promise<void>;
  };
  /** `listPeople` carries a warmth value per person. */
  warmth?: true;
  /** The CRM's own synced mail and calendar, read to suggest pipeline moves. */
  exchangeSignals?: ExchangeSignals;
}

export interface ExchangeMessageParticipant {
  personId: string | null;
  messageId: string;
  handle: string;
  role: string;
  createdAt: string;
}
export interface ExchangeCalendarParticipant {
  personId: string | null;
  calendarEventId: string;
  handle: string;
  isOrganizer: boolean;
  createdAt: string;
}
export interface ExchangeMessage {
  subject: string;
  text: string;
  receivedAt: string;
}
export interface ExchangeCalendarEvent {
  title: string;
  description: string;
  startsAt: string;
}
export interface ExchangeDeal {
  id: string;
  name: string;
  stage: string;
  brand: string;
}
export interface ExchangeSignals {
  listRecentMessageParticipants(sinceIso: string, limit?: number): Promise<ExchangeMessageParticipant[]>;
  listRecentCalendarParticipants(sinceIso: string, limit?: number): Promise<ExchangeCalendarParticipant[]>;
  getMessage(id: string): Promise<ExchangeMessage>;
  getCalendarEvent(id: string): Promise<ExchangeCalendarEvent>;
  listOpportunitiesForPerson(personId: string, limit?: number): Promise<ExchangeDeal[]>;
  getPersonName(personId: string): Promise<string | null>;
}

/** A field the CRM holds on people, companies or deals, for the field-mapping drop-downs. */
export interface CrmField {
  object: "person" | "company" | "deal";
  name: string;
  label: string;
  kind: string;
  /** A select field's options, as the CRM stores them. Absent for any other kind of field. */
  options?: { value: string; label: string }[];
}

/** The connected CRM. */
export interface Crm {
  /** The adapter's id; also the home a track item lives in. */
  readonly id: string;
  tracks(): TracksHome;
  contacts: ContactsHome;
  extras: CrmExtras;
  listFields(): Promise<CrmField[]>;
  /** One harmless call: did Lares reach the CRM with this key? */
  check(): Promise<CrmCheckResult>;
}

export type CrmCheckResult = { ok: true } | { ok: false; reason: string };

export type { FindWhoResult };

/** The home name of the connected CRM. A home names the role, never the product, so a second CRM
 *  keeps the same gate: approvals, owner-only checks and board keys all ask `isCrmHome`. */
export const CRM_HOME = "crm";
export const isCrmHome = (home: unknown): boolean => home === CRM_HOME;
