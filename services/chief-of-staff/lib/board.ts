// The permissions board's check, bound to THIS agent's declaration. A tool writes
// `approval: approvalFor("<its own name>")`; board-wiring.test.ts keeps that honest.
//
// `contactHistory` is bound here, not left to the default: the chief of staff ships the only contact tools whose
// recipients are checked per-call (`gmail_send`, `calendar_create_event` — @lares/agent-kit/always-ask's
// RECIPIENTS_OF), so this is where first contact actually gets decided for the agent.
//
// `startingLevel` makes the DEFINITION's level the fallback where the permissions
// board has no `ratchet` row. The manifest provides unmanaged defaults; boardApproval
// uses the verified managed runtime identity for board lookups and audit attribution.
import { boardApproval } from "@lares/agent-kit/board-approval";
import { autonomyOf } from "@lares/agent-kit/manifest";
import manifest from "../agent.json";
import { isKnownRecipient } from "./contact-history.js";
import { thisAgent } from "./definition.js";
import { isCrmHome } from "@lares/crm";

// The definition's own level for a capability, read per session. Every gated tool starts here.
const definitionLevel = async (capability: string, sessionId?: string) => {
  const { loaded } = await thisAgent(sessionId);
  return autonomyOf(loaded.definition, capability);
};

export const approvalFor = (tool: string) =>
  boardApproval(manifest, tool, {
    contactHistory: isKnownRecipient,
    // The session id ties this to the SAME read of the definition the conversation's persona and
    // model came from, so the level applied can never disagree with the duties the model was told.
    startingLevel: definitionLevel,
  });

/** A tool that sends mail exists only while the owner has switched sending on for this agent, and the
 * owner's promise for that switch is one card per send. So whatever the autonomy rows say (autonomous
 * mail, a known recipient, an opted-in meeting series), a pass becomes a card. A refusal stays a refusal. */
export const cardForEverySend = <C>(decide: (ctx: C) => unknown | Promise<unknown>) =>
  async (ctx: C): Promise<any> => {
    const status = await decide(ctx);
    return status === "approved" || status === "not-applicable" ? "user-approval" : status;
  };

/** An event that names guests makes Google email them, so it is a send too: with guests on the event a
 * pass becomes a card whatever the calendar level says. An event with no guests keeps the board's answer. */
export const cardWhenInviting = <C extends { toolInput?: unknown }>(decide: (ctx: C) => unknown | Promise<unknown>) =>
  async (ctx: C): Promise<any> => {
    const status = await decide(ctx);
    const input = ctx?.toolInput as { attendees?: unknown } | undefined;
    const inviting = Array.isArray(input?.attendees) && input.attendees.length > 0;
    return inviting && (status === "approved" || status === "not-applicable") ? "user-approval" : status;
  };

/** A change or cancellation tells the guests unless `notify` is false, so it is a send too: whenever it
 * would notify, a pass becomes a card whatever the calendar level says. A refusal stays a refusal. */
export const cardWhenNotifying = <C extends { toolInput?: unknown }>(decide: (ctx: C) => unknown | Promise<unknown>) =>
  async (ctx: C): Promise<any> => {
    const status = await decide(ctx);
    const notifying = (ctx?.toolInput as { notify?: unknown } | undefined)?.notify !== false;
    return notifying && (status === "approved" || status === "not-applicable") ? "user-approval" : status;
  };

/** Draft-only writes contact nobody, but they still write to the owner's real mailbox, so they
 * follow the definition's mail level like every other gated write: gated means a card first.
 * The board can still set either action by itself. A fixed "autonomous" default here once
 * outranked the definition and let drafts through with no card. */
export const draftApprovalFor = (tool: "gmail_draft" | "gmail_draft_recipients") =>
  boardApproval(manifest, tool, { action: tool, startingLevel: definitionLevel });

/** Track operations keep their neutral tool names. A CRM-backed write is judged on the CRM
 * capability's board level (the one every CRM shares); a Vault write on the Vault's own. */
export function trackItemApproval(tool: "track_add_item" | "track_move_item") {
  const vaultCheck = approvalFor(tool);
  const crmCheck = boardApproval(manifest, tool, { capability: "crm", contactHistory: isKnownRecipient, startingLevel: definitionLevel });
  return async (ctx?: { toolInput?: unknown }) => {
    const input = ctx?.toolInput;
    const home = input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>).home : undefined;
    if (isCrmHome(home)) return await crmCheck(ctx as never);
    if (typeof home !== "string" || !/^vault:[A-Za-z0-9_-]{1,128}$/.test(home)) {
      return { type: "denied", reason: "Choose an exact connected track home." } as never;
    }
    return await vaultCheck(ctx as never);
  };
}
