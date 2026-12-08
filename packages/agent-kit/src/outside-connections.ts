// Accepted outside tools execute only through Keeper; no agent-side provider or token access.
import { defineTool, type ToolContext } from "eve/tools";

import type { ApprovalContext, ApprovalResponseContext, ApprovalResponseDecision, ApprovalStatus } from "eve/tools/approval";

import type { AgentDefinition, OutsideToolDeclaration } from "./definition.js";
import { registerOutsideConnections, withCardTitle } from "./approval-summary.js";
import { outsideToolsInEffect, outsideLevelOf, isDangerRun, outsidePlacement, outsideRunsOnReadOnly, OUTSIDE_DOOR_NEEDS_CARD, type OutsidePlace } from "./outside-tools.js";
import { OUTSIDE_CHANGES_IN_ROOM, OUTSIDE_CONNECTION_UNAVAILABLE, OUTSIDE_NOT_AVAILABLE_HERE, OUTSIDE_PRIVATE_IN_ROOM, TELEGRAM_OUTSIDE_REFUSAL } from "./refusals.js";
import { toolPinHash } from "./outside-pins.js";
import { asksAfterUntrustedText, asksAfterUntrustedTextUnlessPublicOnly } from "./tainted-approval.js";
import { isApprovalRecheck } from "./approval-execution.js";
import { noteTrustedLookup, turnKeyFrom, type Taint } from "./origin-taint.js";

/** The slice of a definition this file reads. */
export type OutsideDefinitionView = Pick<AgentDefinition, "name" | "grants" | "autonomy" | "outsideTools">;

interface OutsideDeps { isAllowedApprover:(responder:unknown)=>boolean }

/**
 * Whether the owner has seen a Telegram tap approve an outside-tool write on the real bot.
 *
 * eve 1.0 resumes a Telegram tap with the tapper's own identity, and the webhook front door has
 * already refused a tap by anyone who is not an allowed approver
 * (`services/chief-of-staff/lib/telegram-tap-gate.ts`); a test drives eve's own approval code to
 * show that works. The live check on the real bot is still the owner's to run, so until
 * this is set to true outside-tool approvals are refused on Telegram rather than left to hang.
 */
export const OUTSIDE_TELEGRAM_APPROVALS_PROVEN = false;

/** eve's authenticator string for a Telegram session (`defaultTelegramAuth`). */
const TELEGRAM_AUTHENTICATOR = "telegram-webhook";

export { TELEGRAM_OUTSIDE_REFUSAL };

function sessionIsTelegram(ctx: unknown): boolean {
  const auth = (ctx as { session?: { auth?: { current?: unknown; initiator?: unknown } } } | null | undefined)?.session?.auth;
  const is = (a: unknown): boolean => (a as { authenticator?: unknown } | null | undefined)?.authenticator === TELEGRAM_AUTHENTICATOR;
  return is(auth?.current) || is(auth?.initiator);
}

/** The bare tool name behind eve's `<connection>__<tool>`. */
export function bareToolName(connection: string, toolName: string): string {
  const prefix = `${connection}__`;
  return toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName;
}

/**
 * The request-time approval policy.
 *
 * - a lookup (a tool the owner confirmed, Public or Private) does not ask; any other tool asks, unless the installation's
 *   designated owner put that one tool in the console's danger zone (`isDangerRun`).
 * - a lookup runs without a card only while the turn has not read somebody else's words (`asksAfterUntrustedText`), with one
 *   chaining exception: a Public lookup after text that came only from Public lookups of the same connection. In a role with no
 *   taint hook (`taintAware: false`) that check could never see outside text, so every call asks.
 * Keeper re-checks the level itself at call time; this only decides whether a card is raised.
 *
 * A function that returns eve's status, and never throws: a policy that threw would take the gate down.
 */
