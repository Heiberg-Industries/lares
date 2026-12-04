import { defineDynamic } from 'eve/tools';
import { approvalResponderOf } from '@lares/agent-kit/approval-execution';
import { resolveOutsideTools, type AcceptedOutsideTool } from '@lares/agent-kit/outside-connections';
import { outsideToolsInEffect } from '@lares/agent-kit/outside-tools';
import { verifyPrivateConsoleSession } from '@lares/agent-kit/private-console-surface';
import { hasConsoleTurnAuthorityTag } from '@lares/agent-kit/console-turn-authority';
import { thisAgent, withSwitchesNow } from '../../lib/definition.js';
import { doorPlaceOf, placeKind } from '@lares/agent-kit/outside-place';
import { acceptedOutsideTools, acceptedOutsideToolsOnDoor, runOutsideTool, runOutsideToolWithoutCard, runOutsideToolWithoutCardOnDoor, requestOutsideApproval, respondOutsideApproval } from '../../lib/outside-tools.js';

// Outside tools: ordinary tools whose approval is always the object form (request, response, and the
// card title). eve 1.0 runs this function before every model call, so what must not repeat is kept
// with `ctx.memo` (plain JSON, keyed on the session): whether this is a verified private conversation,
// and each connection's accepted tool catalog, read through Keeper. A connection that cannot be read
// is left out and tried again at the next evaluation; a failed read is never kept.
export default defineDynamic(async (ctx) => {
 const privateSession=await ctx.memo(['outside-private',ctx.session.id,hasConsoleTurnAuthorityTag(ctx)],()=>verifyPrivateConsoleSession(ctx));
 // A chat door (Slack, Telegram, ...) has no console session. Its place is a private chat of the claimed person, or a shared room
 // (the claimed person or someone else): the one placement rule in the kit says which tools each place is offered (a room: Public
 // lookups only), and Keeper checks the same rule, the claim and the owner's switch for the room on every call. Any other conversation gets nothing.
 const doorPlace=privateSession?undefined:doorPlaceOf(ctx);
 const onDoor=doorPlace!==undefined;
 if(!privateSession&&!onDoor)return null;
 const {loaded}=await thisAgent(ctx.session.id);
 // The conversation's own definition, with the owner's "run without asking" switches as they are now: this runs before
 // every model call, so a switch flipped in the console reaches an open conversation at its next step.
 const definition=await withSwitchesNow(loaded);
 const catalog=new Map<string,AcceptedOutsideTool[]>();
 for(const entry of outsideToolsInEffect(definition)){
  try{catalog.set(entry.name,await ctx.memo(['outside-tools',ctx.session.id,entry.name,...(doorPlace?['door',doorPlace.kind,'room' in doorPlace?doorPlace.room:'']:[])],()=>onDoor?acceptedOutsideToolsOnDoor(ctx as never,entry.name):acceptedOutsideTools(ctx as never,entry.name)));}catch{/* left out */}
 }
 if(doorPlace)return resolveOutsideTools(definition,{
  place:placeKind(doorPlace),
  acceptedTools:async connection=>{const tools=catalog.get(connection);if(tools===undefined)throw new Error('Outside connection unavailable');return tools;},
  executor:(connectionName,toolName)=>async (input,toolCtx)=>runOutsideToolWithoutCardOnDoor(connectionName,toolName,input,toolCtx as never),
 });
 return resolveOutsideTools(definition,{
  acceptedTools:async connection=>{const tools=catalog.get(connection);if(tools===undefined)throw new Error('Outside connection unavailable');return tools;},
  approval:(connectionName,toolName)=>({
   request:async approvalCtx=>requestOutsideApproval(connectionName,toolName,approvalCtx) as never,
   response:async responseCtx=>respondOutsideApproval(connectionName,toolName,responseCtx) as never,
  }),
  executor:(connectionName,toolName,runsFree)=>async (input,toolCtx)=>runsFree&&approvalResponderOf(toolCtx)===undefined
   ?runOutsideToolWithoutCard(connectionName,toolName,input,toolCtx as never)
   :runOutsideTool(connectionName,toolName,input,toolCtx as never),
 });
});
