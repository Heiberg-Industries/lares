// Read the company linked to a CRM person, by the person's record id. Read-only, through the
// connected CRM. Three distinct "no company" outcomes (person not found, no linked company, a
// dangling company id) are all valid results and come back as the same typed note.
import { defineTool } from "eve/tools";
import { z } from "zod";

import { connectedCrm, type CrmCompany, type CrmCompanyNotFound } from "@lares/crm";

export default defineTool({
  description:
    "Read the company linked to a CRM person (by the person's record id) — read-only " +
    "call to the connected CRM. Returns name, domain, org number — or a no-company note (a " +
    "real, expected outcome: the person may not exist, have no linked company, or point at " +
    "a company record that no longer exists). CrmUnavailableError is thrown only on a " +
    "genuine transport/HTTP failure against the CRM.",
  inputSchema: z.object({ recordId: z.string() }),
  async execute({ recordId }): Promise<CrmCompany | CrmCompanyNotFound> {
    return connectedCrm().contacts.companyFor(recordId);
  },
});
