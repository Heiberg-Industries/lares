// Update a person's outreach comm-state. GATED WRITE: requires the owner to tap Approve on the card until ratcheted.
//
// Read-before-write: if a human changed the value out from under us (current !=
// expectedPrevious), skip the write rather than clobber a rep's manual edit.
//
// A genuine 404 on the read (person deleted since we last saw them) is a
// real, typed "not found" outcome. A `TwentyUnavailableError` on either the read or the write
// propagates instead.
//
// `expectedPrevious` OMITTED means "no assertion, just set it". (Treating an omitted value as an
// assertion of `null` would compare a caller that didn't know the prior state against null
// regardless of what the record held: agent/skills/sales-outreach.md's own send-time call omits it,
// so the first transition would match, but any FOLLOW-UP send on a person already past that state
// would hit the CAS mismatch and silently skip as `rep_edit_detected`, every time, and comm-state
// would never advance past the first hop.) The CAS
// check only fires when a caller explicitly names a prior state to protect (including
// `null`: an explicit `expectedPrevious: null` still asserts "must currently be unset").
// Callers that care about not clobbering a rep's manual edit (the reply-triage
// caller, lib/outreach-reply-triage.ts, always passes one) keep that protection; callers
// that don't know the prior state don't silently no-op.
import { defineTool } from "eve/tools";
import { z } from "zod";

import { connectedCrm, commStateSchema } from "@lares/crm";
import { assertApproval } from "../lib/approvals.js";
import { approvalFor } from "../lib/board.js";

export default defineTool({
  description:
    "Update a person's outreach comm-state (e.g. EMAIL_SENT → REPLIED_POSITIVE). " +
    "Pass `expectedPrevious` to skip the write (without error) if a human changed the state " +
    "first — omit it to set the state unconditionally. Requires approval until ratcheted.",
  inputSchema: z.object({
    recordId: z.string(),
    state: commStateSchema,
    // Normalised too, and not merely for symmetry: this is compared against the
    // stored (UPPERCASE) value, so a lowercase assertion would ALWAYS mismatch and skip the
    // write as `rep_edit_detected`, silently.
    expectedPrevious: commStateSchema.nullable().optional(),
  }),
  approval: approvalFor("twenty_comm_state"),
  async execute(input, ctx) {
    await assertApproval(ctx, "twenty_comm_state", input);
    const { recordId, state, expectedPrevious } = input;

    const outreach = connectedCrm().extras.outreachState;
    if (!outreach) return { ok: false, reason: "not_supported" } as const;
    return outreach.set(recordId, state, expectedPrevious);
  },
});
