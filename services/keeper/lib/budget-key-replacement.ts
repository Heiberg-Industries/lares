/** Host-only steps behind `lares budget replace-keys`: moving an installation's spending keys onto a new model set.
 *
 * Changing a job's model changes the reviewed policy's fingerprint (its `capabilityHash`), and every key, the budget team
 * and every ledger binding is tied to that fingerprint. So once the reviewed policy file names the new model set, each
 * agent's keys are switched off (the ledger first, then the key store, then the gateway), the team moves to the new
 * fingerprint, and the keys are made and switched on again through the ordinary provisioning and activation steps.
 *
 * Only the fingerprint, and the prices of the jobs whose model changed, may differ. The installation limit, each person's
 * limit, the model names, the gateway address and the prices of every job whose model stayed are checked to be exactly as
 * they were BEFORE anything is switched off; a change to any of them is refused with nothing changed.
 *
 * The host command decides each next step from what these report, so running it again after an interruption continues
 * from what the ledger and the key store actually record. */
import type {Pool} from 'pg';
import {z} from 'zod';
import {consoleSourceTransaction,type SourceDatabase,type SourcePool} from '@lares/agent-kit/console-source-transaction';
import {gatewayCanonical,gatewayHash} from '@lares/agent-kit/gateway-admission-protocol';
import {KeeperRefusedError,registerAction} from './actions.js';
import type {AgentSpendingKeyRetirer} from './budget-agent-retirement.js';
import {NATIVE_CUSTODY_MAX_BYTES,NATIVE_CUSTODY_MAX_RECORDS,abandonedPreparedOperation,neverMadeOperation,supersededOperation,switchedOffOperation,type BudgetNativeCustodyStore,type BudgetNativeReviewedPolicy,type NativeCustodyGate,type NativeOperation} from './budget-native-custody.js';
import type {BudgetNativePolicyDocument} from './budget-native-host.js';

const same=(a:unknown,b:unknown)=>gatewayCanonical(a).equals(gatewayCanonical(b));
const agentName=z.string().regex(/^[a-z][a-z0-9-]{1,30}$/);
const digest=z.string().regex(/^[a-f0-9]{64}$/);
/** `expectedPolicyDigest` pins the reviewed policy the owner confirmed: nothing is switched off or moved under any other file. */
export const retireReplacedKeysInput=z.strictObject({agent:agentName,expectedPolicyDigest:digest.optional()});
export const moveTeamInput=z.strictObject({expectedPolicyDigest:digest.optional()});
const GATE_WAIT_MS=10_000;
type Row=Record<string,any>;
type Capability=BudgetNativeReviewedPolicy['capability'];

/** What a model name is routed to: the provider, its address and the model. The same route means the same job, and the
 *  same job must keep its prices. */
export function aliasRoute(capability:Capability,alias:string):string|undefined {
  if(capability.embedding&&capability.embedding.alias===alias)
    return gatewayCanonical(['embedding',capability.embedding.provider,capability.embedding.providerBaseUrl,capability.embedding.model,capability.embedding.maxInputs,capability.embedding.maxInputTokens]).toString('utf8');
  if(!capability.aliases.includes(alias))return undefined;
  const routed=(capability.routes as Record<string,{provider:string;model:string;providerBaseUrl:string}>|undefined)?.[alias];
  if(routed)return gatewayCanonical(['chat',routed.provider,routed.providerBaseUrl,routed.model,capability.maxOutputTokens,capability.maxBodyBytes]).toString('utf8');
  const own=(capability.purposeModels as Record<string,string>|undefined)?.[alias];
  return gatewayCanonical(['chat',capability.provider,capability.providerBaseUrl,own??capability.model,capability.maxOutputTokens,capability.maxBodyBytes]).toString('utf8');
}

/** Why moving from the old policies to the reviewed document must be refused, or undefined when only the fingerprint and
 *  the prices of jobs whose model changed differ. `old` holds one recorded policy per model name. */
