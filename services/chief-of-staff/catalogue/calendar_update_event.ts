// Update an existing calendar event by id. GATED WRITE: requires the owner to tap Approve on every card.
// Attendees are emailed about the change unless notify is false, with the same sendUpdates threading as
// calendar_create_event.
import { defineTool } from "eve/tools";
import { z } from "zod";

import { googleClients } from "../lib/google.js";
import { assertApproval, runApprovedCalendarOnce } from "../lib/approvals.js";
import { approvalFor, cardWhenNotifying } from "../lib/board.js";

export default defineTool({
  description:
    "Update an existing primary-calendar event by id (requires tapping Approve on the card). Pass only the fields to " +
    "change; start/end are RFC-3339 timestamps. Attendees are emailed about the change unless " +
    "notify is false. Pass `account` (an email address from identity.my_addresses) to act on " +
    "that Google account's calendar; omit it for the default one. Pass `calendarId` from " +
    "list_calendars to use a specific calendar inside that account (e.g. a shared team calendar " +
    "living inside that account); omit it for that account's own calendar.",
  inputSchema: z.object({
    eventId: z.string(),
    summary: z.string().optional(),
    start: z.string().optional(),
    end: z.string().optional(),
    description: z.string().optional(),
    notify: z.boolean().optional(),
    account: z.string().optional(),
    calendarId: z.string().optional(),
  }),
  approval: cardWhenNotifying(approvalFor("calendar_update_event")),
  async execute(input, ctx) {
    const approved = await assertApproval(ctx, "calendar_update_event", input);

    const calendar = await googleClients().calendar(input.account);
    return runApprovedCalendarOnce(approved, () => calendar.updateEvent({
      eventId: input.eventId,
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      ...(input.start !== undefined ? { start: input.start } : {}),
      ...(input.end !== undefined ? { end: input.end } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.notify !== undefined ? { notify: input.notify } : {}),
      ...(input.calendarId !== undefined ? { calendarId: input.calendarId } : {}),
    }));
  },
});
