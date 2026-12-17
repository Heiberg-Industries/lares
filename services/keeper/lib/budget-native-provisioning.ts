/** Closed native credential provisioning. This service writes only a blocked native key
 * and an active-but-financially-closed binding; it never opens budget accounts or keys. */
import {createHash,randomBytes} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {z} from 'zod';
import {canonicalBudgetMoney} from '@lares/agent-kit/budget-admission-store';
import {definitionSchema,hashOf,parseDefinition} from '@lares/agent-kit/definition';
import {restartPartsApplied} from './restart-parts.js';
import {gatewayCanonical,gatewayHash} from '@lares/agent-kit/gateway-admission-protocol';
import {PgGrantStore} from '@lares/agent-kit/grant-store';
import {consoleSourceTransaction,gateConsoleOrganisation,noteBudgetFinancialChange,requireConsoleSourceOwner,retainSourceTransactionDeadline,type SourceDatabase,type SourcePool,type SourceTransactionBoundary} from '@lares/agent-kit/console-source-transaction';
import {BudgetNativeCredentialClient,MAX_BUDGET_NATIVE_REQUEST_BYTES,type NativeKeyExpectation,type NativeTeamExpectation,type NativeTeamPolicyExpectation,type NativeTeamRosterExpectation,type NativeTeamRosterMemberExpectation,type NativeUserExpectation} from './budget-native-client.js';
import {BudgetNativeCustodyStore,budgetNativeReviewedPolicySchema,NativeCustodyBusy,NATIVE_CUSTODY_MAX_WAIT_MS,abandonedPreparedOperation,neverMadeOperation,switchedOffOperation,type BudgetNativeReviewedPolicy,type NativeCustodyGate,type NativeOperation} from './budget-native-custody.js';
import {KeeperRefusedError} from './actions.js';
import {GATEWAY_NOT_READY,TEAM_STATE_UNCONFIRMED,refusedBeforeAnyChange,replacementHold} from './budget-key-replacement.js';
import {HostFinancialJournal,isJournaledAbort} from './financial-journal.js';
import {JournalBudgetFinancialWriter} from './budget-financial-writer.js';
import {financialAtomFromRow,FINANCIAL_UTC_TIMESTAMP} from './financial-projection.js';

const uuid=z.string().uuid(),generation=z.string().regex(/^(0|[1-9][0-9]{0,18})$/).refine(value=>BigInt(value)<=9_223_372_036_854_775_807n);
const memberId=z.string().min(1).max(128).refine(value=>!/[\u0000-\u001f\u007f]/.test(value));
const agent=z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),purpose=z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),hash=z.string().regex(/^[a-f0-9]{64}$/);
const endpointSchema=z.object({origin:z.string().max(512),hash}).strict().superRefine((value,ctx)=>{
  try{const url=new URL(value.origin);if(!['http:','https:'].includes(url.protocol)||url.origin!==value.origin||url.username||url.password||url.pathname!=='/'||url.search||url.hash)ctx.addIssue({code:'custom',message:'Invalid endpoint origin'});}
  catch{ctx.addIssue({code:'custom',message:'Invalid endpoint origin'});}
});
/** `expectedPolicyDigest`, when given, is the digest of the reviewed policy file the caller checked: the key is made only under
 *  that exact file (lares budget replace-keys pins the policy the owner confirmed). */
export const budgetNativeProvisionRequestSchema=z.object({bindingId:uuid,credentialGeneration:generation,memberId,agent,incarnation:uuid,purposeAlias:purpose,expectedPolicyDigest:hash.optional()}).strict();
const refuse=()=>new Error('Native budget provisioning refused; reconciliation may be required');
/** Making or switching on a key waits its turn at the key store at most this long. The time in line counts against
 * the call's own 20-second deadline, so the work starts only if at least NATIVE_KEY_WORK_AFTER_WAIT_MS of it is left. */
export const NATIVE_KEY_GATE_WAIT_MS=10_000,NATIVE_KEY_WORK_AFTER_WAIT_MS=9_000;
/** The keeper's answer when the key store stayed busy for the whole wait: this call read and made nothing. The host
 * command tells it apart from a fault by these exact words (tests/budget-commands-safety.py pins them). */
export const NATIVE_KEY_STORE_BUSY_NOT_MADE='The spending-key store was busy, so the key was not made.';
/** How long to wait in line: the most allowed, never so long that the work would start with too little time left. */
export function nativeKeyGateWait(deadlineAtMs:number,requested=NATIVE_KEY_GATE_WAIT_MS,now=Date.now()):number {
  return Math.max(1,Math.min(requested,NATIVE_KEY_GATE_WAIT_MS,deadlineAtMs-now-NATIVE_KEY_WORK_AFTER_WAIT_MS));
}
export function nativeProvisioningDeadline(startedAt=Date.now()):{deadlineAtMs:number;check:(now?:number)=>void} {
  const deadlineAtMs=startedAt+20_000;
  return {deadlineAtMs,check:(now=Date.now())=>{if(!Number.isFinite(now)||now>=deadlineAtMs)throw refuse();}};
}
const exact=(a:unknown,b:unknown)=>gatewayCanonical(a).equals(gatewayCanonical(b));
const uuidString=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
type Target=z.infer<typeof endpointSchema>;
type Snapshot={installationId:string;memberAccountId:string;definitionHash:string;active:boolean;extra:boolean;joining:boolean;brainBindingId:string|null;authority:string;monthEndsAt:string;grantValidUntil:string;monotonicDeadline:number};
/** Who may hold more than one key. The owner is the installation's configured owner, set by the host, never a request field.
 * `gateWaitMs` shortens the wait at the key store (tests); it can never lengthen it past NATIVE_KEY_GATE_WAIT_MS. */