export function replacementRefusal(document:BudgetNativePolicyDocument,old:ReadonlyMap<string,BudgetNativeReviewedPolicy>,teamEndpointHash:string|undefined):string|undefined {
  const reviewed=document.policies;
  if(teamEndpointHash!==undefined&&teamEndpointHash!==document.endpointHash)
    return 'The gateway address in the reviewed policy is not the one the keys were made for.';
  // The file reader refuses this too; checked here as well, as a document that names a model twice could switch every key off
  // and then make none for that name.
  const aliases=reviewed.map(policy=>policy.key.models[0]);
  if(reviewed.some(policy=>policy.key.models.length!==1)||new Set(aliases).size!==aliases.length)
    return 'The reviewed policy does not describe each model name exactly once.';
  const hashes=new Set(reviewed.map(policy=>policy.pricing.capabilityHash));
  if(hashes.size!==1)return 'The reviewed policy does not describe one gateway.';
  const first=reviewed[0]!;
  for(const policy of reviewed)
    if(!same(policy.team,first.team)||!same(policy.user,first.user)||!same(policy.membership,first.membership))return 'The reviewed policy is not consistent across model names.';
  for(const [alias,before] of old){
    const after=reviewed.find(policy=>policy.key.models[0]===alias);
    if(!after)return `The reviewed policy no longer serves ${alias}, which holds keys.`;
    if(!same(after.team,before.team))return 'The reviewed policy changes the installation limit or the model names. Only the models and their prices may change.';
    if(!same(after.user,before.user)||!same(after.membership,before.membership)||!same(after.key.maxBudget,before.key.maxBudget)||
      !same(after.key.budgetDuration,before.key.budgetDuration))return 'The reviewed policy changes the per-person limit. Only the models and their prices may change.';
    const route=aliasRoute(after.capability,alias),earlier=aliasRoute(before.capability,alias);
    if(route!==undefined&&route===earlier&&(!same(after.pricing.usdPerMillionTokens,before.pricing.usdPerMillionTokens)||!same(after.pricing.limits,before.pricing.limits)||
      after.pricing.format!==before.pricing.format||after.pricing.notCounted!==before.pricing.notCounted||after.maximumLiability!==before.maximumLiability))
      return `The reviewed policy changes the prices of ${alias}, whose model did not change. Only a job whose model changed may get new prices.`;
  }
  return undefined;
}

/** The digest of a whole reviewed policy document: what `lares budget replace-keys` pins when the owner confirms. */
export function budgetPolicyDocumentDigest(document:BudgetNativePolicyDocument):string {return gatewayHash(gatewayCanonical(document));}
/** How every refusal for a reviewed policy that is no longer the pinned one begins. */
export const POLICY_CHANGED='The reviewed spending policy changed after it was checked';
/** Why a step pinned to `expected` must not go on under `document`, or undefined. */
export function pinnedPolicyRefusal(document:BudgetNativePolicyDocument,expected:string|undefined,outcome='no key was made'):string|undefined {
  return expected!==undefined&&budgetPolicyDocumentDigest(document)!==expected?`${POLICY_CHANGED}, so ${outcome}.`:undefined;
}
/** Refuses when a caller pinned a policy digest and the reviewed file is no longer that policy. */
export function assertPinnedPolicy(document:BudgetNativePolicyDocument,expected:string|undefined,outcome='no key was made'):void {
  const refusal=pinnedPolicyRefusal(document,expected,outcome);
  if(refusal)throw new KeeperRefusedError(refusal);
}
/** The gateway did not answer before the first write: none of the request was sent, so nothing is uncertain and the store stays open. */
export const GATEWAY_NOT_READY='The spending gateway is not answering yet, so the key was not made and nothing was changed. Try the same command again in a minute.';
/** An earlier start left a spending-group creation marked attempted, and the gateway could not say whether the group exists. */
export const TEAM_STATE_UNCONFIRMED='An earlier start may have left a half-made spending group, and the gateway could not confirm it yet, so the key was not made. Try the same command again in a minute.';
/** Refusals a key step gives before it records or changes anything: the caller may pass them on as they are. */
export function refusedBeforeAnyChange(error:unknown):error is KeeperRefusedError {
  return error instanceof KeeperRefusedError&&(error.message===GATEWAY_NOT_READY||error.message===TEAM_STATE_UNCONFIRMED||error.message===REPLACEMENT_UNDER_WAY||error.message===HOLD_UNREAD||error.message.startsWith(POLICY_CHANGED));
}

/** Room a switched-off key's record grows by: its revocation receipt and changed fields. Generous on purpose. */
export const REVOCATION_GROWTH_BYTES=2048;
/** Why the key store has no room for `keysToMake` more key records, or undefined. Switched-off keys stay as records, so this is
 *  checked before any key is switched off: running out of room halfway would leave agents with no key and no way to free room.
 *  The size is reserved on the safe side: each new record as large as the largest record there plus the whole of the largest
 *  reviewed policy it will carry, and each of `keysToSwitchOff` growing by REVOCATION_GROWTH_BYTES, also when no new record is
 *  needed (every key is made with a record already there). Each of `keysToComplete`, a key made with its record already there,
 *  adds no record but is reserved the same bytes as a new one: its record grows as the key is made and switched on. */
