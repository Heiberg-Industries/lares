// Move an opportunity to a pipeline stage. GATED WRITE: requires the owner to tap Approve on the card on every call.
//
import { defineTool } from "eve/tools";
import { z } from "zod";

import { assertApproval } from "../lib/approvals.js";
import { opportunityStageSchema, connectedCrm } from "@lares/crm";
import { approvalFor } from "../lib/board.js";

export default defineTool({
  description: "Move an opportunity to a pipeline stage (tick-initiated; requires tapping Approve on the card)",
  inputSchema: z.object({ opportunityId: z.string(), stage: opportunityStageSchema }),
  approval: approvalFor("twenty_set_stage"),
  async execute(input, ctx) {
    await assertApproval(ctx, "twenty_set_stage", input);
    const { opportunityId, stage } = input;
    const deals = connectedCrm().extras.deals;
    if (!deals) throw new Error("The connected CRM has no deals to move");
    await deals.setStage(opportunityId, stage);
    return { ok: true } as const;
  },
});
