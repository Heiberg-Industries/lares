// Look up a CRM person or company by name/email. Read-only, through the connected CRM.
//
// The matching rules (every name token on both name fields, accents tolerated, de-duplicated and
// ranked, cut to ten) live in the CRM adapter; this tool only asks. A failed sub-query is never
// folded into a "warnings" field: a genuine "the CRM is down" must propagate, not hide in a field
// the model may never read.
import { defineTool } from "eve/tools";
import { z } from "zod";

import { connectedCrm } from "@lares/crm";

export default defineTool({
  description:
    "Look up a CRM record — read-only call to the connected CRM. Matches people by " +
    "ANY name token (first or last name, extra or misspelt middle names are fine), " +
    "tolerates accents (Müller finds Muller), or by email address / the part before the @, " +
    "and companies by name substring. Returns at most ten deduplicated candidates (id, " +
    "name, email/domain), best match first. An empty result is a " +
    "real answer (no matching records); CrmUnavailableError is thrown only on a genuine " +
    "transport/HTTP failure against the CRM.",
  inputSchema: z.object({ name: z.string() }),
  async execute({ name }) {
    return connectedCrm().contacts.search(name);
  },
});