export function custodyRoomRefusal(snapshot:{teams:readonly unknown[];users:readonly unknown[];operations:readonly unknown[]},keysToMake:number,
  options:{keysToSwitchOff?:number;keysToComplete?:number;newPolicyBytes?:number;limits?:{records:number;bytes:number}}={}):string|undefined {
  const toMake=Math.max(0,keysToMake),toSwitchOff=Math.max(0,options.keysToSwitchOff??0),toComplete=Math.max(0,options.keysToComplete??0);
  // Keys made with records already there add none, but their records grow, and switching keys off grows theirs.
  if(toMake===0&&toSwitchOff===0&&toComplete===0)return undefined;
  const limits=options.limits??{records:NATIVE_CUSTODY_MAX_RECORDS,bytes:NATIVE_CUSTODY_MAX_BYTES};
  const records=snapshot.teams.length+snapshot.users.length+snapshot.operations.length;
  const perRecord=Math.max(2048,...snapshot.operations.map(op=>gatewayCanonical(op).length))+(options.newPolicyBytes??0)+1;
  const bytes=gatewayCanonical(snapshot).length+(toMake+toComplete)*perRecord+toSwitchOff*REVOCATION_GROWTH_BYTES;
  if(records+toMake>limits.records||bytes>limits.bytes){
    const held=`(it holds ${records} of ${limits.records} records). Nothing was changed.`,plural=(n:number)=>n===1?'':'s';
    if(toMake)return `The spending-key store has no room for ${toMake} new key${plural(toMake)} ${held}`;
    if(toComplete)return `The spending-key store has no room to make ${toComplete} key${plural(toComplete)} already recorded ${held}`;
    return `The spending-key store has no room to switch off ${toSwitchOff} key${plural(toSwitchOff)} ${held}`;
  }
  return undefined;
}

/** Every other change to the key store is refused with this while a replacement is under way. */
export const REPLACEMENT_UNDER_WAY='A spending-key replacement is under way: an agent is still waiting for its new key. Finish it first with: '+
  'sudo lares budget replace-keys. Nothing was changed.';
/** Given instead when the ledger could not be read to tell whether a replacement is under way. */
export const HOLD_UNREAD='The spending ledger could not be read to check for a key replacement under way. Nothing was changed. Run this again in a minute.';
type CustodyInventory=ReturnType<NativeCustodyGate['inventory']>;
const identityOf=(account:string,agent:string,incarnation:string,alias:string)=>`${account}\0${agent}\0${incarnation}\0${alias}`;
/** Of the keys the key store has as made or on, those whose binding the ledger also has as on. Read with the key store's gate
 *  held: an agent's keys are switched off in the ledger and then in the key store within one turn of the gate, so a key made or
 *  on in the key store and off in the ledger is one whose switch-off stopped between the two. Its key may still be at the
 *  gateway, and only the recovery commands finish it. */
export async function keysOnInLedger(pool:Pool|SourcePool,inventory:CustodyInventory):Promise<ReadonlySet<string>> {
  const ids=[...new Set(inventory.operations.flatMap(row=>row.kind==='operation'&&['active','bound-closed'].includes(row.phase)?[row.bindingId]:[]))];
  if(!ids.length)return new Set();
  return new Set((await consoleSourceTransaction(pool as unknown as SourcePool,async(db:SourceDatabase)=>(await db.query(
    "SELECT id::text AS id FROM budget_gateway_bindings WHERE id=ANY($1::uuid[]) AND state='active'",[ids])).rows as Row[],
    undefined,{deadlineAtMs:Date.now()+5_000})).map(row=>String(row.id)));
}
/** The keys a replacement has switched off and not yet switched on again, one per person (ledger account), agent, incarnation and
 *  model name: a key of that identity is switched off, none is on, and the agent still runs that incarnation, is not retired, for
 *  a person who is still an active member; and every key whose switch-off stopped between the ledger and the key store, whatever
 *  became of its agent or person since. The same agents as the replacement's keys still to make: a retired agent's keys are
 *  switched off when it is deleted, and it gets no new key. The room the replacement checked before switching anything off is held for exactly these keys, so
 *  while there are any, the key store takes no other change that could use it up. Read with the key store's gate held: every
 *  change to the ledger or the key store that could alter the answer is made under the same gate. */
