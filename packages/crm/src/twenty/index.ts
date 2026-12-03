/** The Twenty adapter: the contract's one implementation today. */
import type { Crm, CrmCheckResult, CrmField } from "../contract.js";
import { twentyGet } from "./client.js";
import { TwentyTracksHome } from "./tracks.js";
import { listPeopleCapped } from "./people.js";
import { twentyExchangeSignals } from "./route.js";
import {
  createTwentyNote,
  fetchTwentyPerson,
  flagDoNotContact,
  setOutreachState,
  twentyCompanyByDomain,
  twentyCompanyForPerson,
  twentyLookup,
} from "./contacts.js";

export const TWENTY_ID = "twenty";

export function makeTwentyCrm(): Crm {
  return {
    id: TWENTY_ID,
    tracks: () => new TwentyTracksHome(),
    contacts: {
      search: twentyLookup,
      getPerson: fetchTwentyPerson,
      companyFor: twentyCompanyForPerson,
      companyByDomain: twentyCompanyByDomain,
      listPeople: (opts) => listPeopleCapped(opts),
      addNote: createTwentyNote,
    },
    extras: {
      outreachState: { set: setOutreachState },
      doNotContact: { flag: flagDoNotContact },
      deals: {
        create: (input) => new TwentyTracksHome().createOpportunity(input),
        setStage: (dealId, stage) => new TwentyTracksHome().setOpportunityStage(dealId, stage),
      },
      warmth: true,
      exchangeSignals: twentyExchangeSignals,
    },
    async listFields(): Promise<CrmField[]> {
      const body = await twentyGet<{ data?: { fields?: any[] } }>("/metadata/fields");
      const out: CrmField[] = [];
      for (const f of body?.data?.fields ?? []) {
        const object = String(f?.objectMetadata?.nameSingular ?? f?.objectName ?? "").toLowerCase();
        const kind = object === "person" ? "person" : object === "company" ? "company" : object === "opportunity" ? "deal" : null;
        if (kind && typeof f?.name === "string") out.push({ object: kind, name: f.name, label: String(f?.label ?? f.name), kind: String(f?.type ?? "") });
      }
      return out;
    },
    async check(): Promise<CrmCheckResult> {
      try {
        await twentyGet("/people?limit=1");
        return { ok: true };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : "the CRM could not be reached" };
      }
    },
  };
}
