import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { REPORT_AREAS, REPORT_NEXT_STEP, buildProblemReport } from "@lares/agent-kit/problem-report";
import { bakedRelease } from "@lares/agent-kit/public-docs-runtime";
import { assertPrivateConsoleTool, isPrivateConsoleContext, verifyPrivateConsoleSession } from "@lares/agent-kit/private-console-surface";
import { assertSharedRoomAllows, hiddenInSharedRoom } from "@lares/agent-kit/shared-room";

const NAME = "lares_report_problem";
const refuse = () => new Error("Reporting a problem is unavailable or this conversation is no longer authorized");

// A thin adapter: what a report may hold and how its link is built live once in
// @lares/agent-kit/problem-report. This file only decides where the tool is offered: a signed-in
// console conversation and a direct message, never a shared room. It sends nothing anywhere.
export default defineDynamic(async (ctx) => {
  await ctx.memo(["private-console", ctx.turn?.id ?? null], () => verifyPrivateConsoleSession(ctx));
  const tool = defineTool({
      description: "Use when the person says something is broken and asks to report it (for example \"report this\"). Drafts a public GitHub issue from what the person told you and returns the exact text plus one pre-filled link. Fill the fields only from this conversation, in your own words, with no names, addresses, keys or message contents. Show the person the exact `text`, then the `link`, and say the `next` sentence. You never send anything: the person opens the link and submits it themselves.",
      inputSchema: z.strictObject({
        title: z.string().max(120),
        whatHappened: z.string().max(2000),
        expected: z.string().max(2000),
        steps: z.string().max(2000).optional(),
        area: z.enum(REPORT_AREAS).optional(),
        failingChecks: z.array(z.string().max(40)).max(8).optional(),
      }),
      outputSchema: z.strictObject({ text: z.string(), link: z.string(), cut: z.boolean(), next: z.string() }),
      execute: async (input, context) => {
        const tagged = isPrivateConsoleContext(context);
        let privateSession: boolean;
        try { privateSession = await verifyPrivateConsoleSession(context); }
        catch { throw refuse(); }
        if (tagged && !privateSession) throw refuse();
        assertSharedRoomAllows(context, NAME, true);
        if (privateSession) assertPrivateConsoleTool(context, "chief-of-staff", NAME);
        const report = buildProblemReport({ ...input, release: bakedRelease() });
        return { text: report.text, link: report.link, cut: report.cut, next: REPORT_NEXT_STEP };
      },
  });
  return hiddenInSharedRoom(ctx, NAME) ? ({} as Record<string, never>) : { [NAME]: tool };
});