export async function keysAwaitingReplacement(pool:Pool|SourcePool,inventory:CustodyInventory):Promise<ReadonlySet<string>> {
  const accountOf=new Map(inventory.users.flatMap(row=>row.kind==='user'?[[row.ownershipId,row.accountId] as const]:[]));
  const ops=inventory.operations.filter((row):row is NativeOperation=>row.kind==='operation');
  const key=(op:NativeOperation)=>identityOf(accountOf.get(op.userOwnershipId)??op.userOwnershipId,op.association.agent,op.association.incarnation,op.association.purposeAlias);
  // On only where the ledger agrees. A key whose switch-off stopped between the ledger and the key store counts as switched off:
  // the room its recovery needs is held like any other.
  const ledgerOn=await keysOnInLedger(pool,inventory);
  const made=(op:NativeOperation)=>['active','bound-closed'].includes(op.phase);
  const on=new Set(ops.filter(op=>op.phase==='active'&&ledgerOn.has(op.bindingId)).map(key));
  // A key whose switch-off stopped between the ledger and the key store is held whatever became of its agent or person since:
  // only the recovery commands finish it, and they need the room it was given.
  const stopped=new Set(ops.filter(op=>made(op)&&!ledgerOn.has(op.bindingId)).map(key));
  const candidates=ops.filter(op=>['revoke-pending','revoked'].includes(op.phase)&&!on.has(key(op))).map(op=>op.bindingId);
  if(!candidates.length)return stopped;
  const rows=await consoleSourceTransaction(pool as unknown as SourcePool,async(db:SourceDatabase)=>(await db.query(
    `SELECT DISTINCT b.member_account_id::text AS account,b.agent,b.incarnation::text AS incarnation,b.purpose_alias FROM budget_gateway_bindings b
      JOIN agent_resources r ON r.name=b.agent AND r.ownership_token=b.incarnation AND r.runtime_control_token=b.incarnation
      JOIN agent_definitions d ON d.name=b.agent AND d.status<>'retired'
      JOIN users u ON u.id=b.live_member_id AND u.status='active'
      WHERE b.id=ANY($1::uuid[]) AND b.state='revoked'`,[[...new Set(candidates)]])).rows as Row[],undefined,{deadlineAtMs:Date.now()+5_000});
  return new Set([...stopped,...rows.map(row=>identityOf(String(row.account),String(row.agent),String(row.incarnation),String(row.purpose_alias)))]);
}
/** Why a key-store change for `identity` (or for no particular key, when absent) must wait for the replacement under way, or
 *  undefined. Making or switching on a key the replacement is waiting for is allowed, whoever does it: its room is held. */
export async function replacementHold(pool:Pool|SourcePool,inventory:CustodyInventory,identity?:{account:string;agent:string;incarnation:string;alias:string}):Promise<string|undefined> {
  // Read with the gate held, before anything is changed: a failed read is a refusal, never a throw, so the key store is not
  // stopped for it.
  let waiting:ReadonlySet<string>;
  try{waiting=await keysAwaitingReplacement(pool,inventory);}catch{return HOLD_UNREAD;}
  if(!waiting.size)return undefined;
  return identity&&waiting.has(identityOf(identity.account,identity.agent,identity.incarnation,identity.alias))?undefined:REPLACEMENT_UNDER_WAY;
}

export interface ReplacementIdentity {agent:string;incarnation:string;memberId:string;aliases:string[];
  /** Keys already recorded (not yet made) on the reviewed model set, by model name: making them again must reuse these ids, or the
   *  agent would hold two keys for one model name and the runtime check would hold it. */
  recorded?:Record<string,{bindingId:string;credentialGeneration:string}>}
export interface ReplacementStatus {
  /** The fingerprint of the reviewed policy file. */
  readonly capabilityHash:string;
  /** The digest of the whole reviewed policy file, prices included. */
  readonly policyDigest:string;
  /** none: no team yet (no key was ever made); current: already moved; old: still on an earlier model set. */
  readonly team:'none'|'current'|'old';
  /** Why the change is refused before anything is switched off, or null. */
  readonly refusal:string|null;
  /** Why the key store has no room for every key still to make, or null. Checked before any key is switched off. */
  readonly capacityRefusal:string|null;
  /** Agents whose keys are still on an earlier model set, with their switched-on model names. */
  readonly toSwitchOff:ReplacementIdentity[];
  /** Calls on those keys that have not finished yet. */
  readonly callsUnderWay:number;
  /** Keys switched off but not yet confirmed deleted at the gateway (the cleanup step finishes them). */
  readonly cleanupPending:number;
  /** Keys in the key store that are neither on nor fully off: nothing may move until they settle. */
  readonly unsettled:number;
  /** Agent identities whose keys were replaced and are not made again yet, with the model names to make. */
  readonly toIssue:ReplacementIdentity[];
  /** Keys made again that are not switched on yet: each is switched on with the ordinary activation step. */
  readonly toActivate:{bindingId:string;credentialGeneration:string;agent:string;alias:string}[];
}

function group(rows:readonly Row[]):ReplacementIdentity[] {
  const found=new Map<string,ReplacementIdentity>();
  for(const row of rows){
    const key=`${row.agent}\0${row.incarnation}\0${row.live_member_id}`;
    const entry=found.get(key)??{agent:String(row.agent),incarnation:String(row.incarnation),memberId:String(row.live_member_id),aliases:[]};
    if(!entry.aliases.includes(String(row.purpose_alias)))entry.aliases.push(String(row.purpose_alias));
    found.set(key,entry);
  }
  return [...found.values()].map(entry=>({...entry,aliases:entry.aliases.sort()})).sort((a,b)=>a.agent.localeCompare(b.agent)||a.memberId.localeCompare(b.memberId));
}