export function outsideRequestPolicy(
  entry: OutsideToolDeclaration,
  opts: { taintAware?: boolean; telegramApprovals?: boolean; pins?: Readonly<Record<string, string>> } = {},
): (ctx: ApprovalContext) => Promise<ApprovalStatus> {
  const afterUntrustedPublic = asksAfterUntrustedTextUnlessPublicOnly(entry.name);
  // A Private lookup and a tool that changes something never chain on text they follow: after ANY outside text they ask.
  const afterAnyText = asksAfterUntrustedText();
  const telegramOk = opts.telegramApprovals ?? OUTSIDE_TELEGRAM_APPROVALS_PROVEN;
  return async (ctx) => {
    let decision: ApprovalStatus = "user-approval";
    try {
      const bare = bareToolName(entry.name, ctx.toolName);
      const level = outsideLevelOf(entry, bare, opts.pins?.[bare]);
      if (opts.taintAware !== false && level !== undefined) {
        if (level === "changes-something") {
          if (isDangerRun(entry, bare, opts.pins?.[bare])) decision = await afterAnyText(ctx);
        } else {
          decision = await (level === "public-lookup" ? afterUntrustedPublic : afterAnyText)(ctx);
        }
      }
    } catch {
      decision = "user-approval";
    }
    // A card the owner cannot answer must not park the turn: refuse it with a sentence the model can pass on.
    if (decision === "user-approval" && !telegramOk && sessionIsTelegram(ctx)) return { type: "denied", reason: TELEGRAM_OUTSIDE_REFUSAL };
    return decision;
  };
}

/**
 * The approver re-check, through eve's approval `response` policy. A connection tool has no
 * `execute` of ours in which to call `assertApprover`, so this is the one seam. Same allowlist, same
 * fail-closed direction: anything that is not clearly an allowed principal is rejected and the
 * request stays pending.
 *
 * ASKED ABOUT A DENY TOO. eve 1.0 runs this policy for `decision: "deny"` as well as `"approve"`
 * (`dist/src/harness/hitl/responders.js`: the policy gets `response: { decision, principal }`). The
 * rule is one rule: only a person who may approve may deny. A Deny from anyone else is rejected
 * exactly like their Approve, the request stays pending, and nothing is recorded as a decision. A
 * decision that is neither is rejected.
 *
 * The person who answered is `ctx.response.principal` (it was `ctx.responder`).
 *
 * TELEGRAM: eve refuses a responder with no identity before this runs. eve 1.0's own Telegram
 * channel resumes a button tap WITH the tapper's identity, and the chief of staff's webhook front
 * door refuses a tap by anyone who is not an allowed approver before it reaches eve
 * (`lib/telegram-tap-gate.ts`). Until the owner has seen an approval work on the real bot, the
 * request policy refuses outside-tool approvals on Telegram.
 * Slack and the console pass the clicker's identity.
 */
export function outsideResponsePolicy(
  isAllowedApprover: OutsideDeps["isAllowedApprover"],
): (ctx: ApprovalResponseContext) => ApprovalResponseDecision {
  return (ctx) => {
    let allowed = false;
    try {
      const decision = ctx?.response?.decision;
      allowed = (decision === "approve" || decision === "deny") && isAllowedApprover(ctx.response.principal) === true;
    } catch {
      allowed = false;
    }
    return allowed ? { status: "allowed" } : { status: "rejected", reason: "this person is not an allowed approver for this agent" };
  };
}

// ─── Taint ─────────────────────────────────────────────────────────────────────────────────

/** eve's built-in tool the model uses to find a connection's tools (it was `connection_search`). Its
 *  output carries the server's own tool descriptions, which are outside text. */
export const CONNECTION_SEARCH_TOOL = "eve__search";

/**
 * The class a tool result from an outside tool taints the turn at, or undefined for none. EVERY result
 * of a `<name>__*` tool is `third_party`, whether or not the owner let that tool run without asking: its
 * text still comes from outside and may carry planted instructions. So the first lookup in a clean turn can
 * run free, and anything after an outside result in the same turn asks. Search output (`eve__search`)
 * carries the server's own words too. Nothing is exempt, and a definition with no connections in effect
 * taints nothing.
 */
