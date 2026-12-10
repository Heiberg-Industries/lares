import { verifyPrivateConsoleSession, privateToolAllowed, privateOnlyTool, isPrivateConsoleContext, doorVaultReadTool, managedDoorToolHidden } from "@lares/agent-kit/private-console-surface";
import { doorVaultRead, doorVaultRoute, onManagedDoor } from "@lares/agent-kit/door-vault-turn";
import { DOOR_NOTE_READ_FAILED } from "@lares/agent-kit/door-vault-sentences";
import { roomSpeakerOf, sharedRoomAllows, startedIn } from "@lares/agent-kit/shared-room";
import { isExactApprovalContext } from "@lares/agent-kit/approval-execution";
import { catalogueApprovalRequest, catalogueApprovalResponse, guardCatalogueExecution } from "../../lib/approvals.js";
// The one seam that turns a definition into a toolset (ADR-0015 rule 4).
//
// DECIDED ONCE PER CONVERSATION. The tool list is part of what the prompt cache keys on, and
// changing it mid-session re-bills the whole conversation. eve 1.0 runs this function before EVERY
// model call, so the decision (which tools, and whether the conversation is a bound console one)
// is saved with `ctx.memo` under the session id: it runs once, in any process, and a later
// evaluation gets the saved answer. A grant change therefore reaches the agent at its NEXT
// conversation — which the builder says out loud (ADR-0015). The memo holds plain JSON (tool
// names and one flag); the tools and their callbacks are rebuilt from it each time with ordinary
// code, so there is nothing to register for a fresh process (the old durable wrappers are gone).
//
// THE APPROVAL IS COPIED ACROSS, AND THAT LINE IS LOAD-BEARING — here more than anywhere else in
// the fleet so far. `agent-kit__vault_write`, `agent-kit__vault_file` and `agent-kit__vault_drop`
// each carry `approval: always` (a vault write or delete) — a resolver-emitted tool REPLACES an
// authored/mounted tool of the same name completely (description, executor AND approval), so
// omitting it would ship those gated writes with no card. A tool that authored no approval gets
// none here; a tool that did gets the object form `{ request, response?, prompt }`:
//   - `request` is the authored policy, run through `catalogueApprovalRequest` (same arguments,
//     same answer; bound console conversations additionally reserve an exact approval first);
//   - `response` is on every gated tool, and eve asks it about a Deny as well as an Approve: in a
//     bound console conversation it is the exact check, on a native door it refuses a card with no
//     requester and anyone who is not an allowed approver — only the person who may approve may deny;
//   - `prompt` is the card title (`cardTitle`, never throws), because eve only reads a `prompt`
//     from the object form.
// `guardCatalogueExecution` runs before every catalogue call, whoever approved it.
import { defineDynamic, defineTool } from "eve/tools";
import { withCardTitle } from "@lares/agent-kit/approval-summary";

import { grantedToolNames } from "@lares/agent-kit/catalogue";
import { currentMailboxPolicy, queueRegistryWrite, registryNeedsRefresh } from "../../lib/mailbox-policy.js";
import { registerAgent } from "@lares/agent-kit/agent-registry";

import { CATALOGUE } from "../../catalogue/index.js";
import { withoutCrmTools } from "../../lib/crm-tools.js";
import { thisAgent } from "../../lib/definition.js";
import { callerIsAgentOwner } from "../../lib/webchat-owner.js";
import { consoleAdmission } from "@lares/agent-kit/console-turn-authority";
import { managedIdentity } from "@lares/agent-kit/door-authority";
import { vaultBrokerRequest } from "@lares/agent-kit/vault-broker-client";
import { vaultTurnCapability } from "../lib/vault-turn.js";
import { ensureDoorVaultTurn } from "../lib/door-vault-pass.js";

/** The four fields the resolver reads off a catalogue tool. `CatalogueEntry.tool` is typed as the
 *  kit's structural `ResolvableTool` (description + approval only) because eve's `Approval<…>`
 *  is invariant in the tool's input type and rejects every concretely-typed tool, including the
 *  `any` form (see @lares/agent-kit/manifest's own docblock). The pool's entries really are eve
 *  tools, so the two remaining fields are asserted here rather than threaded through a generic. */
interface CatalogueToolValue {
  readonly description: string;
  readonly inputSchema: unknown;
  readonly approval?: unknown;
  readonly execute: (input: unknown, ctx: unknown) => unknown;
}

const valueOf = (name: string): CatalogueToolValue =>
  CATALOGUE[name]!.tool as unknown as CatalogueToolValue;

/** What the resolver decides once per conversation: plain JSON, so `ctx.memo` can keep it. */
interface CatalogueDecision { readonly names: readonly string[] }