export class BudgetKeyReplacement {
  constructor(private readonly pool:Pool,private readonly custody:BudgetNativeCustodyStore,private readonly readPolicy:()=>BudgetNativePolicyDocument,
    private readonly retirer:()=>AgentSpendingKeyRetirer|undefined,
    /** The key store's limits; tests set smaller ones. */
    private readonly custodyLimits?:{records:number;bytes:number}){}

  private document():BudgetNativePolicyDocument {
    try{return this.readPolicy();}catch{throw new KeeperRefusedError('The reviewed spending policy could not be read. Nothing was changed.');}
  }
  /** Why the step pinned to `expected` must not go on, read again from the file: run with the key store's gate held, right before
   *  the change, as the file can change while the step reads the ledger or waits for the gate. Never throws: a refusal thrown
   *  with the gate held would freeze the key store. A file that cannot be read counts as changed. */
  private pinnedNow(expected:string|undefined,outcome:string):string|undefined {
    if(expected===undefined)return undefined;
    try{return pinnedPolicyRefusal(this.readPolicy(),expected,outcome);}catch{return `${POLICY_CHANGED}, so ${outcome}.`;}
  }

  async status(given?:BudgetNativePolicyDocument):Promise<ReplacementStatus> {return (await this.evaluate(given)).status;}