/** True when a tool result is exactly one of the kit's fixed refusal sentences: text this process wrote, not outside text. */
export function isLocalRefusalResult(output: unknown): boolean {
  return typeof output === "string" && LOCAL_REFUSAL_SENTENCES.has(output);
}
const LOCAL_REFUSAL_SENTENCES: ReadonlySet<string> = new Set([OUTSIDE_NOT_AVAILABLE_HERE, OUTSIDE_PRIVATE_IN_ROOM, OUTSIDE_CHANGES_IN_ROOM, OUTSIDE_CONNECTION_UNAVAILABLE]);

export function outsideResultTaint(toolName: string, definition: OutsideDefinitionView): Taint | undefined {
  const entries = outsideToolsInEffect(definition);
  if (entries.length === 0) return undefined;
  if (toolName === CONNECTION_SEARCH_TOOL) return "third_party";
  return entries.some((e) => toolName.startsWith(`${e.name}__`)) ? "third_party" : undefined;
}

/** The connection a `<name>__*` result belongs to, or undefined (search output and anything else). */
export function outsideConnectionOf(toolName: string, definition: OutsideDefinitionView): string | undefined {
  if (toolName === CONNECTION_SEARCH_TOOL) return undefined;
  return outsideToolsInEffect(definition).find((e) => toolName.startsWith(`${e.name}__`))?.name;
}

// ─── Something is wrong ────────────────────────────────────────────────────────────────────

export interface OutsideProblem {
  connection: string;
  kind: "key-refused" | "unreachable";
}

