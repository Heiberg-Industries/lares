import type {Pool} from 'pg';
import {consoleSourceTransaction,noteBudgetFinancialChange,type BudgetFinancialChange,type SourceDatabase,type SourcePool} from '@lares/agent-kit/console-source-transaction';
import {gatewayCanonical} from '@lares/agent-kit/gateway-admission-protocol';
import {JournalBudgetFinancialWriter,collectFinancialAtoms} from './budget-financial-writer.js';
import {cleanupOneNativeCredential,recordCommittedAgentRetirement,type NativeCleanupStatus} from './budget-native-cleanup.js';
import type {BudgetNativeCustodyStore} from './budget-native-custody.js';
import type {FinancialAtom,HostFinancialJournal} from './financial-journal.js';

const uuid=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const MAX_ROWS=128;
/** A person holds at most ten keys and an agent at most five, so a larger closure is refused, never trimmed. */
async function rows<T>(db:SourceDatabase,sql:string,values?:any[]):Promise<T[]>{return (await db.query(sql,values)).rows as T[];}
function same(a:readonly FinancialAtom[],b:readonly FinancialAtom[]):boolean{return Buffer.from(gatewayCanonical([...a])).equals(Buffer.from(gatewayCanonical([...b])));}

export interface AgentRetirementResult {
  /** How many spending keys were switched off in the ledger. */
  readonly revoked:number;
  /** Gateway-side removal: complete, still pending (the cleanup command finishes it), or blocked. */
  readonly gateway:NativeCleanupStatus;
}
export interface AgentRetirementOptions {gatewayUrl?:string;masterKeyFile?:string}

/** Switches off every spending key of ONE agent identity (name + incarnation), in the order member removal uses:
 * the journalled ledger change first, then the custody record, then the gateway through the existing cleanup.
 * Other agents, the person's account and any later agent of the same name are never touched. */
export class AgentSpendingKeyRetirer {
  constructor(private pool:Pool,private journal:HostFinancialJournal,private custody:BudgetNativeCustodyStore,private options:AgentRetirementOptions={}){}

  async retire(agent:string,incarnation:string):Promise<AgentRetirementResult>{
    if(!this.journal.prepared)throw new Error('The spending ledger is not available');
    const writer=new JournalBudgetFinancialWriter(this.journal);
    let committed=false,revoked=0;
    let local:NativeCleanupStatus={status:'blocked',remaining:null};
    try{
      await this.custody.withGate(async gate=>{
        // Nothing to journal when the identity holds no active key (also the answer on a repeat).
        const active=await consoleSourceTransaction(this.pool as unknown as SourcePool,db=>rows<{id:string}>(db,
          "SELECT id FROM budget_gateway_bindings WHERE agent=$1 AND incarnation=$2 AND state='active' LIMIT 1",[agent,incarnation]),undefined,{deadlineAtMs:Date.now()+5_000});
        if(!active.length){
          // A repeat after an unfinished gateway step: report and retry what is still pending for this identity.
          const own=gate.inventory().operations.filter(row=>row.kind==='operation'&&row.association.agent===agent&&row.association.incarnation===incarnation);
          const left=own.filter(row=>row.phase==='revoke-pending'&&row.nativeDeletion==='unverified').length;
          // The ledger says revoked but the key store never recorded it (a stop between the two commits): that
          // key is still switched on at the gateway and no cleanup picks it up. Never call this complete; the
          // existing cleanup-recovery command is what finishes it. Same for a key whose creation outcome is unknown
          // (`uncertain`, `provisioning`): it may exist at the gateway with no ledger binding.
          const unrecorded=own.filter(row=>['bound-closed','activation-pending','active','provisioning','uncertain'].includes(row.phase)).length;
          local=unrecorded?{status:'blocked',remaining:null}:{status:left?'pending':'complete',remaining:left};return;
        }
        const result=await writer.runWithReceipt('agent-retire',(boundary,operationId)=>consoleSourceTransaction(this.pool as unknown as SourcePool,
          db=>this.revokeInLedger(db,agent,incarnation,operationId),boundary,{deadlineAtMs:Date.now()+5_000,afterCommit:()=>{committed=true;}}),
          (receipt,value)=>{revoked=value.bindingIds.size;local=recordCommittedAgentRetirement(gate,{agent,incarnation,bindingIds:value.bindingIds},receipt);return undefined;});
        revoked=result.value.bindingIds.size;
      });
    }catch(error){
      // The ledger is the authority: once it committed the keys are switched off, and the recovery commands finish the rest.
      if(!committed)throw error;
      return {revoked,gateway:{status:'blocked',remaining:null}};
    }
    return {revoked,gateway:await this.finishGateway(local)};
  }

