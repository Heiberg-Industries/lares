/**
 * Twenty's own synced mail, calendar and deals, read to suggest pipeline moves (the contract's
 * `exchangeSignals` extra). Read-only: the write, once the owner approves, goes through the gated
 * track tools. Uses the client's generic `twentyGet` verb, so a failure surfaces as the same typed
 * CRM error every other read throws.
 */
import { twentyGet } from "./client.js";
import { CrmNotFoundError } from "../errors.js";
import { fieldMapping } from "../field-mapping.js";
import type {
  ExchangeCalendarEvent,
  ExchangeCalendarParticipant,
  ExchangeDeal,
  ExchangeMessage,
  ExchangeMessageParticipant,
  ExchangeSignals,
} from "../contract.js";

/** List message participants created after `sinceIso`. Default limit 100. */
export async function listRecentMessageParticipants(sinceIso: string, limit = 100): Promise<ExchangeMessageParticipant[]> {
  const path = `/messageParticipants?filter=createdAt[gt]:${encodeURIComponent(sinceIso)}&orderBy=createdAt[AscNullsLast]&limit=${limit}`;
  const res = await twentyGet<{ data?: { messageParticipants?: any[] } }>(path);
  return (res?.data?.messageParticipants ?? []).map((r) => ({
    personId: r?.personId ?? null,
    messageId: r?.messageId ?? "",
    handle: r?.handle ?? "",
    role: r?.role ?? "",
    createdAt: r?.createdAt ?? "",
  }));
}

/** List calendar event participants created after `sinceIso`. Default limit 100. */
export async function listRecentCalendarParticipants(sinceIso: string, limit = 100): Promise<ExchangeCalendarParticipant[]> {
  const path = `/calendarEventParticipants?filter=createdAt[gt]:${encodeURIComponent(sinceIso)}&orderBy=createdAt[AscNullsLast]&limit=${limit}`;
  const res = await twentyGet<{ data?: { calendarEventParticipants?: any[] } }>(path);
  return (res?.data?.calendarEventParticipants ?? []).map((r) => ({
    personId: r?.personId ?? null,
    calendarEventId: r?.calendarEventId ?? "",
    handle: r?.handle ?? "",
    isOrganizer: r?.isOrganizer ?? false,
    createdAt: r?.createdAt ?? "",
  }));
}

/** Fetch a single message by id. */
export async function getMessage(id: string): Promise<ExchangeMessage> {
  const res = await twentyGet<{ data?: { message?: any } }>(`/messages/${id}`);
  const m = res?.data?.message ?? {};
  return { subject: m?.subject ?? "", text: m?.text ?? "", receivedAt: m?.receivedAt ?? "" };
}

/** Fetch a single calendar event by id. */
export async function getCalendarEvent(id: string): Promise<ExchangeCalendarEvent> {
  const res = await twentyGet<{ data?: { calendarEvent?: any } }>(`/calendarEvents/${id}`);
  const e = res?.data?.calendarEvent ?? {};
  return { title: e?.title ?? "", description: e?.description ?? "", startsAt: e?.startsAt ?? "" };
}

/** List opportunities where this person is the point of contact. `brand` is the deal's pipeline: the
 *  value of the field the owner chose to split pipelines (the same one the tracks adapter reads), or
 *  "" when no pipeline field is chosen. */
export async function listOpportunitiesForPerson(personId: string, limit = 50, env: NodeJS.ProcessEnv = process.env): Promise<ExchangeDeal[]> {
  const chosen = fieldMapping(env).pipelines?.field;
  const field = chosen && chosen !== "stage" ? chosen : undefined;
  const path = `/opportunities?filter=pointOfContactId[eq]:${encodeURIComponent(personId)}&limit=${limit}`;
  const res = await twentyGet<{ data?: { opportunities?: any[] } }>(path);
  return (res?.data?.opportunities ?? []).map((r) => {
    const pipeline = field ? r?.[field] : undefined;
    return {
      id: r?.id ?? "",
      name: r?.name ?? "",
      stage: r?.stage ?? "",
      brand: typeof pipeline === "string" ? pipeline : "",
    };
  });
}

/** Fetch a person's display name ("First Last"), or null when the person is missing or has
 *  no name — the engine falls back to the email handle in that case. A 404 (person deleted
 *  between the participant scan and this read) is "no name", not a scan-aborting failure. */
export async function getPersonName(personId: string): Promise<string | null> {
  let res: { data?: { person?: { name?: { firstName?: string; lastName?: string } } } };
  try {
    res = await twentyGet(`/people/${personId}`);
  } catch (err) {
    if (err instanceof CrmNotFoundError) return null;
    throw err;
  }
  const name = res?.data?.person?.name;
  const full = [name?.firstName, name?.lastName].filter(Boolean).join(" ").trim();
  return full === "" ? null : full;
}


export const twentyExchangeSignals: ExchangeSignals = {
  listRecentMessageParticipants,
  listRecentCalendarParticipants,
  getMessage,
  getCalendarEvent,
  listOpportunitiesForPerson,
  getPersonName,
};