export interface BudgetNativeProvisionerOptions {designatedOwnerId?:string;gateWaitMs?:number;
  /** Run with the key store's gate held, before anything is recorded or made: why the reviewed policy the caller pinned no
   *  longer holds, or undefined. The file can change while the call waits for the gate. */
  policyCheck?:()=>string|undefined}
/** An owner's agent may hold its main key plus up to four more, one per other served model name. */
const MAX_KEYS_PER_AGENT=5;
type DispatchDeadline={wallDeadline:number;monotonicDeadline:number};
type DbRow=Record<string,any>;

function moneyNumber(value:string):number {
  const expected=canonicalBudgetMoney(value),number=Number(expected);
  if(!Number.isFinite(number)||number<=0||number>1_000_000_000||canonicalBudgetMoney(String(number))!==expected)throw refuse();
  return number;
}
function nativePolicy(policy:BudgetNativeReviewedPolicy):{team:NativeTeamPolicyExpectation;user:NativeUserExpectation;membership:NativeTeamExpectation;key:NativeKeyExpectation} {
  const checked=budgetNativeReviewedPolicySchema.parse(policy),teamBudget=moneyNumber(checked.team.maxBudget),userBudget=moneyNumber(checked.user.maxBudget),memberBudget=moneyNumber(checked.membership.maxBudget),keyBudget=moneyNumber(checked.key.maxBudget);
  if(checked.team.models.length>16||checked.membership.allowedModels.length>16||checked.key.models.length!==1||!checked.capability.aliases.includes(checked.key.models[0]!))throw refuse();
  return {
    team:{teamId:'',teamMaxBudget:teamBudget,teamBudgetDuration:checked.team.budgetDuration,teamModels:checked.team.models},
    user:{userId:'',maxBudget:userBudget,userRole:checked.user.userRole},
    membership:{teamId:'',teamMaxBudget:teamBudget,teamBudgetDuration:checked.team.budgetDuration,teamModels:checked.team.models,
      memberUserId:'',memberMaxBudget:memberBudget,memberBudgetDuration:checked.membership.budgetDuration,memberModels:checked.membership.allowedModels,memberRole:checked.membership.role},
    key:{keyAlias:'',teamId:'',userId:'',maxBudget:keyBudget,budgetDuration:checked.key.budgetDuration,models:checked.key.models},
  };
}
function validateNativeLimits(policy:BudgetNativeReviewedPolicy,alias:string,bindingId:string):void {
  const values=nativePolicy(policy),teamId='00000000-0000-4000-8000-000000000000',userId=teamId;
  const fits=(body:unknown)=>Buffer.byteLength(JSON.stringify(body),'utf8')<=MAX_BUDGET_NATIVE_REQUEST_BYTES;
  if(!fits({team_id:teamId,max_budget:values.team.teamMaxBudget,models:policy.team.models,budget_duration:policy.team.budgetDuration})||
    !fits({user_id:userId,max_budget:values.user.maxBudget,auto_create_key:false,user_role:policy.user.userRole})||
    !fits({team_id:teamId,max_budget_in_team:values.membership.memberMaxBudget,budget_duration:policy.membership.budgetDuration,
      allowed_models:policy.membership.allowedModels,member:{role:'user',user_id:userId}})||
    !fits({key:`sk-${'a'.repeat(43)}`,key_alias:bindingId,key_type:'llm_api',team_id:teamId,user_id:userId,max_budget:values.key.maxBudget,
      budget_duration:policy.key.budgetDuration,models:[alias],blocked:true}))throw refuse();
}
async function currentMonth(db:SourceDatabase):Promise<{startsAt:string;endsAt:string}> {
  const row=(await db.query(`WITH m AS (SELECT date_trunc('month',clock_timestamp() AT TIME ZONE 'UTC') AS s)
    SELECT to_char(s,'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS starts_at,to_char(s+interval '1 month','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ends_at FROM m`)).rows[0];
  if(typeof row?.starts_at!=='string'||typeof row?.ends_at!=='string')throw refuse();return {startsAt:row.starts_at,endsAt:row.ends_at};
}
async function sourceState(db:SourceDatabase,journal:HostFinancialJournal,policy:BudgetNativeReviewedPolicy,request:z.infer<typeof budgetNativeProvisionRequestSchema>,endpoint:Target,dispatch:DispatchDeadline,designatedOwnerId:string|undefined,expected?:Snapshot,keyFingerprint?:string):Promise<Snapshot> {
  if(performance.now()>=dispatch.monotonicDeadline||dispatch.wallDeadline<=Date.now())throw refuse();
  const deadlineAtMs=dispatch.wallDeadline;
  if(deadlineAtMs!==undefined&&deadlineAtMs<=Date.now())throw refuse();
  await gateConsoleOrganisation(db,request.memberId,undefined,{lock:'update'});requireConsoleSourceOwner(db);
  if(deadlineAtMs!==undefined)retainSourceTransactionDeadline(db,new Date(deadlineAtMs).toISOString());
  const userRows=(await db.query('SELECT id,org_id,status FROM users WHERE id=$1 FOR UPDATE',[request.memberId])).rows;
  if(userRows.length!==1||userRows[0]!.status!=='active'||typeof userRows[0]!.org_id!=='string')throw refuse();
  const providers=(await db.query(`SELECT issuer,subject,tenant_id FROM member_provider_identities WHERE member_id=$1 ORDER BY issuer,subject,tenant_id LIMIT 65 FOR UPDATE`,[request.memberId])).rows;
  if(providers.length<1||providers.length>64||providers.some((p:DbRow)=>typeof p.issuer!=='string'||typeof p.subject!=='string'||typeof p.tenant_id!=='string'))throw refuse();
  const suppression=journal.suppression({canonicalMemberId:request.memberId,providers:providers.map((p:DbRow)=>({issuer:p.issuer,subject:p.subject,tenantId:p.tenant_id}))});
  const month=await currentMonth(db);retainSourceTransactionDeadline(db,month.endsAt);
  const policyRows=(await db.query(`SELECT spend_cap_usd_month FROM org_member_policy WHERE user_id=$1 FOR UPDATE`,[request.memberId])).rows;
  if(policyRows.length!==1)throw refuse();let memberPolicyCap:string;
  try{memberPolicyCap=canonicalBudgetMoney(String(policyRows[0]!.spend_cap_usd_month));if(memberPolicyCap==='0')throw refuse();}catch{throw refuse();}
  // Match account provisioning lock order: source and policy locks first, then the
  // global account lock, before any financial account/window rows.
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('lares-budget-account-provisioning',0))");
  const installRows=(await db.query(`SELECT * FROM budget_accounts WHERE kind='installation' ORDER BY id LIMIT 2 FOR UPDATE`)).rows;
  if(installRows.length!==1)throw refuse();const installation=installRows[0]!;
  if(!uuidString(installation.id)||installation.installation_account_id!==installation.id)throw refuse();
  const active=installation.state==='open'&&installation.reason==='approved';
  if(active){
    let cap:string;try{cap=canonicalBudgetMoney(String(installation.installation_cap));}catch{throw refuse();}
    if(cap==='0'||installation.selected_endpoint!==endpoint.hash||BigInt(String(installation.endpoint_generation))<=0n||typeof installation.recovery_epoch!=='string'||!installation.recovery_epoch.trim())throw refuse();
  }else if(installation.state!=='closed'||installation.reason!=='unreconciled'||installation.selected_endpoint!==null||installation.recovery_epoch!==null)throw refuse();
  const memberRows=(await db.query(`SELECT * FROM budget_accounts WHERE installation_account_id=$1 AND kind='member' AND (live_member_id=$2 OR canonical_suppression_hash=$3) ORDER BY id LIMIT 3 FOR UPDATE`,[installation.id,request.memberId,suppression.canonicalSuppressionHash])).rows;
  if(memberRows.length!==1)throw refuse();const member=memberRows[0]!;
  const storedProviders=Array.isArray(member.provider_suppression_hashes)?[...member.provider_suppression_hashes].sort():[];
  if(!uuidString(member.id)||member.installation_id!==installation.installation_id||member.installation_account_id!==installation.id||member.live_member_id!==request.memberId||member.organisation_id!==userRows[0]!.org_id||
    member.canonical_suppression_hash!==suppression.canonicalSuppressionHash||!exact(storedProviders,suppression.providerSuppressionHashes)||member.selected_endpoint!==null||member.recovery_epoch!==null)throw refuse();
  // A person's first main key needs a closed account; an extra key, or a further agent's main key, needs an open
  // one. Which this is depends on the agent's own model name, so the state is judged after the definition is read.
  const memberClosed=member.state==='closed'&&member.reason==='unreconciled',memberOpen=member.state==='open'&&member.reason==='approved';
  const windowsByAccount=new Map<string,DbRow>();
  for(const account of [installation,member]){
    const windows=(await db.query(`SELECT id,account_id,live_member_id,${FINANCIAL_UTC_TIMESTAMP('starts_at')} AS starts_utc,${FINANCIAL_UTC_TIMESTAMP('ends_at')} AS ends_utc,opening_liability,opening_cap,policy_revision
      FROM budget_windows WHERE account_id=$1 AND starts_at<$3::timestamptz AND ends_at>$2::timestamptz ORDER BY id LIMIT 2 FOR UPDATE`,[account.id,month.startsAt,month.endsAt])).rows;
    if(windows.length!==1||windows[0]!.id!==account.active_window_id||windows[0]!.starts_utc!==month.startsAt||windows[0]!.ends_utc!==month.endsAt)throw refuse();
    windowsByAccount.set(account.id,windows[0]!);
  }
  const installationWindow=windowsByAccount.get(installation.id)!,memberWindow=windowsByAccount.get(member.id)!;
  if(active){
    let installationCap:string,memberWindowCap:string;try{installationCap=canonicalBudgetMoney(String(installation.installation_cap));memberWindowCap=canonicalBudgetMoney(String(memberWindow.opening_cap));}catch{throw refuse();}
    let installationWindowCap:string;try{installationWindowCap=canonicalBudgetMoney(String(installationWindow.opening_cap));}catch{throw refuse();}
    if(installationWindowCap!==installationCap||memberWindowCap!==memberPolicyCap)throw refuse();
  }
  const rows=(await db.query(`SELECT d.definition,d.duties,d.voice,d.hash,d.status,r.ownership,r.ownership_token,r.runtime_control_token,r.state,r.applied_definition,r.pending
    FROM agent_definitions d JOIN agent_resources r ON r.name=d.name WHERE d.name=$1 FOR UPDATE OF d,r`,[request.agent])).rows;
  if(rows.length!==1)throw refuse();const row=rows[0]!;
  let definition,applied;try{definition=parseDefinition(definitionSchema.parse(row.definition));applied=parseDefinition(definitionSchema.parse(row.applied_definition));}catch{throw refuse();}
  const definitionHash=hashOf({definition,dutiesMd:row.duties,voiceMd:row.voice});
  if(row.status!=='valid'||row.hash!==definitionHash||row.ownership!=='owned'||
    row.ownership_token!==request.incarnation||row.runtime_control_token!==request.incarnation||row.state!=='ready'||row.pending!==false||
    !restartPartsApplied(applied,definition,{model:true}))throw refuse();
  // The agent's own model name gets the main key. Any other served name is an extra key.
  const extra=definition.model!==request.purposeAlias;
  let brainBindingId:string|null=null,joining=false;
  if(!extra){
    if(applied.model!==request.purposeAlias||!policy.capability.aliases.includes(request.purposeAlias))throw refuse();
    // A person's first agent finds the account closed. A further agent of the same person finds it open under an
    // open installation and joins it: same account, same month, same limit. The conflict check below still allows
    // one main key per agent, incarnation and name.
    if(memberOpen&&active)joining=true;
    else if(!memberClosed)throw refuse();
  }else{
    // Only the installation's owner, only the chief-of-staff role, only a name the reviewed policy serves,
    // only on an account the main key already opened, and only under the same capability as the main key.
    if(designatedOwnerId===undefined||request.memberId!==designatedOwnerId||definition.role!=='chief-of-staff'||applied.role!=='chief-of-staff'||
      applied.model!==definition.model||!active||!memberOpen||!policy.capability.aliases.includes(request.purposeAlias)||!policy.capability.aliases.includes(definition.model))throw refuse();
    const siblings=(await db.query(`SELECT id,purpose_alias,endpoint_hash,profile_hash FROM budget_gateway_bindings
      WHERE installation_account_id=$1 AND member_account_id=$2 AND agent=$3 AND incarnation=$4 AND state='active' ORDER BY id LIMIT 6 FOR UPDATE`,
      [installation.id,member.id,request.agent,request.incarnation])).rows;
    const brain=siblings.filter((b:DbRow)=>b.purpose_alias===definition.model);
    if(brain.length!==1||brain[0]!.endpoint_hash!==endpoint.hash||brain[0]!.profile_hash!==policy.pricing.capabilityHash||siblings.length>=MAX_KEYS_PER_AGENT||
      siblings.some((b:DbRow)=>b.purpose_alias===request.purposeAlias))throw refuse();
    brainBindingId=String(brain[0]!.id);
  }
  const grant=await new PgGrantStore().captureUseWithExpiry(request.memberId,request.agent,{db:db as unknown as import('pg').PoolClient});
  if(!grant)throw refuse();if(grant.validUntil)retainSourceTransactionDeadline(db,grant.validUntil);
  // One binding per agent, incarnation and model name that can still spend. A switched-off binding never blocks its replacement:
  // after a change of the gateway's models (also back to a model set used before) the new key is the only one that can spend.
  const conflicts=(await db.query(`SELECT id FROM budget_gateway_bindings WHERE id=$1 OR
    (installation_account_id=$2 AND member_account_id=$3 AND agent=$4 AND incarnation=$5 AND purpose_alias=$6 AND state<>'revoked') OR ($7::text IS NOT NULL AND key_fingerprint=$7)
    LIMIT 2 FOR UPDATE`,[request.bindingId,installation.id,member.id,request.agent,request.incarnation,request.purposeAlias,keyFingerprint??null])).rows;
  if(conflicts.length)throw refuse();
  if(policy.pricing.capabilityHash!==gatewayHash(gatewayCanonical(policy.capability)))throw refuse();
  const authority={installation:financialAtomFromRow('account',installation),installationId:installation.installation_id,installationAccountId:installation.installation_account_id,
    installationIdentity:{kind:installation.kind,state:installation.state,reason:installation.reason,selectedEndpoint:installation.selected_endpoint,endpointGeneration:String(installation.endpoint_generation),recoveryEpochHash:installation.recovery_epoch===null?null:createHash('sha256').update(String(installation.recovery_epoch)).digest('hex')},
    installationWindow:financialAtomFromRow('window',installationWindow),installationWindowLiveMemberId:installationWindow.live_member_id??null,
    member:financialAtomFromRow('account',member),memberInstallationId:member.installation_id,memberLiveMemberId:member.live_member_id,memberOrganisationId:member.organisation_id,
    memberIdentity:{kind:member.kind,state:member.state,reason:member.reason,selectedEndpoint:member.selected_endpoint,recoveryEpoch:member.recovery_epoch,endpointGeneration:String(member.endpoint_generation),policyCap:memberPolicyCap},
    memberWindow:financialAtomFromRow('window',memberWindow),memberWindowLiveMemberId:memberWindow.live_member_id??null,
    organisation:{id:userRows[0]!.org_id,status:userRows[0]!.status},providers:providers.map((p:DbRow)=>[p.issuer,p.subject,p.tenant_id]),suppression:{canonical:suppression.canonicalSuppressionHash,providers:suppression.providerSuppressionHashes},
    definition:{definition,duties:row.duties,voice:row.voice,hash:row.hash,status:row.status,applied,ownership:row.ownership,ownershipToken:row.ownership_token,runtimeControlToken:row.runtime_control_token,state:row.state,pending:row.pending},
    grant:{accessRevision:grant.accessRevision,validUntil:grant.validUntil},month,endpoint:{origin:endpoint.origin,hash:endpoint.hash},reviewedPolicyDigest:gatewayHash(gatewayCanonical(policy))};
  const authorityText=gatewayCanonical(authority).toString('utf8');
  if(expected&&(expected.installationId!==installation.id||expected.memberAccountId!==member.id||expected.definitionHash!==definitionHash||expected.authority!==authorityText||expected.active!==active||expected.extra!==extra||expected.joining!==joining||expected.brainBindingId!==brainBindingId||expected.monthEndsAt!==month.endsAt||expected.grantValidUntil!==(grant.validUntil??'')))throw refuse();
  const deadlineObservedAt=performance.now();
  const remaining=(await db.query(`SELECT floor(LEAST(extract(epoch FROM ($1::timestamptz-clock_timestamp()))*1000,
      extract(epoch FROM ($2::timestamptz-clock_timestamp()))*1000))::text AS remaining_ms`,[month.endsAt,grant.validUntil??month.endsAt])).rows[0]?.remaining_ms;
  const remainingMs=Number(remaining);
  if(!Number.isSafeInteger(remainingMs)||remainingMs<1)throw refuse();
  const translated=deadlineObservedAt+remainingMs;
  const monotonicDeadline=Math.min(dispatch.monotonicDeadline,expected?.monotonicDeadline??Number.POSITIVE_INFINITY,translated);
  if(performance.now()>=monotonicDeadline)throw refuse();
  dispatch.monotonicDeadline=monotonicDeadline;
  return {installationId:installation.id,memberAccountId:member.id,definitionHash,active,extra,joining,brainBindingId,authority:authorityText,monthEndsAt:month.endsAt,grantValidUntil:grant.validUntil??'',monotonicDeadline};
}

