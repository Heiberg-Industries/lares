// Propose a CRM note on a person. GATED WRITE: requires the owner to tap Approve on the card on every call.
//
// The note is created and, only when `target` resolves to exactly one person, linked to them; an
// ambiguous or unresolved target leaves it unlinked. The CRM adapter does the work (`addNote`);
// `meeting_followup_send.ts` calls the same `addNote` directly to log a touchpoint, because the
// owner's approval of the email covers it.
import { defineTool } from "eve/tools";
import { z } from "zod";

import { connectedCrm } from "@lares/crm";
import { assertApproval } from "../lib/approvals.js";
import { approvalFor } from "../lib/board.js";

export default defineTool({
  description:
    "Propose a CRM note on a person (requires the owner to tap Approve on the card). `target` = person id from " +
    "lookup (or a name); `body` = the note text.",
  inputSchema: z.object({ target: z.string(), body: z.string(), title: z.string().optional() }),
  approval: approvalFor("twenty_note"),
  async execute(input, ctx) {
    await assertApproval(ctx, "twenty_note", input);
    const { target, body, title } = input;
    return connectedCrm().contacts.addNote({ target, body, title });
  },
});