  /** The status, and the room it needs in the key store, so the same check can run again with the key store's gate held. */
  private async evaluate(given?:BudgetNativePolicyDocument):Promise<{status:ReplacementStatus;roomRefusal:(inventory:Parameters<typeof custodyRoomRefusal>[0])=>string|undefined}> {
    const document=given??this.document(),capabilityHash=document.policies[0]!.pricing.capabilityHash;
    const ledger=await consoleSourceTransaction(this.pool as unknown as SourcePool,async(db:SourceDatabase)=>{
      const q=async(sql:string,values:unknown[]=[])=>(await db.query(sql,values)).rows as Row[];
      const installation=(await q("SELECT id FROM budget_accounts WHERE kind='installation' ORDER BY id LIMIT 2"));
      if(installation.length>1)throw new KeeperRefusedError('The spending ledger names more than one installation. Nothing was changed.');
      const old=await q(`SELECT b.id,b.agent,b.incarnation::text AS incarnation,b.live_member_id,b.member_account_id::text AS member_account_id,b.purpose_alias,COALESCE(d.status='retired',false) AS retired FROM budget_gateway_bindings b
        LEFT JOIN agent_definitions d ON d.name=b.agent
        WHERE b.state='active' AND b.profile_hash<>$1 ORDER BY b.id LIMIT 129`,[capabilityHash]);
      const calls=old.length?Number((await q(`SELECT count(*)::int AS n FROM budget_attempts WHERE binding_id=ANY($1::uuid[]) AND (state IN ('admitted','unknown') OR state='prepared' AND expires_at>clock_timestamp())`,[old.map(row=>row.id)]))[0]!.n):0;
      // A prepared call past its expiry was abandoned before admission; switching the key off retires it with the key.
      // Still to make: the newest binding of an agent, incarnation and model name is switched off and none is on, for an agent that
      // still runs that incarnation, is not retired (a retired agent is being deleted and gets no new key) and a person who is still
      // an active member. Whatever fingerprint the old binding carries: a
      // change cut off after switching off and then put back to the same model set still needs its key made again.
      const issue=await q(`SELECT DISTINCT b.agent,b.incarnation::text AS incarnation,b.live_member_id,b.member_account_id::text AS member_account_id,b.purpose_alias FROM budget_gateway_bindings b
        JOIN agent_resources r ON r.name=b.agent AND r.ownership_token=b.incarnation AND r.runtime_control_token=b.incarnation
        JOIN agent_definitions d ON d.name=b.agent AND d.status<>'retired'
        JOIN users u ON u.id=b.live_member_id AND u.status='active'
        WHERE b.state='revoked' AND NOT EXISTS (SELECT 1 FROM budget_gateway_bindings c
          WHERE c.member_account_id=b.member_account_id AND c.agent=b.agent AND c.incarnation=b.incarnation AND c.purpose_alias=b.purpose_alias
            AND (c.state='active' OR c.created_at>b.created_at))
        ORDER BY b.agent LIMIT 129`);
      return {old,calls,issue};
    },undefined,{deadlineAtMs:Date.now()+5_000});
    // Read with the key store's gate held, beside the ledger state of every key the key store has as made or on: an agent's keys
    // are switched off in the ledger and then in the key store within one turn of the gate, so a key the ledger has as off and the
    // key store as made or on is one whose switch-off stopped between the two. Its key may still be at the gateway, and only the
    // recovery commands finish it. A failed read is given back, not thrown, so the key store is not stopped for it.
    const read=await this.custody.withGate(async gate=>{
      const inventory=gate.inventory();
      const ids=inventory.operations.flatMap(row=>row.kind==='operation'&&['active','bound-closed'].includes(row.phase)?[row.bindingId]:[]);
      try{
        const on=await keysOnInLedger(this.pool,inventory);
        return {inventory,offInLedger:new Set(ids.filter(id=>!on.has(id))),error:undefined};
      }catch(error){return {inventory,offInLedger:new Set<string>(),error};}
    },{waitMs:GATE_WAIT_MS});
    if(read.error)throw read.error;
    const inventory=read.inventory,offInLedger=read.offInLedger;
    const team=inventory.teams.find(row=>row.endpoint.hash===document.endpointHash)??(inventory.teams.length===1?inventory.teams[0]:undefined);
    const ops=inventory.operations.filter((row):row is NativeOperation=>row.kind==='operation');
    const live=ops.filter(op=>!supersededOperation(op,capabilityHash));
    // The prices to keep are those of the model set being replaced. Before the team moves, that is the set the team is on.
    // After it moved, until every key is made again, it is the set of the keys still waiting to be replaced: the check runs
    // on every status, so a policy edited between two runs is caught before the rest of the keys are made.
    // Two people can hold a key for the same agent, incarnation and model name: every key here is also the person's (their ledger
    // account, which their key-store user records), so each keeps its own price history.
    const accountOf=new Map(inventory.users.flatMap(row=>row.kind==='user'?[[row.ownershipId,row.accountId] as const]:[]));
    const keyOf=(op:NativeOperation)=>`${accountOf.get(op.userOwnershipId)??op.userOwnershipId}\0${op.association.agent}\0${op.association.incarnation}\0${op.association.purposeAlias}`;
    const pendingKeys=new Set([...ledger.issue.map(row=>`${row.member_account_id}\0${row.agent}\0${row.incarnation}\0${row.purpose_alias}`),
      ...live.filter(op=>op.phase==='bound-closed').map(keyOf)]);
    // The prices to keep, per model name: every price in use by a key being replaced, not one picked from them (a price-only edit
    // of the policy can leave keys of one model set at different prices). Before the team moves, those are the keys still live on
    // the team's set. Beside them, always, the newest switched-off key of each agent still waiting for its new key, on whatever
    // model set it was, the reviewed one included: the prices that agent last used. A change that goes back to that agent's set
    // keeps that agent's prices for a job whose route did not change, whatever the team's set says.
    const variants=new Map<string,BudgetNativeReviewedPolicy[]>();
    const keep=(alias:string,recorded:BudgetNativeReviewedPolicy)=>{
      const list=variants.get(alias)??[];if(!list.some(other=>same(other,recorded)))list.push(recorded);variants.set(alias,list);
    };
    if(team&&team.capabilityHash!==capabilityHash)
      for(const op of ops)if((op.reviewedPolicy as BudgetNativeReviewedPolicy).pricing.capabilityHash===team.capabilityHash&&op.phase!=='revoked'&&op.phase!=='prepared')
        keep(op.association.purposeAlias,op.reviewedPolicy as BudgetNativeReviewedPolicy);
    if(team){
      const newest=new Map<string,NativeOperation>();
      for(const op of ops){
        const key=keyOf(op);
        if(switchedOffOperation(op)&&pendingKeys.has(key))newest.set(key,op);
      }
      for(const op of newest.values())keep(op.association.purposeAlias,op.reviewedPolicy as BudgetNativeReviewedPolicy);
    }
    // Keys already made on the reviewed model set must carry exactly what the reviewed policy says now: one fingerprint, one price.
    // A key only recorded and never made is not one of them: under other prices it is left behind and a new one is made.
    const madeDifferently=live.some(op=>{
      const recorded=op.reviewedPolicy as BudgetNativeReviewedPolicy;
      if(recorded.pricing.capabilityHash!==capabilityHash||['revoke-pending','revoked'].includes(op.phase)||neverMadeOperation(op))return false;
      const reviewed=document.policies.find(policy=>policy.key.models[0]===op.association.purposeAlias);
      return !reviewed||!same(reviewed,recorded);
    });
    // The document's own checks (one gateway, one team, user and membership policy across model names) run even when no key
    // gives prices to keep: with every agent deleted, the team would otherwise move under only the first model name's policy.
    const refusal=!team?null:madeDifferently?'The reviewed policy changed after some keys were made under it. Put it back as it was when those keys were made.':
      replacementRefusal(document,new Map(),team.endpoint.hash)??
      [...variants].flatMap(([alias,list])=>list.map(recorded=>replacementRefusal(document,new Map([[alias,recorded]]),team.endpoint.hash))).find(Boolean)??null;
    // A key already recorded (never made) under exactly the reviewed policy of its model name is made with its own id, so it
    // needs no new record; one under other prices is left behind.
    // Only a record of the same person: two people can hold a key for the same agent and model name, and provisioning refuses a
    // record that belongs to another person's key-store user.
    const reusable=(agent:string,incarnation:string,alias:string,memberAccountId:string)=>live.find(op=>op.phase==='prepared'&&op.keyCreateAttempt==='not-attempted'&&
      op.association.agent===agent&&op.association.incarnation===incarnation&&op.association.purposeAlias===alias&&
      accountOf.get(op.userOwnershipId)===memberAccountId&&
      document.policies.some(policy=>policy.key.models[0]===alias&&same(policy,op.reviewedPolicy)));
    // Every key still on an earlier set (a retired agent's is only switched off, it gets no new key), and every one already
    // switched off and not made again, needs one new record, unless a record of it is already there. One per person, agent, incarnation and model name.
    const toMake=new Map([...ledger.old.filter(row=>!row.retired),...ledger.issue].map(row=>[`${row.member_account_id}\0${row.agent}\0${row.incarnation}\0${row.purpose_alias}`,row]));
    const keysToMake=[...toMake.values()].filter(row=>!reusable(row.agent,row.incarnation,row.purpose_alias,row.member_account_id)).length;
    // A record already there needs no new one, but it grows as its key is made and switched on: its bytes are still reserved.
    const keysToComplete=toMake.size-keysToMake;
    const accountOfIdentity=new Map(ledger.issue.map(row=>[`${row.agent}\0${row.incarnation}\0${row.live_member_id}`,String(row.member_account_id)]));
    const roomRefusal=(snapshot:Parameters<typeof custodyRoomRefusal>[0])=>custodyRoomRefusal(snapshot,keysToMake,{keysToSwitchOff:ledger.old.length,keysToComplete,limits:this.custodyLimits,
      newPolicyBytes:Math.max(...document.policies.map(policy=>gatewayCanonical(policy).length))});
    const capacityRefusal=roomRefusal(inventory)??null;
    return {roomRefusal,status:{capabilityHash,policyDigest:budgetPolicyDocumentDigest(document),team:!team?'none':team.capabilityHash===capabilityHash?'current':'old',refusal,capacityRefusal,
      toSwitchOff:group(ledger.old),callsUnderWay:ledger.calls,
      // An erased person's old key not yet deleted at the gateway is deleted first too: it is kept only as a cleanup record.
      cleanupPending:live.filter(op=>op.phase==='revoke-pending').length+
        inventory.operations.filter(row=>row.kind==='cleanup'&&row.phase==='revoke-pending'&&row.nativeDeletion==='unverified').length,
      // A key on the reviewed model set that is closed, or only recorded and not yet made ('prepared'), is safe to carry on:
      // making it again with the saved binding id picks it up. Anything else half done must settle first.
      // A closed key ('bound-closed') is settled on any model set: on the reviewed one it is switched on, on an earlier one it is
      // switched off like any other key (a change replaced by another before its keys were switched on).
      // A key made or on in the key store and switched off in the ledger stopped half way through its switch-off: unsettled.
      unsettled:live.filter(op=>!['active','revoke-pending','revoked','bound-closed'].includes(op.phase)&&!abandonedPreparedOperation(op,capabilityHash)&&
        !(op.phase==='prepared'&&(op.reviewedPolicy as BudgetNativeReviewedPolicy).pricing.capabilityHash===capabilityHash)).length+
        ops.filter(op=>offInLedger.has(op.bindingId)).length,
      toIssue:team?.capabilityHash===capabilityHash?group(ledger.issue).map(identity=>{
        const recorded=Object.fromEntries(identity.aliases.flatMap(alias=>{
          const account=accountOfIdentity.get(`${identity.agent}\0${identity.incarnation}\0${identity.memberId}`);
          const op=account===undefined?undefined:reusable(identity.agent,identity.incarnation,alias,account);
          return op?[[alias,{bindingId:op.bindingId,credentialGeneration:op.credentialGeneration}]]:[];
        }));
        return Object.keys(recorded).length?{...identity,recorded}:identity;
      }):[],
      // Only replacements: a closed key on the reviewed model set beside a switched-off one of the same person, agent and model
      // name, whatever fingerprint that one carries (a change put back to the same model set leaves one with the same fingerprint).
      // The same person, as the key store's hold allows switching on only a key a replacement waits for (keysAwaitingReplacement).
      toActivate:live.filter(op=>op.phase==='bound-closed'&&(op.reviewedPolicy as BudgetNativeReviewedPolicy).pricing.capabilityHash===capabilityHash&&
        ops.some(other=>switchedOffOperation(other)&&keyOf(other)===keyOf(op)))
        .map(op=>({bindingId:op.bindingId,credentialGeneration:op.credentialGeneration,agent:op.association.agent,alias:op.association.purposeAlias}))
        .sort((a,b)=>a.agent.localeCompare(b.agent)||a.alias.localeCompare(b.alias))}};
  }

