// Read a single CRM person by record id. Read-only, through the connected CRM.
//
// "Not found" is a normal, expected outcome, so it stays a returned value. A CrmUnavailableError
// (network failure, non-404 HTTP error) propagates: a backend failure is not a valid tool result.
import { defineTool } from "eve/tools";
import { z } from "zod";

import { connectedCrm } from "@lares/crm";

export default defineTool({
  description:
    "Read a CRM person by record id — read-only call to the connected CRM. Returns " +
    "name, emails, role, LinkedIn, and the linked company id — or a not-found note (a " +
    "real, expected outcome). CrmUnavailableError is thrown only on a genuine " +
    "transport/HTTP failure against the CRM.",
  inputSchema: z.object({ recordId: z.string() }),
  async execute({ recordId }) {
    return connectedCrm().contacts.getPerson(recordId);
  },
});