function teamRoster(team:ReturnType<NativeCustodyGate['reserveTeam']>,users:readonly unknown[],policy:BudgetNativeReviewedPolicy,excludeUnverifiedUserId?:string):NativeTeamRosterExpectation {
  const members:NativeTeamRosterMemberExpectation[]=[];
  for(const value of users){
    if(!value||typeof value!=='object')throw refuse();
    if((value as {kind?:unknown}).kind==='erased-user')throw refuse();
    if((value as {kind?:unknown}).kind!=='user')throw refuse();
    const user=value as {teamOwnershipId:string;nativeUserId:string;userCreateAttempt:string;membershipCreateAttempt:string;membership:{maxBudget:string;budgetDuration:string;allowedModels:readonly string[];role:'user'}};
    if(user.teamOwnershipId!==team.ownershipId)continue;
    if(user.nativeUserId===excludeUnverifiedUserId)continue;
    if(user.userCreateAttempt!=='verified')throw refuse();
    if(user.membershipCreateAttempt!=='verified')throw refuse();
    members.push({userId:user.nativeUserId,maxBudget:moneyNumber(user.membership.maxBudget),budgetDuration:user.membership.budgetDuration,
      models:user.membership.allowedModels,role:user.membership.role});
  }
  members.sort((a,b)=>a.userId.localeCompare(b.userId));
  if(members.length>128)throw refuse();
  return {...teamPolicyExpectation(team,policy),members};
}
function teamPolicyExpectation(team:ReturnType<NativeCustodyGate['reserveTeam']>,policy:BudgetNativeReviewedPolicy):NativeTeamRosterExpectation {
  return {teamId:team.nativeTeamId,teamMaxBudget:moneyNumber(policy.team.maxBudget),teamBudgetDuration:policy.team.budgetDuration,teamModels:policy.team.models,members:[]};
}