  /** Switch off one agent's keys that are on an earlier model set. Refused, with nothing changed, while the change itself
   *  is refused, a key of the agent is already on the reviewed model set, or a call on its keys is still under way. */
  async retire(agent:string,expectedPolicyDigest?:string):Promise<{revoked:number;gateway:{status:string;remaining:number|null}}> {
    // One read of the policy: the digest check and every rule below judge the same file.
    const document=this.document();assertPinnedPolicy(document,expectedPolicyDigest,'nothing was switched off');
    const {status,roomRefusal}=await this.evaluate(document);
    if(status.refusal)throw new KeeperRefusedError(`${status.refusal} Nothing was changed.`);
    if(status.unsettled)throw new KeeperRefusedError('A spending key is half made or half switched on, so nothing was changed. Check it with sudo lares budget recover --check, then run this again.');
    const own=status.toSwitchOff.filter(entry=>entry.agent===agent);
    if(own.length&&status.capacityRefusal)throw new KeeperRefusedError(status.capacityRefusal);
    if(!own.length)return {revoked:0,gateway:{status:status.cleanupPending?'pending':'complete',remaining:status.cleanupPending}};
    if(status.callsUnderWay)throw new KeeperRefusedError('A model call on these keys has not finished yet. Nothing was changed. Run this again in a minute.');
    const retirer=this.retirer();
    if(!retirer)throw new KeeperRefusedError('Spending keys cannot be switched off on this server. Nothing was changed.');
    let revoked=0,gateway:{status:string;remaining:number|null}={status:'complete',remaining:0};
    for(const incarnation of [...new Set(own.map(entry=>entry.incarnation))]){
      // The policy and the room are checked again with the key store's gate held, right before the switch-off: nothing can
      // change either in between.
      const result=await retirer.retire(agent,incarnation,{refuseCallsUnderWay:true,replacing:true,
        roomRefusal:inventory=>this.pinnedNow(expectedPolicyDigest,'nothing more was switched off')??roomRefusal(inventory)});
      if(result.noRoom)throw new KeeperRefusedError(`${result.noRoom}${revoked?' The keys switched off so far stay off.':''}`);
      if(result.callsUnderWay)throw new KeeperRefusedError(`A model call on the keys of ${agent} is still under way${revoked?'; the keys switched off so far stay off':''}. Run this again in a minute.`);
      revoked+=result.revoked;gateway=result.gateway;
    }
    return {revoked,gateway};
  }