function walkForProblems(value: unknown, names: ReadonlySet<string>, out: Map<string, OutsideProblem["kind"]>, depth = 0): void {
  if (depth > 6 || value === null || typeof value !== "object") {
    if (typeof value === "string" && depth <= 6 && (value.includes("needsAuthorization") || value.includes('"error"'))) {
      try {
        walkForProblems(JSON.parse(value), names, out, depth + 1);
      } catch {
        /* not JSON: nothing to read */
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) walkForProblems(v, names, out, depth + 1);
    return;
  }
  const rec = value as Record<string, unknown>;
  const conn = rec["connection"];
  if (typeof conn === "string" && names.has(conn)) {
    if (rec["needsAuthorization"] === true) {
      out.set(conn, "key-refused");
    } else if (typeof rec["error"] === "string" && !out.has(conn)) {
      // eve's connection_search reports a server it could not use as `{ connection, description,
      // error }` with no tools: "Authorization failed for ..." when getToken threw or the server
      // refused the key, "Failed to load tools for ..." when it did not answer.
      out.set(conn, rec["error"].startsWith("Authorization failed") ? "key-refused" : "unreachable");
    }
  }
  for (const v of Object.values(rec)) walkForProblems(v, names, out, depth + 1);
}

/**
 * What a tool result says about the health of an outside connection. A refused key shows up in
 * `connection_search` output as `needsAuthorization: true`; a server that is down, or a key file that
 * cannot be read, shows up there as an entry with an `error` string and no tools (eve 0.60.1); a
 * server that stops answering mid-session shows up as a failed `<name>__*` call (status `failed`, the harness's word for "the call did not complete").
 * A tool that ran and reported its own error is NOT a problem with the connection.
 */
export function outsideProblems(
  result: { toolName?: unknown; output?: unknown },
  status: unknown,
  definition: OutsideDefinitionView,
): OutsideProblem[] {
  const entries = outsideToolsInEffect(definition);
  if (entries.length === 0 || typeof result.toolName !== "string") return [];
  const names = new Set(entries.map((e) => e.name));
  if (result.toolName === CONNECTION_SEARCH_TOOL) {
    const found = new Map<string, OutsideProblem["kind"]>();
    walkForProblems(result.output, names, found);
    return [...found.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([connection, kind]) => ({ connection, kind }));
  }
  const hit = entries.find((e) => result.toolName !== undefined && (result.toolName as string).startsWith(`${e.name}__`));
  return hit !== undefined && status === "failed" ? [{ connection: hit.name, kind: "unreachable" }] : [];
}

/** The plain sentence for the Repairs signal. Names the tool, never a key. */
export function outsideProblemWording(agentName: string, p: OutsideProblem): { summary: string; detail: string } {
  return p.kind === "key-refused"
    ? {
        summary: `${agentName}: the key for outside tool ${p.connection} was refused`,
        detail: `The server behind outside tool "${p.connection}" did not accept its key, so ${agentName} cannot use it. Replace the key in the console, then apply the change.`,
      }
    : {
        summary: `${agentName}: outside tool ${p.connection} did not answer`,
        detail: `A call to outside tool "${p.connection}" did not complete. The server may be down or unreachable from the box. Check that it is running; ${agentName} will keep trying when asked.`,
      };
}

/** Secret-free accepted tool metadata read through Keeper, never from a provider in this process. */
type OutsideSchemaJson=null|boolean|number|string|OutsideSchemaJson[]|{[key:string]:OutsideSchemaJson};
/** `readOnly` and `openWorld` are the server's marks, carried only so the pin computed here matches Keeper's. */
export interface AcceptedOutsideTool { name:string; description?:string; inputSchema:{[key:string]:OutsideSchemaJson}; readOnly?:boolean; openWorld?:boolean }
export interface OutsideRuntimeDeps {
  acceptedTools:(connectionName:string)=>Promise<AcceptedOutsideTool[]>;
  approval?:(connectionName:string,toolName:string)=>{request:(ctx:ApprovalContext)=>Promise<ApprovalStatus>;response:(ctx:ApprovalResponseContext)=>Promise<ApprovalResponseDecision>};
  /** Role-owned executor; its authority comes from the admitted-turn hook. */
  /** `runsFree` is true for a call the owner let run without a card (a trusted lookup). The executor
   *  must then ask Keeper for the trusted run; Keeper re-checks the trust itself. */
  executor:(connectionName:string,toolName:string,runsFree:boolean)=>(input:unknown,ctx:ToolContext)=>Promise<unknown>;
  /** Where this conversation is; web chat when absent. See `outsidePlacement`. */
  place?:OutsidePlace;
}

/** Records, before the call runs, that this call is a trusted lookup of `connection`, so the taint written
 *  when its result arrives can be attributed to it. Never throws and never blocks the call. */
function markTrusted(connection:string,isPublic:boolean,run:(input:unknown,ctx:ToolContext)=>Promise<unknown>){
  return async (input:unknown,ctx:ToolContext)=>{
    try{
      const key=turnKeyFrom(ctx),callId=(ctx as {callId?:unknown}).callId;
      if(key&&typeof callId==='string')noteTrustedLookup(key,callId,connection,isPublic);
    }catch{/* unattributed: the turn reads as mixed */}
    return run(input,ctx);
  };
}

/** A tool that does nothing but give the model one fixed sentence. It never reaches Keeper and never asks. */
function stubTool(description:string,sentence:string,inputSchema:unknown={type:'object',properties:{}}):ReturnType<typeof defineTool>{
  return defineTool({description,inputSchema:inputSchema as never,
    approval:withCardTitle({request:async ()=>'not-applicable' as const,response:()=>({status:'rejected' as const,reason:'this tool is not available here'})}),
    execute:async ()=>sentence as unknown} as never);
}

/** Ordinary Eve tools using the accepted catalog. The Keeper independently requires an exact,
 * current, unused receipt on execution. An Eve approval card alone never grants that authority.
 *
 * Every tool here is gated: `approval` is ALWAYS the object form, with the role's request and
 * response policies when it supplied them, and the card title (`prompt`) added. The model may reach
 * one of these by its own name or through `eve__tool`; either way eve shows the policies the entry's
 * own name, so the tainted-approval and exact-approval rules apply to both routes. */
export async function resolveOutsideTools(definition:OutsideDefinitionView,deps:OutsideRuntimeDeps){
  const tools:Record<string,ReturnType<typeof defineTool>>={};
  for(const entry of outsideToolsInEffect(definition)){
    // `eve` and the `eve__` prefix are eve's own; a tool or connection under that name is refused.
    if(entry.name==='eve'||entry.name.startsWith('eve__'))continue;
    let accepted:AcceptedOutsideTool[];
    try{accepted=await deps.acceptedTools(entry.name);}catch{
      // Never left out in silence: the model is told, with the kit sentence, so it does not invent a reason.
      tools[`${entry.name}__unavailable`]=stubTool(OUTSIDE_CONNECTION_UNAVAILABLE,OUTSIDE_CONNECTION_UNAVAILABLE);
      continue;
    }
    registerOutsideConnections([entry.name]);
    const pins:Record<string,string>={};
    for(const tool of accepted)pins[tool.name]=toolPinHash(tool);
    for(const tool of accepted){
      const level=outsideLevelOf(entry,tool.name,pins[tool.name]);
      if(level===undefined)continue;
      // A read-only agent never offers a tool that is not a confirmed lookup on its current description: no card, whatever its read list says.
      if(!outsideRunsOnReadOnly(definition,entry,tool.name,pins[tool.name]))continue;
      const danger=isDangerRun(entry,tool.name,pins[tool.name]);
      const place=deps.place??'web-chat';
      const placement=outsidePlacement(place,level,danger);
      if(placement==='not-offered'){
        // In a room the model is told the tool is withheld and why (ADR-0037 section 4.4), with the kit's sentence: it never invents a reason.
        // A colleague only ever hears "not available here"; the owner is told it is private or to use a direct message.
        const owner=place==='room-claimed';
        const sentence=!owner?OUTSIDE_NOT_AVAILABLE_HERE:level==='private-lookup'?OUTSIDE_PRIVATE_IN_ROOM:OUTSIDE_CHANGES_IN_ROOM;
        if(place==='room-claimed'||place==='room-other')tools[`${entry.name}__${tool.name}`]=stubTool(owner?tool.description??'':OUTSIDE_NOT_AVAILABLE_HERE,sentence);
        continue;
      }
      const isLookup=level!=='changes-something';
      const mark=(run:(input:unknown,ctx:ToolContext)=>Promise<unknown>)=>isLookup?markTrusted(entry.name,level==='public-lookup',run):run;
      // A chat door has no card the engine can bind to an outside call yet: what would need a card there (a tool that
      // changes something, or a lookup after outside text) is refused in words instead.
      if(place!=='web-chat'){
        if(placement==='card')continue;
        const free=outsideRequestPolicy(entry,{telegramApprovals:true,pins});
        tools[`${entry.name}__${tool.name}`]=defineTool({description:tool.description??'',inputSchema:tool.inputSchema,
          approval:withCardTitle({request:async (ctx:ApprovalContext)=>(await free(ctx))==='not-applicable'?'not-applicable' as const:{type:'denied' as const,reason:OUTSIDE_DOOR_NEEDS_CARD},
            response:()=>({status:'rejected' as const,reason:'an outside lookup on a chat door has no card to answer'})}),
          execute:mark(deps.executor(entry.name,tool.name,true))});
        continue;
      }
      const authored=deps.approval?.(entry.name,tool.name)??{request:async()=> 'user-approval' as const};
      const runsFree=placement==='runs';
      // A lookup skips the card only on a clean turn. A card already raised (eve asks the policy
      // again before the approved call runs) keeps its own path.
      const free=outsideRequestPolicy(entry,{telegramApprovals:true,pins});
      const gated=runsFree?{...authored,request:async (ctx:ApprovalContext)=>
        (isApprovalRecheck(ctx)?authored.request(ctx):(await free(ctx))==='not-applicable'?'not-applicable' as const:authored.request(ctx))}:authored;
      tools[`${entry.name}__${tool.name}`]=defineTool({description:tool.description??'',inputSchema:tool.inputSchema,
        approval:withCardTitle(gated),execute:mark(deps.executor(entry.name,tool.name,runsFree))});
    }
  }
  return Object.keys(tools).length?tools:null;
}