/** Trusted host adapter. Endpoint hash is operator-selected and must match the native
 * gateway's LARES_GATEWAY_ENDPOINT_HASH; it is never derived from the URL. */
export class BudgetNativeProvisioner {
  private readonly endpoint:Target;private readonly policy:BudgetNativeReviewedPolicy;private readonly expectations:ReturnType<typeof nativePolicy>;
  constructor(private readonly pool:SourcePool,private readonly journal:HostFinancialJournal,private readonly custody:BudgetNativeCustodyStore,
    private readonly native:BudgetNativeCredentialClient,endpoint:unknown,reviewedPolicy:unknown,private readonly options:BudgetNativeProvisionerOptions={}){
    this.endpoint=endpointSchema.parse(endpoint);this.policy=budgetNativeReviewedPolicySchema.parse(reviewedPolicy);this.expectations=nativePolicy(this.policy);
    if(native.gatewayOrigin!==this.endpoint.origin)throw refuse();
  }

  async provision(raw:unknown):Promise<{state:'bound-closed';bindingId:string;credentialGeneration:string}> {
    const deadline=nativeProvisioningDeadline(),deadlineAtMs=deadline.deadlineAtMs,fresh=deadline.check;
    const dispatch:DispatchDeadline={wallDeadline:deadlineAtMs,monotonicDeadline:performance.now()+Math.max(0,deadlineAtMs-Date.now())-50};
    const request=budgetNativeProvisionRequestSchema.parse(raw),alias=request.purposeAlias;
    if(!this.journal.prepared||!this.policy.capability.aliases.includes(alias)||this.policy.key.models.length!==1||this.policy.key.models[0]!==alias)throw refuse();
    validateNativeLimits(this.policy,alias,request.bindingId);
    const writer=new JournalBudgetFinancialWriter(this.journal);let operationId='',nativeWriteDispatched=false,bindingReceiptPublished=false,entered=false,late=false;
    const waitMs=nativeKeyGateWait(deadlineAtMs,this.options.gateWaitMs);
    try{
      fresh();const result=await this.custody.withGate(async gate=>{
        entered=true;
        // The turn came too late to finish in time: give it back before reading or making anything.
        if(Math.min(deadlineAtMs-Date.now(),dispatch.monotonicDeadline-performance.now())<NATIVE_KEY_WORK_AFTER_WAIT_MS){late=true;return {kind:'busy' as const};}
        const policyChanged=this.options.policyCheck?.();
        if(policyChanged)return {kind:'policy-changed' as const,message:policyChanged};
        fresh();
        const checkpointDeadline=()=>{fresh();if(performance.now()>=dispatch.monotonicDeadline)throw refuse();};
        const sourceTransaction=<T>(work:(db:SourceDatabase)=>Promise<T>,boundary:SourceTransactionBoundary)=>{
          checkpointDeadline();return consoleSourceTransaction(this.pool,work,boundary,{deadlineAtMs,beforeCommit:checkpointDeadline,afterCommit:checkpointDeadline});
        };
        let first:Snapshot;
        try{first=await writer.run('provision',boundary=>sourceTransaction(db=>sourceState(db,this.journal,this.policy,request,this.endpoint,dispatch,this.options.designatedOwnerId),boundary));checkpointDeadline();}
        catch(error){if(isJournaledAbort(error,{journalId:writer.journalId,operation:'provision'}))return {kind:'initial-preflight-refused' as const,error};throw error;}
        // The gateway must answer before anything is claimed or sent. A request that never reached it is not uncertain, so this
        // refuses cleanly and leaves the key store open.
        if(!(await this.native.gatewayReady()))return {kind:'refused-clean' as const,message:GATEWAY_NOT_READY};
        // Repair after a lost response: a spending group marked attempted is checked at the gateway. Present with the reviewed
        // limits, it is adopted; proven absent, the attempt is cleared. Keys recorded as uncertain that were never sent go back
        // to prepared, as nothing of them is at the gateway.
        const stuck=gate.inventory().teams.find(t=>t.installationAccountId===first.installationId&&t.endpoint.hash===this.endpoint.hash&&t.createAttempt==='attempted');
        if(stuck){
          const read=await this.native.readTeamPolicy({...this.expectations.team,teamId:stuck.nativeTeamId});checkpointDeadline();
          if(read.kind==='match')gate.verifyTeamCreated(stuck.ownershipId);
          else if(read.kind==='absent')gate.clearTeamCreate(stuck.ownershipId);
          else return {kind:'refused-clean' as const,message:TEAM_STATE_UNCONFIRMED};
        }
        // Run on every start, not only after a repair: if the keeper stopped between the repair and this release, the team is no
        // longer marked attempted, and the release still has to happen.
        for(const o of gate.inventory().operations)if(o.kind==='operation'&&o.phase==='uncertain'&&o.keyCreateAttempt==='not-attempted')gate.releaseUnsentUncertain(o.operationId);
        const full=gate.inventory();
        // While a replacement waits for keys to make, the room it checked is held for them: only one of those keys is made.
        const held=await replacementHold(this.pool,full,{account:first.memberAccountId,agent:request.agent,incarnation:request.incarnation,alias});
        if(held)return {kind:'replacement-under-way' as const,message:held};
        // Keys switched off and verified deleted at the gateway (a deleted agent's), and keys only recorded and never made under
        // another model set, or for this model name under other prices, neither block, count nor are expected there. Every rule
        // below reads only the others.
        const inventory={...full,operations:full.operations.filter(o=>!switchedOffOperation(o)&&!abandonedPreparedOperation(o,this.policy))};
        // A person's first main key is made while every key of this person is still closed. An extra key, or the main
        // key of a further agent, is made beside active ones, so active keys count as settled and known; a
        // half-finished one never does.
        const besideActive=first.extra||first.joining;
        const settledPhases:readonly string[]=besideActive?['bound-closed','active','prepared']:['bound-closed','prepared'];
        const knownPhases:readonly string[]=besideActive?['bound-closed','active']:['bound-closed'];
        if(first.extra&&!inventory.operations.some(o=>o.kind==='operation'&&o.bindingId===first.brainBindingId&&o.phase==='active'))throw refuse();
        const prior=inventory.operations.find((o):o is NativeOperation=>o.kind==='operation'&&o.bindingId===request.bindingId&&o.credentialGeneration===request.credentialGeneration);
        if(inventory.operations.some(o=>o.kind==='operation'&&o.bindingId===request.bindingId&&o.credentialGeneration!==request.credentialGeneration))throw refuse();
        const existingTeam=inventory.teams.find(t=>t.installationAccountId===first.installationId&&t.endpoint.hash===this.endpoint.hash);
        if(existingTeam?.createAttempt==='attempted')throw new Error('Native custody operation refused');
        if(first.active&&(!existingTeam||existingTeam.createAttempt!=='verified'||existingTeam.endpoint.origin!==this.endpoint.origin||
          existingTeam.capabilityHash!==gatewayHash(gatewayCanonical(this.policy.capability))||!exact(existingTeam.policy,this.policy.team)))throw refuse();
        const existingUser=inventory.users.find((u):u is Extract<typeof u,{kind:'user'}>=>u.kind==='user'&&u.accountId===first.memberAccountId&&u.endpoint.hash===this.endpoint.hash);
        if(existingUser&&(existingUser.userCreateAttempt==='attempted'||existingUser.membershipCreateAttempt==='attempted'||
          inventory.operations.some(o=>o.kind==='operation'&&o.userOwnershipId===existingUser.ownershipId&&!settledPhases.includes(o.phase))))throw new Error('Native custody operation refused');
        // An open account means an earlier agent's key of this person was switched on. If the key store does not show
        // that, the two disagree: make nothing.
        // The one exception: every earlier key of this person is switched off and gone (their agents were deleted). Their
        // account stays open, and the first key made again joins it, as long as nothing else of theirs is in the key store
        // but keys only recorded and never made, which are neither at the gateway nor in the ledger.
        const rejoining=first.joining&&!!existingUser&&full.operations.some(o=>o.kind==='operation'&&o.userOwnershipId===existingUser.ownershipId&&switchedOffOperation(o))&&
          !inventory.operations.some(o=>o.kind==='operation'&&o.userOwnershipId===existingUser.ownershipId&&!neverMadeOperation(o)&&!(o.bindingId===request.bindingId&&o.credentialGeneration===request.credentialGeneration));
        if(first.joining&&!rejoining&&(!existingUser||!inventory.operations.some(o=>o.kind==='operation'&&o.userOwnershipId===existingUser.ownershipId&&o.phase==='active')))throw new Error('Native custody operation refused');
        // Switching a key on refuses once the person already holds ten others, and a key that can never be switched
        // on has no clean-up command. Count the same keys now and refuse before anything is made or recorded; this
        // refusal leaves the key store open, as nothing is uncertain.
        if(existingUser&&new Set(inventory.operations.filter(o=>o.kind==='operation'&&o.userOwnershipId===existingUser.ownershipId&&knownPhases.includes(o.phase)&&
          !(o.bindingId===request.bindingId&&o.credentialGeneration===request.credentialGeneration)).map(o=>(o as NativeOperation).keyFingerprint)).size>=10)throw new Error('Native custody operation refused');
        const team=gate.reserveTeam(first.installationId,this.endpoint,this.policy),user=gate.reserveUser(first.memberAccountId,team.ownershipId,this.policy);
        if(team.createAttempt==='attempted'||user.userCreateAttempt==='attempted'||user.membershipCreateAttempt==='attempted'||inventory.operations.some(o=>o.kind==='operation'&&o.userOwnershipId===user.ownershipId&&!settledPhases.includes(o.phase)))throw new Error('Native custody operation refused');
        const targetMembershipVerified=user.userCreateAttempt==='verified'&&user.membershipCreateAttempt==='verified';
        const priorTeamRoster=teamRoster(team,inventory.users,this.policy,targetMembershipVerified?undefined:user.nativeUserId);
        const association={agent:request.agent,incarnation:request.incarnation,definitionHash:first.definitionHash,purposeAlias:alias};let key:string;
        if(prior){
          if(prior.phase!=='prepared'||prior.userOwnershipId!==user.ownershipId||!exact(prior.association,association)||prior.policyDigest!==gatewayHash(gatewayCanonical(this.policy))||
            prior.keyCreateAttempt!=='not-attempted'||!exact(prior.reviewedPolicy,this.policy))throw refuse();
          operationId=prior.operationId;key=gate.readKey(operationId);
        }else{
          key=`sk-${randomBytes(32).toString('base64url')}`;
          const prepared=gate.prepareOperation({bindingId:request.bindingId,credentialGeneration:request.credentialGeneration,userOwnershipId:user.ownershipId,association,reviewedPolicy:this.policy},key);
          operationId=prepared.operationId;
        }
        const operation=gate.readOperation(operationId);
        if(operation.phase!=='prepared'||operation.keyCreateAttempt!=='not-attempted')throw refuse();
        checkpointDeadline();await writer.run('provision',boundary=>sourceTransaction(db=>sourceState(db,this.journal,this.policy,request,this.endpoint,dispatch,this.options.designatedOwnerId,first,operation.keyFingerprint),boundary));checkpointDeadline();
        // Checked again right before the first write to the gateway: the reads above take time, and the file can change meanwhile.
        // Stopped here, the key is only recorded, never sent anywhere: a later run makes it under the same policy, or leaves it.
        const policyChangedLate=this.options.policyCheck?.();
        if(policyChangedLate)return {kind:'policy-changed' as const,message:policyChangedLate};
        gate.beginProvisioning(operationId);
        const markUncertain=():never=>{try{gate.recordUncertain(operationId);}catch{}throw refuse();};
        const check=(result:{kind:string}):void=>{if(result.kind!=='match')markUncertain();};
        const checkpoint=():void=>{try{checkpointDeadline();}catch(error){if(nativeWriteDispatched)markUncertain();throw error;}};

        const teamExpectation={...this.expectations.team,teamId:team.nativeTeamId} satisfies NativeTeamPolicyExpectation;
        if(team.createAttempt==='verified'){checkpoint();const read=await this.native.readTeamPolicy(teamExpectation);checkpoint();check(read);}
        else{
          if(team.createAttempt!=='not-attempted')throw refuse();
          checkpoint();const claimed=gate.claimTeamCreate(team.ownershipId);checkpoint();
          nativeWriteDispatched=true;try{await this.native.createTeam({teamId:claimed.nativeTeamId,maxBudget:teamExpectation.teamMaxBudget,budgetDuration:teamExpectation.teamBudgetDuration,models:teamExpectation.teamModels});}catch{}checkpoint();
          const read=await this.native.readTeamPolicy(teamExpectation);checkpoint();check(read);gate.verifyTeamCreated(team.ownershipId);
        }

        const userExpectation={...this.expectations.user,userId:user.nativeUserId} satisfies NativeUserExpectation;
        if(user.userCreateAttempt==='verified'){checkpoint();const read=await this.native.readUser(userExpectation);checkpoint();check(read);}
        else{
          if(user.userCreateAttempt!=='not-attempted')throw refuse();
          checkpoint();const claimed=gate.claimUserCreate(user.ownershipId);checkpoint();
          nativeWriteDispatched=true;try{await this.native.createUser({userId:claimed.nativeUserId,maxBudget:userExpectation.maxBudget,userRole:userExpectation.userRole});}catch{}checkpoint();
          const read=await this.native.readUser(userExpectation);checkpoint();check(read);gate.verifyUserCreated(user.ownershipId);
        }

        const memberExpectation={...this.expectations.membership,teamId:team.nativeTeamId,memberUserId:user.nativeUserId} satisfies NativeTeamExpectation;
        const currentUsers=gate.inventory().users;
        const beforeAdd=teamRoster(team,currentUsers,this.policy,user.membershipCreateAttempt==='verified'?undefined:user.nativeUserId);
        if(!exact(beforeAdd,priorTeamRoster))markUncertain();
        checkpoint();const existingRoster=await this.native.readTeamRoster(beforeAdd);checkpoint();check(existingRoster);
        if(user.membershipCreateAttempt==='verified'){const read=await this.native.readTeamRoster(beforeAdd);checkpoint();check(read);}
        else{
          if(user.membershipCreateAttempt!=='not-attempted')throw refuse();
          checkpoint();const claimed=gate.claimMembershipCreate(user.ownershipId);checkpoint();
          nativeWriteDispatched=true;try{await this.native.addMember({teamId:team.nativeTeamId,userId:user.nativeUserId,maxBudget:memberExpectation.memberMaxBudget,
            budgetDuration:memberExpectation.memberBudgetDuration,models:memberExpectation.memberModels,role:'user'});}catch{}checkpoint();
          const read=await this.native.readTeamRoster({...beforeAdd,members:[...beforeAdd.members,{userId:user.nativeUserId,maxBudget:memberExpectation.memberMaxBudget,
            budgetDuration:memberExpectation.memberBudgetDuration,models:memberExpectation.memberModels,role:memberExpectation.memberRole}].sort((a,b)=>a.userId.localeCompare(b.userId))});checkpoint();check(read);gate.verifyMembershipCreated(user.ownershipId);
        }

        const related=inventory.operations.filter((o):o is NativeOperation=>o.kind==='operation'&&o.userOwnershipId===user.ownershipId);
        if(related.some(o=>!settledPhases.includes(o.phase)))markUncertain();
        const known=[...new Set(related.filter(o=>knownPhases.includes(o.phase)).map(o=>o.keyFingerprint))].filter(f=>f!==operation.keyFingerprint).sort();
        checkpoint();const before=await this.native.listOwnedKeys(user.nativeUserId);checkpoint();
        if(before.kind!=='match'||!exact([...before.value].sort(),known)||known.length>=10)markUncertain();
        checkpoint();const claimed=gate.claimKeyCreate(operationId),secret=gate.readKey(operationId);checkpoint();
        nativeWriteDispatched=true;try{await this.native.createBlockedKey({key:secret,keyAlias:request.bindingId,teamId:team.nativeTeamId,userId:user.nativeUserId,maxBudget:this.expectations.key.maxBudget,
          budgetDuration:this.expectations.key.budgetDuration,models:[alias]});}catch{}checkpoint();
        const keyExpectation={...this.expectations.key,keyAlias:request.bindingId,teamId:team.nativeTeamId,userId:user.nativeUserId} satisfies NativeKeyExpectation;
        const lookup=await this.native.lookupKey(claimed.keyFingerprint,keyExpectation);checkpoint();check(lookup);
        const after=await this.native.listOwnedKeys(user.nativeUserId);checkpoint();
        if(after.kind!=='match'||!exact([...after.value].sort(),[...known,operation.keyFingerprint].sort()))markUncertain();
        const fullRoster=await this.native.readTeamRoster(teamRoster(team,gate.inventory().users,this.policy));checkpoint();check(fullRoster);
        gate.verifyKeyCreated(operationId);gate.recordNativeBlockedVerification(operationId);
        checkpoint();const committed=await writer.runWithReceipt('provision',async(boundary,financialOperationId)=>{
          checkpoint();
          gate.linkFinancialOperation(operationId,financialOperationId,this.journal.id);
          return sourceTransaction(async db=>{
            const current=await sourceState(db,this.journal,this.policy,request,this.endpoint,dispatch,this.options.designatedOwnerId,first,operation.keyFingerprint);
            if(current.installationId!==first.installationId||current.memberAccountId!==first.memberAccountId||current.authority!==first.authority)throw refuse();
            const row=(await db.query(`INSERT INTO budget_gateway_bindings(id,installation_account_id,member_account_id,live_member_id,endpoint_hash,credential_generation,key_fingerprint,agent,incarnation,native_team,native_user,purpose_alias,profile_hash,maximum_liability,pricing_profile,state)
              VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,'active') RETURNING id`,
              [request.bindingId,current.installationId,current.memberAccountId,request.memberId,this.endpoint.hash,request.credentialGeneration,operation.keyFingerprint,request.agent,request.incarnation,
                team.nativeTeamId,user.nativeUserId,alias,this.policy.pricing.capabilityHash,this.policy.maximumLiability,JSON.stringify(this.policy.pricing)])).rows[0];
            if(!row||row.id!==request.bindingId)throw refuse();noteBudgetFinancialChange(db,'budget_gateway_bindings',request.bindingId);
            return {state:'bound-closed' as const,bindingId:request.bindingId,credentialGeneration:request.credentialGeneration};
          },boundary);
        },receipt=>{checkpointDeadline();gate.recordBoundClosed(operationId,receipt);bindingReceiptPublished=true;checkpointDeadline();return undefined;});
        checkpointDeadline();
        return {kind:'bound-closed' as const,value:committed.value};
      },{waitMs});
      if(result.kind==='busy')throw new NativeCustodyBusy();
      if(result.kind==='initial-preflight-refused')throw result.error;
      if(result.kind==='refused-clean')throw new KeeperRefusedError(result.message);
      if(result.kind==='replacement-under-way')throw new KeeperRefusedError(result.message);
      if(result.kind==='policy-changed')throw new KeeperRefusedError(result.message);
      fresh();if(performance.now()>=dispatch.monotonicDeadline)throw refuse();
      return result.value;
    }catch(error){
      // Busy is told apart only when nothing was started: the wait ran out, or the turn came too late. Every other
      // error, a closed or frozen store among them, keeps the refusal below.
      if(error instanceof NativeCustodyBusy&&(!entered||late))throw new KeeperRefusedError(NATIVE_KEY_STORE_BUSY_NOT_MADE);
      // Refused before anything was recorded or made.
      if(refusedBeforeAnyChange(error))throw error;
      // Waits its turn: the gate may have passed straight to someone in line, and this record must not be turned away.
      if(operationId&&nativeWriteDispatched&&!bindingReceiptPublished){try{await this.custody.withGate(gate=>{gate.recordUncertain(operationId);return Promise.resolve();},{waitMs:NATIVE_CUSTODY_MAX_WAIT_MS});}catch{/* Existing custody remains frozen or records the uncertainty. */}}
      throw error instanceof Error&&error.message==='Native budget provisioning refused; reconciliation may be required'?error:refuse();
    }
  }
}