  /** Move the team to the reviewed fingerprint once every key of it is switched off and gone at the gateway. */
  async moveTeam(expectedPolicyDigest?:string):Promise<{moved:boolean}> {
    const document=this.document();assertPinnedPolicy(document,expectedPolicyDigest,'the team was not moved');
    const status=await this.status(document);
    if(status.team!=='old')return {moved:false};
    if(status.refusal)throw new KeeperRefusedError(`${status.refusal} Nothing was changed.`);
    if(status.toSwitchOff.length||status.cleanupPending||status.unsettled)
      throw new KeeperRefusedError('Some spending keys are still on or not yet deleted at the gateway. Nothing was changed. Run this again.');
    // Every key still to be made must fit before the team moves: once it moves, keys can only be made on the new set.
    if(status.capacityRefusal)throw new KeeperRefusedError(status.capacityRefusal);
    const policy=document.policies[0]!;
    // Refusals with the gate held are returned, not thrown: a throw there would freeze the key store.
    const refused=await this.custody.withGate(async gate=>{
      const changed=this.pinnedNow(expectedPolicyDigest,'the team was not moved');
      if(changed)return changed;
      const team=gate.inventory().teams.find(row=>row.endpoint.hash===document.endpointHash);
      if(!team)return 'The budget team was not found. Nothing was changed.';
      gate.moveTeamCapability(team.ownershipId,policy);
      return undefined;
    },{waitMs:GATE_WAIT_MS});
    if(refused)throw new KeeperRefusedError(refused);
    return {moved:true};
  }
}

export function registerBudgetKeyReplacementActions(replacement:BudgetKeyReplacement):void {
  registerAction({name:'budget.replacement-status',hostOnly:true,input:z.strictObject({}),run:()=>replacement.status(),
    successDetail:()=> 'spending key replacement status read'});
  registerAction({name:'budget.retire-replaced-keys',hostOnly:true,input:retireReplacedKeysInput,run:input=>replacement.retire(input.agent,input.expectedPolicyDigest),
    successDetail:result=>`${result.revoked} spending key(s) switched off for a model change`});
  registerAction({name:'budget.move-team',hostOnly:true,input:moveTeamInput,run:input=>replacement.moveTeam(input.expectedPolicyDigest),
    successDetail:result=>result.moved?'budget team moved to the reviewed model set':'budget team already on the reviewed model set'});
}