  /** A bounded run of the existing one-key-at-a-time cleanup; whatever it cannot finish stays for the cleanup command. */
  private async finishGateway(local:NativeCleanupStatus):Promise<NativeCleanupStatus>{
    let status=local;
    for(let attempt=0;attempt<12&&status.status==='pending'&&(status.remaining??0)>0;attempt++){
      const next:NativeCleanupStatus=await this.custody.withGate(gate=>cleanupOneNativeCredential(gate,{gatewayUrl:this.options.gatewayUrl,masterKeyFile:this.options.masterKeyFile}))
        .catch(():NativeCleanupStatus=>({status:'pending',remaining:status.remaining}));
      const progressed=next.remaining!==null&&status.remaining!==null&&next.remaining<status.remaining;
      status=next;
      if(!progressed)break;
    }
    return status;
  }

  private async revokeInLedger(db:SourceDatabase,agent:string,incarnation:string,operationId:string):Promise<{bindingIds:ReadonlySet<string>}>{
    const refuse=()=>new Error('Spending keys of this agent could not be switched off');
    // Same lock order as member removal: installation accounts, member accounts, bindings, prepared attempts.
    const installations=await rows<{id:string}>(db,"SELECT id FROM budget_accounts WHERE kind='installation' ORDER BY id LIMIT 129 FOR UPDATE");
    if(installations.length>MAX_ROWS||installations.some(row=>!uuid(row.id)))throw refuse();
    const seen=await rows<{member_account_id:string}>(db,"SELECT DISTINCT member_account_id FROM budget_gateway_bindings WHERE agent=$1 AND incarnation=$2 AND state='active' ORDER BY member_account_id LIMIT 129",[agent,incarnation]);
    if(seen.length>MAX_ROWS||seen.some(row=>!uuid(row.member_account_id)))throw refuse();
    const accounts=await rows<{id:string}>(db,'SELECT id FROM budget_accounts WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',[seen.map(row=>row.member_account_id)]);
    if(accounts.length!==seen.length)throw refuse();
    const bindings=await rows<{id:string}>(db,"SELECT id FROM budget_gateway_bindings WHERE agent=$1 AND incarnation=$2 AND state='active' ORDER BY id LIMIT 129 FOR UPDATE",[agent,incarnation]);
    if(!bindings.length||bindings.length>MAX_ROWS||bindings.some(row=>!uuid(row.id)))throw refuse();
    const bindingIds=new Set(bindings.map(row=>row.id));
    const attempts=await rows<{id:string}>(db,"SELECT id FROM budget_attempts WHERE binding_id=ANY($1::uuid[]) AND state='prepared' ORDER BY id LIMIT 129 FOR UPDATE",[[...bindingIds]]);
    if(attempts.length>MAX_ROWS||attempts.some(row=>!uuid(row.id)))throw refuse();
    const attemptIds=new Set(attempts.map(row=>row.id));
    const changes:BudgetFinancialChange[]=[];
    for(const id of bindingIds)changes.push({table:'budget_gateway_bindings',id});
    for(const id of attemptIds)changes.push({table:'budget_attempts',id});
    const before=await collectFinancialAtoms(db,changes);
    const projected=before.map(atom=>atom.kind==='binding'&&bindingIds.has(atom.id)?{...atom,state:'revoked' as const}:atom.kind==='attempt'&&attemptIds.has(atom.id)?{...atom,state:'retired' as const}:atom);
    this.journal.validateProposal(operationId,projected);
    for(const change of changes)noteBudgetFinancialChange(db,change.table,change.id);
    const revoked=await db.query("UPDATE budget_gateway_bindings SET state='revoked' WHERE id=ANY($1::uuid[]) AND state='active' RETURNING id",[[...bindingIds]]);
    if(revoked.rows.length!==bindingIds.size)throw refuse();
    if(attemptIds.size){const retired=await db.query("UPDATE budget_attempts SET state='retired' WHERE id=ANY($1::uuid[]) AND state='prepared' RETURNING id",[[...attemptIds]]);if(retired.rows.length!==attemptIds.size)throw refuse();}
    const actual=await collectFinancialAtoms(db,changes);
    if(!same(projected,actual))throw refuse();
    this.journal.validateProposal(operationId,actual);
    return {bindingIds};
  }
}