export default defineDynamic(async (ctx) => {
  // The session id pins ONE read of the definition for this whole conversation — the persona,
  // the model, the approval fallback and this tool list all resolve from it (lib/definition.ts).
  // The key says which kind of conversation this is, so a session id that is later seen as a bound
  // console conversation (or the reverse) never reuses the other kind's tool list.
  // A conversation started in a shared room (decided from the session's initiator, which never
  // changes) gets its own key, so a list saved without that rule is never reused for it. It is
  // offered only what the room rule lists (`@lares/agent-kit/shared-room`).
  const sharedRoom = startedIn(ctx) === "shared-room";
  // The claimed person in a private chat on a managed door may list, read and search private notes through Keeper.
  const doorNotes = doorVaultRoute(ctx) !== undefined;
  const decided: CatalogueDecision = await ctx.memo(["catalogue", ctx.session.id, isExactApprovalContext(ctx), ...(sharedRoom ? ["shared-room", roomSpeakerOf(ctx)] : []), ...(doorNotes ? ["door-notes"] : [])], async () => {
    const privateSession = await verifyPrivateConsoleSession(ctx);
    const { loaded } = await thisAgent(ctx.session.id);
    // Decided once, here; the guard at execution asks again (ownership can change mid-conversation).
    const callerIsOwner = privateSession ? await callerIsAgentOwner(ctx) : false;
    const mailboxPolicy = await currentMailboxPolicy(loaded.definition);
    // The owner changed the send switch since the registry was written: refresh it so the board shows the real tools.
    if (registryNeedsRefresh(mailboxPolicy)) {
      // Queued behind any write already running, and not awaited: the conversation never waits for the registry.
      // Each write reads the switch again just before it writes; a failed one is tried again at the next conversation.
      void queueRegistryWrite(mailboxPolicy, () => currentMailboxPolicy(loaded.definition), async (policy) =>
        (await Promise.resolve(registerAgent({ manifest: loaded.definition, dynamicTools: grantedToolNames(CATALOGUE, loaded.definition, { mailboxPolicy: policy }) }))) !== false);
    }
    const names = withoutCrmTools(grantedToolNames(CATALOGUE, loaded.definition, { mailboxPolicy }), CATALOGUE).filter(name => privateSession
      ? privateToolAllowed("chief-of-staff", name, { callerIsOwner })
      : (!privateOnlyTool(name) || (doorNotes && doorVaultReadTool(name))) && !managedDoorToolHidden(ctx, name) && (!sharedRoom || sharedRoomAllows(name, roomSpeakerOf(ctx))));
    return { names };
  });
  return Object.fromEntries(
    decided.names.map((name) => {
      const tool = valueOf(name);
      return [
        name,
        defineTool({
          description: tool.description,
          inputSchema: tool.inputSchema,
          // The approval is whatever the tool itself authored — the permissions board bound to that
          // tool's own name, decided per call — wrapped in the object form so the card has a title.
          ...(tool.approval !== undefined
            ? {
                approval: withCardTitle({
                  request: async (approvalCtx: unknown) => catalogueApprovalRequest(name, approvalCtx, tool.approval),
                  response: async (responseCtx: unknown) => catalogueApprovalResponse(name, responseCtx),
                }),
              }
            : {}),
          execute: async (input: unknown, toolCtx: unknown) => {
            await guardCatalogueExecution(toolCtx,name,input);
            // In web chat the Vault is keeper's custody: list, read and search go through it, never the agent's own files.
            if(name==='agent-kit__vault_list'||name==='agent-kit__vault_read'||name==='agent-kit__vault_search'){
              const c=toolCtx as {session?:{id?:string;turn?:{id?:string;sequence?:number};auth?:{current?:unknown}|null}};
              if(isPrivateConsoleContext(toolCtx)){
                const admission=consoleAdmission(c.session?.auth?.current),own=managedIdentity(process.env),turnId=c.session?.turn?.id,sequence=c.session?.turn?.sequence;
                if(admission?.purpose!=='human'||!own||!c.session?.id||typeof turnId!=='string'||!Number.isSafeInteger(sequence))throw new Error('Conversation authority is not available');
                const turn=vaultTurnCapability({sessionId:c.session.id,turnId,sequence:sequence as number,incarnation:own.incarnation});
                if(!turn||turn.door||turn.expiresAt<=Date.now()||turn.turnId!==turnId||turn.sequence!==sequence)throw new Error('Conversation authority is not available');
                const args=input as {area?:unknown;path?:unknown;offset?:unknown;folder?:unknown;cursor?:unknown;q?:unknown};
                if((args.area!=='private'&&args.area!=='shared')||(name==='agent-kit__vault_read'&&typeof args.path!=='string')||(name==='agent-kit__vault_search'&&typeof args.q!=='string'))throw new Error('Vault access refused');
                const identity={turnCapability:turn.capability,turnId,sequence,sessionId:c.session.id,memberId:admission.memberId,admissionNonce:admission.admissionNonce,area:args.area};
                if(name==='agent-kit__vault_search')return vaultBrokerRequest('vault.read',{...identity,operation:'search',q:args.q});
                if(name==='agent-kit__vault_list')return vaultBrokerRequest('vault.read',{...identity,operation:'list',...(typeof args.folder==='string'?{folder:args.folder}:{}),...(Number.isSafeInteger(args.cursor)?{cursor:args.cursor}:{})});
                return vaultBrokerRequest('vault.read',{...identity,operation:'read',path:args.path,...(Number.isSafeInteger(args.offset)?{offset:args.offset}:{})});
              }
            }
            // On a door of a managed runtime the agent's own files hold no private notes: the claimed person in a
            // private chat reaches them through Keeper's pass; every other turn there is told so, never sent to the local folder.
            if((name==='agent-kit__vault_list'||name==='agent-kit__vault_read'||name==='agent-kit__vault_search')&&!isPrivateConsoleContext(toolCtx)&&onManagedDoor(toolCtx)){
              if(!doorVaultRoute(toolCtx))throw new Error(DOOR_NOTE_READ_FAILED);
              const {route,point,capability}=await ensureDoorVaultTurn(toolCtx);
              return doorVaultRead(route,point,capability,name==='agent-kit__vault_search'?'search':name==='agent-kit__vault_read'?'read':'list',input as never);
            }
            return tool.execute(input, toolCtx);
          },
        } as never),
      ];
    }),
  );
});
