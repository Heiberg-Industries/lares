import {chmodSync,fsyncSync,lstatSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {basename,dirname,join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {PostgreSqlContainer,type StartedPostgreSqlContainer} from '@testcontainers/postgresql';
import {Pool} from 'pg';
import {afterAll,beforeAll,expect,it,vi} from 'vitest';
import {quiet} from './helpers/quiet-pool.js';
import {HostFinancialJournal} from '../lib/financial-journal.js';
import {prepareFinancialCustody} from '../lib/financial-continuity.js';
import {openBudgetMonth,provisionBudgetAccounts,startBudgetMonthOpening} from '../lib/budget-account-provisioning.js';
import {registerInitialMemberBudgetActions} from '../lib/initial-member-budget.js';
import {KeeperRefusedError,resetActions,runAction} from '../lib/actions.js';
import {provisionEngineDatabasePrivileges} from '../../box/lib/database-privileges.js';
import {verifyFinancialContinuity} from '../lib/financial-continuity.js';
import {GATEWAY_NOT_READY,TEAM_STATE_UNCONFIRMED} from '../lib/budget-key-replacement.js';
import {BudgetNativeProvisioner,NATIVE_KEY_STORE_BUSY_NOT_MADE} from '../lib/budget-native-provisioning.js';
import {BudgetNativeActivator,NATIVE_KEY_STORE_BUSY_NOT_SWITCHED_ON} from '../lib/budget-native-activation.js';
import {createNativeRuntimeAuthority} from '../lib/budget-native-runtime-authority.js';
import {BudgetNativeCredentialClient} from '../lib/budget-native-client.js';
import {BudgetNativeCustodyStore,type NativeCustodyGate,type NativeOperation} from '../lib/budget-native-custody.js';
import {gatewayCanonical,gatewayHash} from '@lares/agent-kit/gateway-admission-protocol';
import {PgGrantStore} from '@lares/agent-kit/grant-store';
import {definitionSchema,hashOf,parseDefinition} from '@lares/agent-kit/definition';
import {platformTestJournalLock,testJournalUid} from './helpers/financial-journal.js';
import {JournalBudgetFinancialWriter} from '../lib/budget-financial-writer.js';
import {registerMemberRemovalAction} from '../lib/member-removal.js';
import {consoleSourceTransaction,noteBudgetFinancialChange,type SourcePool} from '@lares/agent-kit/console-source-transaction';
import {createNativeTestCustody,nativeTestPolicy,nativeTestPolicyFor,nativeTestTarget,openNativeTestCustody} from './helpers/native-cleanup.js';
import {restartPartsApplied} from '../lib/restart-parts.js';
import {BudgetKeyReplacement,HOLD_UNREAD,POLICY_CHANGED,REPLACEMENT_UNDER_WAY,replacementHold,assertPinnedPolicy,budgetPolicyDocumentDigest,custodyRoomRefusal,keysAwaitingReplacement} from '../lib/budget-key-replacement.js';
import {AgentSpendingKeyRetirer} from '../lib/budget-agent-retirement.js';
import {BudgetNativeCredentialClient as AbsenceClient} from '../lib/budget-native-client.js';
import {gatewayMaximumLiability} from '@lares/agent-kit/gateway-pricing';
import type {BudgetNativeReviewedPolicy} from '../lib/budget-native-custody.js';

let container:StartedPostgreSqlContainer|undefined;
let pool:Pool;
const journals:HostFinancialJournal[]=[],roots:string[]=[];
const restrictedPools:Pool[]=[];
const fixtureCustodies:BudgetNativeCustodyStore[]=[];
const policy=nativeTestPolicy();
const lock=platformTestJournalLock;
const journalOptions={ownershipUid:testJournalUid,lock};
const id=()=>randomUUID();
let addressCounter=1;
let moveFinancialClock:(next:string)=>Promise<void>=async()=>{throw new Error('Financial clock is not installed');};
const financialPassword=Buffer.from('native-later-financial-role-test-password');
const applicationPassword=Buffer.from('native-later-application-role-test-password');
const outsideCustodyPassword=Buffer.from('native-later-outside-custody-role-test-password');

function nativeFake(options:{extraListFingerprint?:boolean;afterCreateTeam?:()=>Promise<void>;afterCreateUser?:()=>Promise<void>;afterAddMember?:()=>Promise<void>|void;
  afterUnblock?:()=>Promise<void>|void;loseUnblockAck?:boolean;rejectUnblockedReadback?:boolean;notReady?:boolean;reportAbsentTeam?:boolean;dropTeamCreate?:boolean;preexistingTeam?:{teamId:string;teamMaxBudget:number;teamBudgetDuration:string;teamModels:readonly string[]}}={}){
  let team:Record<string,unknown>|undefined=options.preexistingTeam;const users=new Map<string,Record<string,unknown>>();
  let afterCreateUser=options.afterCreateUser,afterAddMember=options.afterAddMember;
  let rejectUnblockedReadback=options.rejectUnblockedReadback===true;
  let mismatchTeamPolicy=false,mismatchNextUnblock=false;
  const memberships=new Map<string,{maxBudget:number;budgetDuration:string;models:readonly string[];role:'user'}>();
  const keys=new Map<string,{userId:string;alias:string;teamId:string;maxBudget:number;budgetDuration:string;models:readonly string[];blocked:boolean}>();
  const activationCalls={unblock:0,unblockedRead:0};
  const calls={team:0,user:0,membership:0,key:0,teamRead:0,userRead:0,membershipRead:0,keyRead:0};
  let readyChecks=0;
  const native={gatewayOrigin:nativeTestTarget.origin,
    async gatewayReady(){readyChecks++;return options.notReady!==true;},
    async createTeam(input:{teamId:string;maxBudget:number;budgetDuration:string;models:readonly string[]}){calls.team++;if(options.dropTeamCreate)return {kind:'acknowledged'};team={teamId:input.teamId,teamMaxBudget:input.maxBudget,teamBudgetDuration:input.budgetDuration,teamModels:input.models};await options.afterCreateTeam?.();return {kind:'acknowledged'};},
    async readTeamPolicy(expected:{teamId:string;teamMaxBudget:number;teamBudgetDuration:string;teamModels:readonly string[]}){calls.teamRead++;if(!team&&options.reportAbsentTeam)return {kind:'absent'};return !mismatchTeamPolicy&&team&&gatewayCanonical(team).equals(gatewayCanonical(expected))?{kind:'match',value:true}:{kind:'mismatch'};},
    async createUser(input:{userId:string;maxBudget:number;userRole:'internal_user'}){calls.user++;users.set(input.userId,{...input});await afterCreateUser?.();return {kind:'acknowledged'};},
    async readUser(expected:{userId:string;maxBudget:number;userRole:'internal_user'}){calls.userRead++;const user=users.get(expected.userId);return user&&gatewayCanonical(user).equals(gatewayCanonical(expected))?{kind:'match',value:true}:{kind:'mismatch'};},
    async addMember(input:{teamId:string;userId:string;maxBudget:number;budgetDuration:string;models:readonly string[];role:'user'}){calls.membership++;memberships.set(input.userId,{maxBudget:input.maxBudget,budgetDuration:input.budgetDuration,models:input.models,role:input.role});await afterAddMember?.();return {kind:'acknowledged'};},
    async readTeam(expected:{teamId:string;memberUserId:string;teamMaxBudget:number;teamBudgetDuration:string;teamModels:readonly string[];memberMaxBudget:number;memberBudgetDuration:string;memberModels:readonly string[];memberRole:'user'}){calls.membershipRead++;const member=memberships.get(expected.memberUserId);return team&&member&&expected.teamId===team.teamId&&expected.teamMaxBudget===team.teamMaxBudget&&expected.teamBudgetDuration===team.teamBudgetDuration&&gatewayCanonical(expected.teamModels).equals(gatewayCanonical(team.teamModels))&&member.maxBudget===expected.memberMaxBudget&&member.budgetDuration===expected.memberBudgetDuration&&member.role===expected.memberRole&&gatewayCanonical(member.models).equals(gatewayCanonical(expected.memberModels))?{kind:'match',value:true}:{kind:'mismatch'};},
    async readTeamRoster(expected:{teamId:string;teamMaxBudget:number;teamBudgetDuration:string;teamModels:readonly string[];members:readonly {userId:string;maxBudget:number;budgetDuration:string;models:readonly string[];role:'user'}[]}){
      calls.membershipRead++;
      if(!team||!gatewayCanonical({teamId:expected.teamId,teamMaxBudget:expected.teamMaxBudget,teamBudgetDuration:expected.teamBudgetDuration,teamModels:expected.teamModels}).equals(gatewayCanonical(team)))return {kind:'mismatch'};
      const actual=[...memberships].map(([userId,value])=>({userId,maxBudget:value.maxBudget,budgetDuration:value.budgetDuration,models:value.models,role:value.role})).sort((a,b)=>a.userId.localeCompare(b.userId));
      const wanted=[...expected.members].sort((a,b)=>a.userId.localeCompare(b.userId));
      return gatewayCanonical(actual).equals(gatewayCanonical(wanted))?{kind:'match',value:true}:{kind:'mismatch'};
    },
    async listOwnedKeys(userId:string){const hashes=[...keys].filter(([,value])=>value.userId===userId).map(([fingerprint])=>fingerprint).sort();if(options.extraListFingerprint)hashes.push('f'.repeat(64));return {kind:'match',value:hashes};},
    async createBlockedKey(input:{key:string;keyAlias:string;teamId:string;userId:string;maxBudget:number;budgetDuration:string;models:readonly string[]}){calls.key++;const fingerprint=createHash('sha256').update(input.key).digest('hex');keys.set(fingerprint,{userId:input.userId,alias:input.keyAlias,teamId:input.teamId,maxBudget:input.maxBudget,budgetDuration:input.budgetDuration,models:input.models,blocked:true});return {kind:'uncertain'};},
    async lookupKey(fingerprint:string,expected:{keyAlias:string;teamId:string;userId:string;maxBudget:number;budgetDuration:string;models:readonly string[]}){calls.keyRead++;const actual=keys.get(fingerprint);return actual?.blocked===true&&actual.alias===expected.keyAlias&&actual.teamId===expected.teamId&&actual.userId===expected.userId&&actual.maxBudget===expected.maxBudget&&actual.budgetDuration===expected.budgetDuration&&gatewayCanonical(actual.models).equals(gatewayCanonical(expected.models))?{kind:'match',value:true}:{kind:'mismatch'};},
    async unblockKey(fingerprint:string){activationCalls.unblock++;const actual=keys.get(fingerprint);if(!actual)return {kind:'refused'};actual.blocked=false;if(mismatchNextUnblock){mismatchNextUnblock=false;mismatchTeamPolicy=true;}await options.afterUnblock?.();return options.loseUnblockAck?{kind:'uncertain'}:{kind:'acknowledged'};},
    async lookupUnblockedKey(fingerprint:string,expected:{keyAlias:string;teamId:string;userId:string;maxBudget:number;budgetDuration:string;models:readonly string[]}){activationCalls.unblockedRead++;if(rejectUnblockedReadback)return {kind:'mismatch'};const actual=keys.get(fingerprint);return actual?.blocked===false&&actual.alias===expected.keyAlias&&actual.teamId===expected.teamId&&actual.userId===expected.userId&&actual.maxBudget===expected.maxBudget&&actual.budgetDuration===expected.budgetDuration&&gatewayCanonical(actual.models).equals(gatewayCanonical(expected.models))?{kind:'match',value:true}:{kind:'mismatch'};},
  };
  return {native:native as unknown as BudgetNativeCredentialClient,calls,readyChecks:()=>readyChecks,activationCalls,
    rosterSnapshot(){return [...memberships].map(([userId,value])=>({userId,...value})).sort((a,b)=>a.userId.localeCompare(b.userId));},
    changeMembership(userId:string,change:Partial<{maxBudget:number;budgetDuration:string;models:readonly string[];role:'user'}>){const membership=memberships.get(userId);if(!membership)throw new Error('Native fixture membership is missing');memberships.set(userId,{...membership,...change});},
    setAfterCreateUser(callback:()=>Promise<void>){afterCreateUser=callback;},setAfterAddMember(callback:()=>Promise<void>|void){afterAddMember=callback;},
    setRejectUnblockedReadback(value:boolean){rejectUnblockedReadback=value;},mismatchTeamPolicyOnNextUnblock(){mismatchNextUnblock=true;},
    /** The gateway deleted a key (the cleanup step's job). */
    forgetKey(fingerprint:string){keys.delete(fingerprint);}};
}

async function migrate():Promise<void>{
  const sqlDir=new URL('../../box/sql/',import.meta.url);
  for(const name of readdirSync(sqlDir).filter(name=>/^\d{3}_.*\.sql$/.test(name)).sort())await pool.query(readFileSync(new URL(name,sqlDir),'utf8'));
}
function privateTestSocket():{socket:string;database:string;user:string|undefined;port:number}{
  const socket=process.env.LARES_TEST_PG_SOCKET,database=process.env.LARES_TEST_PG_DATABASE;
  if(!socket||database!=='lares_test_budget_native_provisioning'||resolve(socket)!==socket)throw new Error('Refusing to reset a non-private test database');
  const socketDirectory=socket,privateRoot=dirname(socketDirectory),temporaryRoots=[realpathSync(tmpdir()),realpathSync('/tmp')];
  if(basename(socketDirectory)!=='socket'||!temporaryRoots.includes(dirname(privateRoot))||!basename(privateRoot).startsWith('lares-test-private-'))throw new Error('Refusing to reset a non-private test database');
  for(const path of [privateRoot,socketDirectory]){
    const stat=lstatSync(path);
    if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==process.getuid!()||(stat.mode&0o077)!==0||realpathSync(path)!==path)throw new Error('Refusing to reset a non-private test database');
  }
  return {socket,database,user:process.env.LARES_TEST_PG_USER,port:Number(process.env.LARES_TEST_PG_PORT)};
}
async function verifyPrivateTestDatabase(connection:{query:(sql:string)=>Promise<{rows:readonly {database:string;major_version:number;unix_socket:boolean;listen_addresses:string}[]}>}):Promise<void>{
  const row=(await connection.query("SELECT current_database() AS database,(current_setting('server_version_num')::int/10000) AS major_version,inet_server_addr() IS NULL AS unix_socket,current_setting('listen_addresses') AS listen_addresses")).rows[0];
  if(row?.database!=='lares_test_budget_native_provisioning'||row.major_version!==15||row.unix_socket!==true||row.listen_addresses!=='')throw new Error('Refusing non-private PostgreSQL test server');
}
async function resetPrivateTestSchema(resetPool:Pool):Promise<void>{
  try{
    const client=await resetPool.connect();
    try{await verifyPrivateTestDatabase(client);await client.query('DROP SCHEMA public CASCADE');await client.query('CREATE SCHEMA public');}finally{client.release();}
  }finally{await resetPool.end();}
}
async function requireFreshPrivateTestDatabase(freshPool:Pool):Promise<void>{
  await verifyPrivateTestDatabase(freshPool);
  const state=(await freshPool.query(`SELECT
    NOT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f','S')) AS empty,
    EXISTS(SELECT 1 FROM pg_namespace n CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl,acldefault('n'::"char",n.nspowner))) a
      WHERE n.nspname='public' AND a.grantee=0 AND a.privilege_type='USAGE' AND NOT a.is_grantable) AS public_usage
  `)).rows[0];
  if(state?.empty!==true||state.public_usage!==true)throw new Error('Private PostgreSQL case requires a fresh database');
}
async function resetDatabase():Promise<void>{
  const socket=process.env.LARES_TEST_PG_SOCKET,config=socket?privateTestSocket():undefined;
  for(const auxiliary of restrictedPools.splice(0))await auxiliary.end();
  for(const journal of journals.splice(0)){try{journal.close();}catch{}}
  await pool.end();
  if(config){
    const resetPool=new Pool({host:config.socket,port:config.port,user:config.user,database:config.database,options:'-c timezone=UTC'});
    await requireFreshPrivateTestDatabase(resetPool);await resetPool.end();
    pool=quiet(new Pool({host:config.socket,port:config.port,user:config.user,database:config.database,max:8,options:'-c timezone=UTC',application_name:'lares-native-runtime-authority-test'}));
  }else{
    await container!.stop();container=await new PostgreSqlContainer('pgvector/pgvector:pg16').start();pool=quiet(new Pool({connectionString:container.getConnectionUri(),max:4}));
  }
  await migrate();
}
async function seed(memberId:string,agents:string[],incarnation:string,existingOrg?:string,roles:Record<string,string|null|undefined>={},database:Pool=pool,memberRole:'owner'|'member'='owner',agentOwnerId=memberId):Promise<{org:string;member:string}> {
  const org=existingOrg??id(),member=memberId;
  if(!existingOrg)await database.query('INSERT INTO orgs(id,display_name) VALUES($1,$2)',[org,'Provisioning test']);
  await database.query("INSERT INTO users(id,display_name,org_id,org_role,status) VALUES($1,'Owner',$2,$3,'active')",[member,org,memberRole]);
  await database.query("INSERT INTO member_provider_identities(member_id,issuer,subject,tenant_id) VALUES($1,'https://identity.example.invalid',$2,'tenant')",[member,`subject-${member}`]);
  await database.query('INSERT INTO org_member_policy(user_id,spend_cap_usd_month) VALUES($1,25)',[member]);
  for(const name of agents)await seedAgent(database,name,incarnation,agentOwnerId,org,Object.hasOwn(roles,name)?roles[name]:'chief-of-staff');
  return {org,member};
}
/** One ready chief-of-staff agent (or the given role; null leaves the role out) owned by an existing person. */
async function seedAgent(database:Pool,name:string,incarnation:string,ownerId:string,org:string,role:string|null|undefined='chief-of-staff'):Promise<void> {
  const resourceNumber=addressCounter++;
  const raw=JSON.parse(readFileSync(new URL('../../../packages/agent-kit/templates/chief-of-staff/agent.json',import.meta.url),'utf8')) as Record<string,unknown>;
  raw.name=name;raw.model='lares-brain';raw.role='chief-of-staff';if(role===null)delete raw.role;else if(role!==undefined)raw.role=role;
  const definition=parseDefinition(definitionSchema.parse(raw)),duties='',voice='',definitionHash=hashOf({definition,dutiesMd:duties,voiceMd:voice});
  await database.query('INSERT INTO agent_definitions(name,definition,duties,voice,hash,status) VALUES($1,$2,$3,$4,$5,\'valid\')',[name,JSON.stringify(definition),duties,voice,definitionHash]);
  await database.query("INSERT INTO agent_resources(name,address,workflow_database,ownership,ownership_token,runtime_control_token,state,applied_definition,pending) VALUES($1,$2,$3,'owned',$4,$4,'ready',$5::jsonb,false)",[name,`127.0.1.${resourceNumber}`,`neutral_test_${resourceNumber}`,incarnation,JSON.stringify(definition)]);
  await database.query('INSERT INTO agent_access(agent_name,owner_member_id,organisation_id) VALUES($1,$2,$3)',[name,ownerId,org]);
}

/** Moves only what the financial role sees as "now". Production SQL calls clock_timestamp() by its
 * bare name, so a same-named function earlier on that role's search path turns the clock without
 * touching the code under test. */
async function installFinancialClock(operator:Pool,offset:string):Promise<(next:string)=>Promise<void>>{
  await operator.query(`CREATE TABLE public.test_financial_clock(shift interval NOT NULL);INSERT INTO public.test_financial_clock VALUES($$${offset}$$::interval);
    CREATE FUNCTION public.clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
      AS 'SELECT pg_catalog.clock_timestamp()+shift FROM public.test_financial_clock';
    GRANT EXECUTE ON FUNCTION public.clock_timestamp() TO lares_financial;
    ALTER ROLE lares_financial SET search_path=public,pg_catalog;`);
  return async next=>{await operator.query('UPDATE public.test_financial_clock SET shift=$1::interval',[next]);};
}

async function useFinancialRole(clockOffset?:string):Promise<Pool>{
  const operator=pool,socket=process.env.LARES_TEST_PG_SOCKET,config=socket?privateTestSocket():undefined;
  const database=config?.database??container?.getDatabase();if(!database)throw new Error('Private Keeper role fixture has no database');
  const client=await operator.connect();
  try{await provisionEngineDatabasePrivileges(client,{expectedDatabase:database,passwords:{application:applicationPassword,financial:financialPassword,outsideCustody:outsideCustodyPassword}});}
  finally{client.release();}
  if(clockOffset)moveFinancialClock=await installFinancialClock(operator,clockOffset);
  const financial=quiet(config?new Pool({host:config.socket,port:config.port,user:'lares_financial',password:financialPassword.toString('ascii'),database:config.database,max:8,options:'-c timezone=UTC'}):(()=>{
    const uri=new URL(container!.getConnectionUri());uri.pathname=`/${database}`;uri.username='lares_financial';uri.password=financialPassword.toString('ascii');
    return new Pool({connectionString:uri.toString(),max:8,options:'-c timezone=UTC'});
  })());
  restrictedPools.push(operator);
  const identity=(await financial.query('SELECT current_user,session_user')).rows[0];
  expect(identity).toEqual({current_user:'lares_financial',session_user:'lares_financial'});
  pool=financial;
  return financial;
}

async function setCapThroughRegisteredAction(ownerId:string,targetMemberId:string,sessionToken:string,monthlyLimit:string):Promise<void>{
  resetActions();registerInitialMemberBudgetActions({pool,designatedOwnerId:ownerId});
  await runAction('member.set-initial-budget',{sessionToken,targetMemberId,monthlyLimit},{actor:'native test owner',audit:async()=>{}});
}

async function startActiveOwnerFixture(clockOffset?:string,beforeFirstKey?:(operator:Pool,agent:string)=>Promise<void>):Promise<{operator:Pool;financial:Pool;owner:string;org:string;incarnation:string;ownerAgent:string;ownerBinding:string;
  ownerAccountId:string;installationId:string;ownerNativeUserId:string;sessionToken:string;root:string;journal:HostFinancialJournal;
  custody:BudgetNativeCustodyStore;fake:ReturnType<typeof nativeFake>;provisioner:BudgetNativeProvisioner}>{
  await resetDatabase();
  const operator=pool,owner=id(),incarnation=id(),ownerAgent='neutral-native-owner';
  const selected=await seed(owner,[ownerAgent],incarnation);
  const sessionToken=Buffer.from(randomUUID()+randomUUID()).toString('base64url').slice(0,43);
  await operator.query('INSERT INTO member_sessions(id,member_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval \'1 hour\')',
    [id(),owner,createHash('sha256').update(sessionToken).digest('hex')]);
  const root=mkdtempSync(join(realpathSync(tmpdir()),'lares-native-restricted-owner-'));chmodSync(root,0o700);roots.push(root);
  const directory=join(root,'financial'),db=await operator.connect();
  try{await prepareFinancialCustody(directory,db,journalOptions);}finally{db.release();}
  const journal=HostFinancialJournal.openExisting(directory,{...journalOptions,requirePrepared:true});journals.push(journal);
  const financial=await useFinancialRole(clockOffset);
  await setCapThroughRegisteredAction(owner,owner,sessionToken,'45');
  await expect(provisionBudgetAccounts(financial,journal,{installationCap:'100',memberIds:[owner]})).resolves.toMatchObject({state:'closed',reason:'unreconciled',members:1});
  const ownerAccountId=(await financial.query("SELECT id FROM budget_accounts WHERE kind='member' AND live_member_id=$1",[owner])).rows[0]?.id;
  const installationId=(await financial.query("SELECT id FROM budget_accounts WHERE kind='installation'")).rows[0]?.id;
  if(typeof ownerAccountId!=='string'||typeof installationId!=='string')throw new Error('Active owner fixture accounts are missing');
  const custody=createNativeTestCustody(join(root,'native')),fake=nativeFake(),provisioner=new BudgetNativeProvisioner(financial,journal,custody,fake.native,nativeTestTarget,policy),ownerBinding=id();
  fixtureCustodies.push(custody);
  await beforeFirstKey?.(operator,ownerAgent);
  await expect(provisioner.provision({bindingId:ownerBinding,credentialGeneration:'0',memberId:owner,agent:ownerAgent,incarnation,purposeAlias:'lares-brain'})).resolves.toMatchObject({state:'bound-closed'});
  await expect(new BudgetNativeActivator(financial,journal,custody,fake.native).activate({bindingId:ownerBinding,credentialGeneration:'0'})).resolves.toMatchObject({state:'active'});
  const ownerNativeUserId=(await custody.withGate(gate=>Promise.resolve(gate.inventory().users.find((row):row is Extract<typeof row,{kind:'user'}>=>row.kind==='user'&&row.accountId===ownerAccountId)?.nativeUserId)))!;
  if(typeof ownerNativeUserId!=='string')throw new Error('Verified owner native user is missing');
  expect((await financial.query('SELECT current_user,session_user')).rows[0]).toEqual({current_user:'lares_financial',session_user:'lares_financial'});
  await verifyFinancialContinuity(journal,financial as never);
  return{operator,financial,owner,org:selected.org,incarnation,ownerAgent,ownerBinding,ownerAccountId,installationId,ownerNativeUserId,sessionToken,root,journal,custody,fake,provisioner};
}

async function addLaterAccount(fixture:Awaited<ReturnType<typeof startActiveOwnerFixture>>,agent='neutral-native-later'):Promise<{member:string;agent:string;accountId:string}>{
  const member=id();await seed(member,[agent],fixture.incarnation,fixture.org,{},fixture.operator,'member',fixture.owner);
  await setCapThroughRegisteredAction(fixture.owner,member,fixture.sessionToken,'40');
  await expect(provisionBudgetAccounts(fixture.financial,fixture.journal,{installationCap:'100',memberIds:[member]})).resolves.toMatchObject({state:'closed',reason:'unreconciled',members:1});
  const accountId=(await fixture.financial.query("SELECT id FROM budget_accounts WHERE kind='member' AND live_member_id=$1",[member])).rows[0]?.id;
  if(typeof accountId!=='string')throw new Error('Later member account is missing');
  return{member,agent,accountId};
}

async function grantLaterAgentUse(fixture:Awaited<ReturnType<typeof startActiveOwnerFixture>>,later:{member:string;agent:string},lifetimeMs?:number){
  const revision=(await fixture.operator.query('SELECT revision FROM agent_access WHERE agent_name=$1',[later.agent])).rows[0]?.revision;
  if(revision===undefined)throw new Error('Later agent access row is missing');
  const expiresAt=lifetimeMs===undefined?null:new Date(Date.now()+lifetimeMs).toISOString();
  await new PgGrantStore(fixture.operator).updateAgentAccess(fixture.owner,{agentName:later.agent,expectedRevision:Number(revision),grants:[{
    principal:{kind:'member',id:later.member},permission:'use',expiresAt,
  }]});
  const captured=await new PgGrantStore(fixture.operator).captureUseWithExpiry(later.member,later.agent,{db:fixture.financial});
  if(!captured)throw new Error('Later member grant was not readable through the production grant store');
  if(lifetimeMs!==undefined&&captured.validUntil===null)throw new Error('Later member grant fixture must retain a finite expiry');
  return captured;
}

beforeAll(async()=>{
  const socket=process.env.LARES_TEST_PG_SOCKET;
  if(socket){const config=privateTestSocket();pool=quiet(new Pool({host:config.socket,port:config.port,user:config.user,database:config.database,max:8,options:'-c timezone=UTC',application_name:'lares-native-runtime-authority-test'}));}
  else{container=await new PostgreSqlContainer('pgvector/pgvector:pg16').start();pool=quiet(new Pool({connectionString:container.getConnectionUri(),max:4}));}
  if(socket)await verifyPrivateTestDatabase(pool);
  else await migrate();
},120_000);
afterAll(async()=>{
  for(const journal of journals.splice(0)){try{journal.close();}catch{}}
  for(const custody of fixtureCustodies.splice(0)){try{custody.close();}catch{}}
  for(const auxiliary of restrictedPools.splice(0))await auxiliary.end();
  await pool?.end();if(container)await container.stop();
  for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});
});

it('refuses unsafe local database reset targets before schema deletion',async()=>{
  const queries:string[]=[];
  const unsafeClient={query:async(sql:string)=>{queries.push(sql);return {rows:[{database:'lares_test_budget_native_provisioning',major_version:14,unix_socket:true,listen_addresses:''}]};},release(){}};
  const unsafePool={connect:async()=>unsafeClient,end:async()=>{}} as unknown as Pool;
  vi.stubEnv('LARES_TEST_PG_SOCKET','/shared/lares-test-private-not-private/socket');
  try{expect(()=>privateTestSocket()).toThrow('Refusing to reset a non-private test database');}finally{vi.unstubAllEnvs();}
  await expect(resetPrivateTestSchema(unsafePool)).rejects.toThrow('Refusing non-private PostgreSQL test server');
  expect(queries).toHaveLength(1);
  expect(queries.some(sql=>/^(DROP|CREATE)\s+SCHEMA\b/i.test(sql))).toBe(false);
});

it('reuses verified team and membership, reconciles exact reads, and freezes ambiguous failures',async()=>{
  const member=id(),secondMember=id(),unknownMember=id(),changedMember=id(),rollbackMember=id(),custodyFailureMember=id(),incarnation=id();
  const [agentA,agentB,agentC,agentD,agentE,agentF,agentG,agentI]=['neutral-helper','neutral-author','neutral-pilot','neutral-inventory','neutral-source','neutral-rollback','neutral-custody','neutral-expiring'];
  const selected=await seed(member,[agentA,agentB,agentI],incarnation);
  await seed(secondMember,[agentC],incarnation,selected.org);await seed(unknownMember,[agentD],incarnation,selected.org);
  await seed(changedMember,[agentE],incarnation,selected.org);await seed(rollbackMember,[agentF],incarnation,selected.org);
  await seed(custodyFailureMember,[agentG],incarnation,selected.org);
  const root=mkdtempSync(join(realpathSync(tmpdir()),'lares-native-provision-'));chmodSync(root,0o700);roots.push(root);
  const directory=join(root,'journal'),db=await pool.connect();
  try{await prepareFinancialCustody(directory,db,journalOptions);}finally{db.release();}
  const journal=HostFinancialJournal.openExisting(directory,{...journalOptions,requirePrepared:true});journals.push(journal);
  await provisionBudgetAccounts(pool,journal,{installationCap:'100',memberIds:[member,secondMember,unknownMember,changedMember,rollbackMember,custodyFailureMember]});
  const custody=createNativeTestCustody(join(root,'native'));
  const fake=nativeFake(),service=new BudgetNativeProvisioner(pool,journal,custody,fake.native,nativeTestTarget,policy);
  const firstBinding=id(),secondBinding=id();
  try{
    const originalWithGate=custody.withGate,publicationAttempts:Promise<string>[]=[];
    const ownedWithGate=custody.withGate.bind(custody);
    custody.withGate=async <T>(work:(gate:NativeCustodyGate)=>Promise<T>)=>ownedWithGate(gate=>work({...gate,recordBoundClosed:(operationId,receipt)=>{
        publicationAttempts.push(journal.operation('member-remove',async()=>undefined).then(()=> 'entered',error=>error instanceof Error?error.message:'failed'));
        return gate.recordBoundClosed(operationId,receipt);
      }}));
    await expect(service.provision({bindingId:firstBinding,credentialGeneration:'0',memberId:member,agent:agentA,incarnation,purposeAlias:'lares-brain'})).resolves.toEqual({state:'bound-closed',bindingId:firstBinding,credentialGeneration:'0'});
    custody.withGate=originalWithGate;
    await expect(Promise.all(publicationAttempts)).resolves.toEqual(['Financial journal is closed or busy']);
    const beforeReplay={...fake.calls};
    await expect(service.provision({bindingId:firstBinding,credentialGeneration:'0',memberId:member,agent:agentA,incarnation,purposeAlias:'lares-brain'})).rejects.toThrow();
    expect(fake.calls).toEqual(beforeReplay);
    await expect(service.provision({bindingId:secondBinding,credentialGeneration:'0',memberId:member,agent:agentB,incarnation,purposeAlias:'lares-brain'})).resolves.toEqual({state:'bound-closed',bindingId:secondBinding,credentialGeneration:'0'});
    expect(fake.calls).toEqual({team:1,user:1,membership:1,key:2,teamRead:2,userRead:2,membershipRead:6,keyRead:2});
    const bindings=(await pool.query('SELECT id,state,key_fingerprint FROM budget_gateway_bindings ORDER BY id')).rows;
    expect(bindings).toHaveLength(2);expect(bindings.every(row=>row.state==='active'&&/^[a-f0-9]{64}$/.test(row.key_fingerprint))).toBe(true);
    const snapshot=custody.withGate(gate=>Promise.resolve(gate.inventory()));
    await expect(snapshot).resolves.toMatchObject({teams:[{createAttempt:'verified'}],users:[{userCreateAttempt:'verified',membershipCreateAttempt:'verified'}],operations:[{phase:'bound-closed',keyCreateAttempt:'verified'},{phase:'bound-closed',keyCreateAttempt:'verified'}]});
  }finally{custody.close();}
  const stalePath=join(root,'native-stale-source'),staleInitial=createNativeTestCustody(stalePath);staleInitial.close();
  const staleStore=BudgetNativeCustodyStore.openExisting(stalePath,{ownershipUid:testJournalUid,ownershipGid:process.getgid!(),lock});
  const staleFake=nativeFake(),staleService=new BudgetNativeProvisioner(pool,journal,staleStore,staleFake.native,nativeTestTarget,policy);
  try{
    await expect(staleService.provision({bindingId:id(),credentialGeneration:'0',memberId:secondMember,agent:agentC,incarnation:id(),purposeAlias:'lares-brain'})).rejects.toThrow();
    expect(staleFake.calls).toEqual({team:0,user:0,membership:0,key:0,teamRead:0,userRead:0,membershipRead:0,keyRead:0});
    await expect(staleStore.withGate(gate=>Promise.resolve(gate.inventory()))).resolves.toMatchObject({teams:[],users:[],operations:[]});
  }finally{staleStore.close();}
  const installation=(await pool.query("SELECT id FROM budget_accounts WHERE kind='installation'")).rows[0]!.id;
  const custodyPath=join(root,'native-attempted'),attemptedTeamCustody=createNativeTestCustody(custodyPath);
  await attemptedTeamCustody.withGate(async gate=>{const team=gate.reserveTeam(installation,nativeTestTarget,policy);gate.claimTeamCreate(team.ownershipId);});
  attemptedTeamCustody.close();
  const reopened=(await import('../lib/budget-native-custody.js')).BudgetNativeCustodyStore.openExisting(custodyPath,{ownershipUid:testJournalUid,ownershipGid:process.getgid!(),lock});
  const secondFake=nativeFake(),secondService=new BudgetNativeProvisioner(pool,journal,reopened,secondFake.native,nativeTestTarget,policy);
  try{
    await expect(secondService.provision({bindingId:id(),credentialGeneration:'0',memberId:secondMember,agent:agentC,incarnation,purposeAlias:'lares-brain'})).rejects.toThrow(TEAM_STATE_UNCONFIRMED);
    expect(secondFake.calls).toEqual({team:0,user:0,membership:0,key:0,teamRead:1,userRead:0,membershipRead:0,keyRead:0});
    await expect(reopened.withGate(gate=>Promise.resolve(gate.inventory()))).resolves.toMatchObject({teams:[{createAttempt:'attempted'}],users:[],operations:[]});
    expect((await pool.query('SELECT count(*)::int AS count FROM budget_gateway_bindings')).rows[0]!.count).toBe(2);
  }finally{reopened.close();}

  // A gateway that does not answer: refused before anything is claimed or sent, the key store stays open, nothing is uncertain.
  const attemptedTeamStore=(name:string,withUser=false)=>{
    const path=join(root,name),made=createNativeTestCustody(path);
    return made.withGate(async gate=>{const team=gate.reserveTeam(installation,nativeTestTarget,policy);if(withUser)gate.reserveUser(memberAccountForRepair,team.ownershipId,policy);gate.claimTeamCreate(team.ownershipId);}).then(()=>{made.close();
      return {path,open:()=>BudgetNativeCustodyStore.openExisting(path,{ownershipUid:testJournalUid,ownershipGid:process.getgid!(),lock})};});
  };
  const memberAccountForRepair=(await pool.query("SELECT id FROM budget_accounts WHERE kind='member' AND live_member_id=$1",[secondMember])).rows[0]!.id;
  const request=()=>({bindingId:id(),credentialGeneration:'0',memberId:secondMember,agent:agentC,incarnation,purposeAlias:'lares-brain'});
  const notReady=await attemptedTeamStore('native-not-ready'),notReadyStore=notReady.open(),notReadyFake=nativeFake({notReady:true});
  try{
    await expect(new BudgetNativeProvisioner(pool,journal,notReadyStore,notReadyFake.native,nativeTestTarget,policy).provision(request())).rejects.toThrow(GATEWAY_NOT_READY);
    expect(notReadyFake.readyChecks()).toBe(1);
    expect(notReadyFake.calls).toEqual({team:0,user:0,membership:0,key:0,teamRead:0,userRead:0,membershipRead:0,keyRead:0});
    await expect(notReadyStore.withGate(gate=>Promise.resolve(gate.inventory()))).resolves.toMatchObject({teams:[{createAttempt:'attempted'}],operations:[]});
  }finally{notReadyStore.close();}
  // An attempted spending group the gateway proves absent is cleared and made again.
  const absent=await attemptedTeamStore('native-attempt-absent',true),absentStore=absent.open(),absentFake=nativeFake({reportAbsentTeam:true,dropTeamCreate:true});
  try{
    await expect(new BudgetNativeProvisioner(pool,journal,absentStore,absentFake.native,nativeTestTarget,policy).provision(request())).rejects.toThrow();
    expect(absentFake.calls.team).toBe(1);
  }finally{absentStore.close();}
  // An attempted spending group the gateway has, with the reviewed limits, is adopted: it is not made a second time.
  const adopted=await attemptedTeamStore('native-attempt-present'),adoptedTeamId=JSON.parse(readFileSync(join(adopted.path,'snapshot.json'),'utf8')).teams[0].nativeTeamId as string;
  const adoptedStore=adopted.open(),adoptedFake=nativeFake({extraListFingerprint:true,preexistingTeam:{teamId:adoptedTeamId,teamMaxBudget:Number(policy.team.maxBudget),teamBudgetDuration:policy.team.budgetDuration,teamModels:policy.team.models}});
  try{
    await expect(new BudgetNativeProvisioner(pool,journal,adoptedStore,adoptedFake.native,nativeTestTarget,policy).provision(request())).rejects.toThrow();
    expect(adoptedFake.calls.team).toBe(0);
    expect(JSON.parse(readFileSync(join(adopted.path,'snapshot.json'),'utf8')).teams[0].createAttempt).toBe('verified');
  }finally{adoptedStore.close();}

  const attemptedBinding=id(),attemptedPath=join(root,'native-key-attempt'),attempted=createNativeTestCustody(attemptedPath);
  const memberAccount=(await pool.query("SELECT id FROM budget_accounts WHERE kind='member' AND live_member_id=$1",[secondMember])).rows[0]!.id;
  const definitionHash=(await pool.query('SELECT hash FROM agent_definitions WHERE name=$1',[agentC])).rows[0]!.hash;
  await attempted.withGate(async gate=>{
    const team=gate.reserveTeam(installation,nativeTestTarget,policy),user=gate.reserveUser(memberAccount,team.ownershipId,policy);
    gate.claimTeamCreate(team.ownershipId);gate.verifyTeamCreated(team.ownershipId);
    gate.claimUserCreate(user.ownershipId);gate.verifyUserCreated(user.ownershipId);
    gate.claimMembershipCreate(user.ownershipId);gate.verifyMembershipCreated(user.ownershipId);
    const op=gate.prepareOperation({bindingId:attemptedBinding,credentialGeneration:'0',userOwnershipId:user.ownershipId,
      association:{agent:agentC,incarnation,definitionHash,purposeAlias:'lares-brain'},reviewedPolicy:policy},`sk-${'a'.repeat(43)}`);
    gate.beginProvisioning(op.operationId);gate.claimKeyCreate(op.operationId);
  });
  attempted.close();
  const attemptedOpen=(await import('../lib/budget-native-custody.js')).BudgetNativeCustodyStore.openExisting(attemptedPath,{ownershipUid:testJournalUid,ownershipGid:process.getgid!(),lock});
  const repeatedFake=nativeFake(),repeated=new BudgetNativeProvisioner(pool,journal,attemptedOpen,repeatedFake.native,nativeTestTarget,policy);
  try{
    await expect(repeated.provision({bindingId:attemptedBinding,credentialGeneration:'0',memberId:secondMember,agent:agentC,incarnation,purposeAlias:'lares-brain'})).rejects.toThrow();
    expect(repeatedFake.calls).toEqual({team:0,user:0,membership:0,key:0,teamRead:0,userRead:0,membershipRead:0,keyRead:0});
    await expect(attemptedOpen.withGate(gate=>Promise.resolve(gate.inventory()))).resolves.toMatchObject({operations:[{phase:'provisioning',keyCreateAttempt:'attempted'}]});
  }finally{attemptedOpen.close();}

  const unknownStore=createNativeTestCustody(join(root,'native-unknown-inventory')),unknownFake=nativeFake({extraListFingerprint:true});
  const unknownService=new BudgetNativeProvisioner(pool,journal,unknownStore,unknownFake.native,nativeTestTarget,policy);
  try{
    await expect(unknownService.provision({bindingId:id(),credentialGeneration:'0',memberId:unknownMember,agent:agentD,incarnation,purposeAlias:'lares-brain'})).rejects.toThrow();
    expect(unknownFake.calls.key).toBe(0);expect((await pool.query('SELECT count(*)::int AS count FROM budget_gateway_bindings')).rows[0]!.count).toBe(2);
  }finally{unknownStore.close();}

  const changedStore=createNativeTestCustody(join(root,'native-source-change')),changedFake=nativeFake({afterCreateTeam:async()=>{await pool.query("UPDATE agent_definitions SET status='invalid' WHERE name=$1",[agentE]);}});
  const changedService=new BudgetNativeProvisioner(pool,journal,changedStore,changedFake.native,nativeTestTarget,policy);
  try{
    await expect(changedService.provision({bindingId:id(),credentialGeneration:'0',memberId:changedMember,agent:agentE,incarnation,purposeAlias:'lares-brain'})).rejects.toThrow();
    expect(changedFake.calls.key).toBe(1);expect((await pool.query('SELECT count(*)::int AS count FROM budget_gateway_bindings')).rows[0]!.count).toBe(2);
  }finally{changedStore.close();}

  await pool.query("UPDATE agent_definitions SET status='valid' WHERE name=$1",[agentE]);
  const deadlineCases=[
    {phase:'team',memberId:secondMember,agent:agentC},
    {phase:'user',memberId:unknownMember,agent:agentD},
    {phase:'membership',memberId:changedMember,agent:agentE},
    {phase:'key',memberId:rollbackMember,agent:agentF},
  ] as const,originalTime=Date.now();
  for(const [index,item] of deadlineCases.entries()){
    vi.setSystemTime(new Date(originalTime));
    const {phase,memberId,agent}=item,bindingId=id(),storePath=join(root,`deadline-${phase}`),store=createNativeTestCustody(storePath);let crossed=false;
    const originalWithGate=store.withGate.bind(store);
    store.withGate=async <T>(work:(gate:NativeCustodyGate)=>Promise<T>)=>originalWithGate(gate=>work({...gate,
      claimTeamCreate:ownershipId=>{const value=gate.claimTeamCreate(ownershipId);if(phase==='team'){crossed=true;vi.setSystemTime(new Date(Date.now()+20_001));}return value;},
      claimUserCreate:ownershipId=>{const value=gate.claimUserCreate(ownershipId);if(phase==='user'){crossed=true;vi.setSystemTime(new Date(Date.now()+20_001));}return value;},
      claimMembershipCreate:ownershipId=>{const value=gate.claimMembershipCreate(ownershipId);if(phase==='membership'){crossed=true;vi.setSystemTime(new Date(Date.now()+20_001));}return value;},
      readKey:operationId=>{const value=gate.readKey(operationId);if(phase==='key'){crossed=true;vi.setSystemTime(new Date(Date.now()+20_001));}return value;},
    }));
    const fake=nativeFake(),deadlineService=new BudgetNativeProvisioner(pool,journal,store,fake.native,nativeTestTarget,policy);
    const request={bindingId,credentialGeneration:'0',memberId,agent,incarnation,purposeAlias:'lares-brain'};
    try{
      await expect(deadlineService.provision(request)).rejects.toThrow();expect(crossed,phase).toBe(true);
      const expectedCalls={team:index>=1?1:0,user:index>=2?1:0,membership:index>=3?1:0,key:0,teamRead:index>=1?1:0,userRead:index>=2?1:0,membershipRead:index===3?2:index===2?1:0,keyRead:0};
      expect(fake.calls).toEqual(expectedCalls);
      const control=JSON.parse(readFileSync(join(storePath,'control.json'),'utf8'));
      const inventory=JSON.parse(readFileSync(join(storePath,'snapshot.json'),'utf8'));
      expect(control.state).toBe('uncertain');
      if(index===0)expect(inventory).toMatchObject({teams:[{createAttempt:'attempted'}],operations:[{phase:'provisioning',keyCreateAttempt:'not-attempted'}]});
      else expect(inventory.operations).toMatchObject([{phase:'uncertain'}]);
      await expect(deadlineService.provision(request)).rejects.toThrow();expect(fake.calls).toEqual(expectedCalls);
    }finally{store.close();vi.setSystemTime(new Date(originalTime));vi.useRealTimers();}
  }

  const afterWriteStore=createNativeTestCustody(join(root,'deadline-after-write')),
    afterWriteFake=nativeFake({afterCreateTeam:async()=>{vi.setSystemTime(new Date(Date.now()+20_001));}}),afterWriteBinding=id();
  const afterWriteService=new BudgetNativeProvisioner(pool,journal,afterWriteStore,afterWriteFake.native,nativeTestTarget,policy);
  const afterWriteRequest={bindingId:afterWriteBinding,credentialGeneration:'0',memberId:secondMember,agent:agentC,incarnation,purposeAlias:'lares-brain'};
  try{
    vi.setSystemTime(new Date(originalTime));
    await expect(afterWriteService.provision(afterWriteRequest)).rejects.toThrow();
    expect(afterWriteFake.calls).toMatchObject({team:1,user:0,membership:0,key:0});
    expect(JSON.parse(readFileSync(join(root,'deadline-after-write','snapshot.json'),'utf8')).operations).toMatchObject([{phase:'uncertain'}]);
    const dispatched={...afterWriteFake.calls};
    await expect(afterWriteService.provision(afterWriteRequest)).rejects.toThrow();expect(afterWriteFake.calls).toEqual(dispatched);
  }finally{afterWriteStore.close();vi.setSystemTime(new Date(originalTime));vi.useRealTimers();}

  const expiryGrant=id();
  await pool.query(`INSERT INTO resource_grants(id,resource_kind,resource_id,principal_organisation_id,permission,grantor_member_id,issued_access_revision,expires_at)
    SELECT $1,'agent',$2,organisation_id,'use',owner_member_id,revision,clock_timestamp()+interval '2 seconds' FROM agent_access WHERE agent_name=$2`,[expiryGrant,agentI]);
  const expiryStore=createNativeTestCustody(join(root,'native-expired-grant'));
  const expiryFake=nativeFake({afterCreateTeam:async()=>new Promise(resolve=>setTimeout(resolve,3000))});
  const expiryService=new BudgetNativeProvisioner(pool,journal,expiryStore,expiryFake.native,nativeTestTarget,policy),expiryBinding=id();
  try{
    await expect(expiryService.provision({bindingId:expiryBinding,credentialGeneration:'0',memberId:secondMember,agent:agentI,incarnation,purposeAlias:'lares-brain'})).rejects.toThrow();
    expect(expiryFake.calls.key).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS count FROM budget_gateway_bindings')).rows[0]!.count).toBe(2);
  }finally{expiryStore.close();}

  await pool.query(`CREATE FUNCTION reject_test_budget_binding() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic binding rollback'; END $$;
    CREATE TRIGGER reject_test_budget_binding BEFORE INSERT ON budget_gateway_bindings FOR EACH ROW EXECUTE FUNCTION reject_test_budget_binding()`);
  const rollbackStore=createNativeTestCustody(join(root,'native-final-rollback')),rollbackFake=nativeFake();
  const rollbackService=new BudgetNativeProvisioner(pool,journal,rollbackStore,rollbackFake.native,nativeTestTarget,policy);
  try{
    await expect(rollbackService.provision({bindingId:id(),credentialGeneration:'0',memberId:rollbackMember,agent:agentF,incarnation,purposeAlias:'lares-brain'})).rejects.toThrow();
    expect(rollbackFake.calls.key).toBe(1);expect((await pool.query('SELECT count(*)::int AS count FROM budget_gateway_bindings')).rows[0]!.count).toBe(2);
  }finally{rollbackStore.close();await pool.query('DROP TRIGGER reject_test_budget_binding ON budget_gateway_bindings; DROP FUNCTION reject_test_budget_binding()');}

  let failCustodySync=false;
  const postCommitSource={query:pool.query.bind(pool),connect:async()=>{const client=await pool.connect();return {
    query:async(sql:unknown,values?:unknown[])=>{const text=typeof sql==='string'?sql:sql&&typeof sql==='object'&&'text'in sql?String((sql as {text:unknown}).text):'';
      const result=await (client.query as (query:unknown,parameters?:unknown[])=>Promise<{rows:any[];command?:string}>)(sql,values);if(/^INSERT INTO budget_gateway_bindings/i.test(text))failCustodySync=true;return result;},
    release:client.release.bind(client),
  };}} as unknown as typeof pool;
  const custodySync=(fd:number)=>{fsyncSync(fd);if(failCustodySync){failCustodySync=false;throw new Error('synthetic post-commit custody fsync failure');}};
  const postCommitStore=BudgetNativeCustodyStore.createNew(join(root,'native-post-commit'),{ownershipUid:testJournalUid,ownershipGid:process.getgid!(),lock,sync:custodySync});
  const postCommitFake=nativeFake(),postCommitService=new BudgetNativeProvisioner(postCommitSource,journal,postCommitStore,postCommitFake.native,nativeTestTarget,policy);
  try{
    await expect(postCommitService.provision({bindingId:id(),credentialGeneration:'0',memberId:custodyFailureMember,agent:agentG,incarnation,purposeAlias:'lares-brain'})).rejects.toThrow();
    expect((await pool.query('SELECT count(*)::int AS count FROM budget_gateway_bindings')).rows[0]!.count).toBe(3);
  }finally{postCommitStore.close();}
  const {BudgetNativeCustodyStore:Custody}=await import('../lib/budget-native-custody.js');
  expect(()=>Custody.openExisting(join(root,'native-post-commit'),{ownershipUid:testJournalUid,ownershipGid:process.getgid!(),lock})).toThrow();
  await expect(journal.operation('member-remove',async()=>undefined)).rejects.toThrow();

},20_000);

it('activates only verified native keys and preserves the installation epoch for a preprovisioned second member',async()=>{
  await resetDatabase();
  const root=mkdtempSync(join(realpathSync(tmpdir()),'lares-native-activation-'));chmodSync(root,0o700);roots.push(root);
  const journalDirectory=join(root,'financial'),client=await pool.connect();
  try{await prepareFinancialCustody(journalDirectory,client,journalOptions);}finally{client.release();}
  const journal=HostFinancialJournal.openExisting(journalDirectory,{...journalOptions,requirePrepared:true});journals.push(journal);
  const memberA=id(),memberB=id(),memberC=id(),incarnation=id(),agentA='neutral-activate-a',agentB='neutral-activate-b',agentC='neutral-activate-c';
  const selected=await seed(memberA,[agentA],incarnation);await seed(memberB,[agentB],incarnation,selected.org);await seed(memberC,[agentC],incarnation,selected.org);
  await provisionBudgetAccounts(pool,journal,{installationCap:'100',memberIds:[memberA,memberB,memberC]});
  const custodyPath=join(root,'native'),custody=createNativeTestCustody(custodyPath),fake=nativeFake({loseUnblockAck:true}),provisioner=new BudgetNativeProvisioner(pool,journal,custody,fake.native,nativeTestTarget,policy);
  const bindingA=id(),bindingB=id(),bindingC=id();
  try{
    await expect(provisioner.provision({bindingId:bindingA,credentialGeneration:'0',memberId:memberA,agent:agentA,incarnation,purposeAlias:'lares-brain'})).resolves.toMatchObject({state:'bound-closed'});
    await expect(provisioner.provision({bindingId:bindingB,credentialGeneration:'0',memberId:memberB,agent:agentB,incarnation,purposeAlias:'lares-brain'})).resolves.toMatchObject({state:'bound-closed'});
    await expect(provisioner.provision({bindingId:bindingC,credentialGeneration:'0',memberId:memberC,agent:agentC,incarnation,purposeAlias:'lares-brain'})).resolves.toMatchObject({state:'bound-closed'});
    const before=await pool.query("SELECT id,recovery_epoch,endpoint_generation,selected_endpoint FROM budget_accounts WHERE kind='installation'");
    const initialEpoch=before.rows[0]!.recovery_epoch;
    const windowsBefore=await pool.query(`SELECT w.id,w.account_id,w.opening_cap,to_char(w.starts_at,'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS starts_at,
      to_char(w.ends_at,'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ends_at FROM budget_windows w JOIN budget_accounts a ON a.active_window_id=w.id WHERE a.kind IN ('installation','member') ORDER BY a.id`);
    const beforeReceipt=await custody.withGate(gate=>Promise.resolve(gate.inventory().operations.filter(row=>row.kind==='operation').map(row=>row.bindingReceipt)));
    const activator=new BudgetNativeActivator(pool,journal,custody,fake.native);
    await expect(activator.activate({bindingId:bindingA,credentialGeneration:'1'})).rejects.toThrow();
    await pool.query("UPDATE agent_definitions SET status='invalid' WHERE name=$1",[agentA]);
    await expect(activator.activate({bindingId:bindingA,credentialGeneration:'0'})).rejects.toThrow();
    expect(fake.activationCalls).toEqual({unblock:0,unblockedRead:0});
    await pool.query("UPDATE agent_definitions SET status='valid' WHERE name=$1",[agentA]);
    await expect(activator.activate({bindingId:bindingA,credentialGeneration:'0'})).resolves.toEqual({state:'active',bindingId:bindingA,credentialGeneration:'0'});
    const afterFirst=await pool.query("SELECT state,reason,recovery_epoch,endpoint_generation,selected_endpoint FROM budget_accounts WHERE kind='installation'");
    expect(afterFirst.rows[0]).toMatchObject({state:'open',reason:'approved',endpoint_generation:'1',selected_endpoint:nativeTestTarget.hash});
    expect(afterFirst.rows[0]!.recovery_epoch).toEqual(expect.any(String));
    const epoch=afterFirst.rows[0]!.recovery_epoch;
    await expect(activator.activate({bindingId:bindingB,credentialGeneration:'0'})).resolves.toEqual({state:'active',bindingId:bindingB,credentialGeneration:'0'});
    await expect(activator.activate({bindingId:bindingA,credentialGeneration:'0'})).rejects.toThrow();
    expect(fake.activationCalls).toEqual({unblock:2,unblockedRead:2});
    const afterSecond=await pool.query("SELECT state,reason,recovery_epoch,endpoint_generation,selected_endpoint FROM budget_accounts WHERE kind='installation'");
    expect(afterSecond.rows[0]).toMatchObject({state:'open',reason:'approved',recovery_epoch:epoch,endpoint_generation:'1',selected_endpoint:nativeTestTarget.hash});
    expect(epoch).not.toBe(initialEpoch);
    const states=await custody.withGate(gate=>Promise.resolve(gate.inventory().operations.filter(row=>row.kind==='operation').map(row=>({phase:row.phase,bindingReceipt:row.bindingReceipt,activationReceipt:row.activationReceipt}))));
    expect(states).toHaveLength(3);expect(states.filter(row=>row.phase==='active')).toHaveLength(2);
    expect(states.every(row=>row.phase==='bound-closed'&&row.activationReceipt===null||row.phase==='active'&&row.activationReceipt?.operation==='native-activation'&&row.bindingReceipt?.operation==='provision')).toBe(true);
    expect(states.map(row=>row.bindingReceipt)).toEqual(beforeReceipt);
    const windowsAfter=await pool.query(`SELECT w.id,w.account_id,w.opening_cap,to_char(w.starts_at,'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS starts_at,
      to_char(w.ends_at,'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ends_at FROM budget_windows w JOIN budget_accounts a ON a.active_window_id=w.id WHERE a.kind IN ('installation','member') ORDER BY a.id`);
    expect(windowsAfter.rows).toEqual(windowsBefore.rows);
    const members=await pool.query("SELECT live_member_id,state,reason,selected_endpoint,recovery_epoch FROM budget_accounts WHERE kind='member' AND live_member_id=ANY($1::text[])",[[memberA,memberB,memberC]]);
    expect(members.rows).toHaveLength(3);
    for(const row of members.rows){if(row.live_member_id===memberC)expect(row).toMatchObject({state:'closed',reason:'unreconciled',selected_endpoint:null,recovery_epoch:null});
      else expect(row).toMatchObject({state:'open',reason:'approved',selected_endpoint:null,recovery_epoch:null});}
    const failedOperation=(await custody.withGate(gate=>Promise.resolve(gate.inventory().operations.find(row=>row.kind==='operation'&&row.bindingId===bindingC))))!;
    // A false native readback after the durable unblock claim leaves the financial
    // rows closed and records a non-retryable uncertain custody operation.
    expect(failedOperation.phase).toBe('bound-closed');
    fake.mismatchTeamPolicyOnNextUnblock();
    await expect(activator.activate({bindingId:bindingC,credentialGeneration:'0'})).rejects.toThrow();
    expect(fake.activationCalls).toEqual({unblock:3,unblockedRead:3});
    const uncertain=JSON.parse(readFileSync(join(custodyPath,'snapshot.json'),'utf8')).operations.find((row:any)=>row.bindingId===bindingC);
    expect(uncertain).toMatchObject({phase:'uncertain',activationIntent:{unblockAttempt:'verified'}});
    await expect(activator.activate({bindingId:bindingC,credentialGeneration:'0'})).rejects.toThrow();
    expect(fake.activationCalls).toEqual({unblock:3,unblockedRead:3});
    const rejectedMember=(await pool.query("SELECT state,reason FROM budget_accounts WHERE kind='member' AND live_member_id=$1",[memberC])).rows[0];
    expect(rejectedMember).toEqual({state:'closed',reason:'unreconciled'});
  }finally{custody.close();}
},120_000);

it('adds a genuinely later capped member to an active installation under the financial role without changing owner authority',async()=>{
  const fixture=await startActiveOwnerFixture(),later=await addLaterAccount(fixture),laterBinding=id();
  await grantLaterAgentUse(fixture,later);
  const before=(await fixture.financial.query(`SELECT id,installation_id,installation_account_id,live_member_id,state,reason,installation_cap,
    active_window_id,endpoint_generation,recovery_epoch,selected_endpoint FROM budget_accounts WHERE kind IN ('installation','member') ORDER BY kind,id`)).rows;
  const ownerWindow=(await fixture.financial.query(`SELECT w.* FROM budget_windows w WHERE w.account_id=$1`,[fixture.ownerAccountId])).rows;
  const bindingsBefore=(await fixture.financial.query('SELECT * FROM budget_gateway_bindings ORDER BY id')).rows;
  const ownerRoster=fixture.fake.rosterSnapshot();expect(ownerRoster).toHaveLength(1);
  expect((await fixture.financial.query('SELECT current_user,session_user')).rows[0]).toEqual({current_user:'lares_financial',session_user:'lares_financial'});
  await expect(fixture.provisioner.provision({bindingId:laterBinding,credentialGeneration:'0',memberId:later.member,agent:later.agent,incarnation:fixture.incarnation,purposeAlias:'lares-brain'}))
    .resolves.toMatchObject({state:'bound-closed'});
  const after=(await fixture.financial.query(`SELECT id,installation_id,installation_account_id,live_member_id,state,reason,installation_cap,
    active_window_id,endpoint_generation,recovery_epoch,selected_endpoint FROM budget_accounts WHERE kind IN ('installation','member') ORDER BY kind,id`)).rows;
  expect(after).toEqual(before);
  expect((await fixture.financial.query('SELECT * FROM budget_windows WHERE account_id=$1',[fixture.ownerAccountId])).rows).toEqual(ownerWindow);
  expect((await fixture.financial.query('SELECT state,reason FROM budget_accounts WHERE id=$1',[later.accountId])).rows[0]).toEqual({state:'closed',reason:'unreconciled'});
  const bindingsAfter=(await fixture.financial.query('SELECT * FROM budget_gateway_bindings ORDER BY id')).rows;
  expect(bindingsAfter.filter((row:any)=>row.id!==laterBinding)).toEqual(bindingsBefore);
  expect(bindingsAfter.find((row:any)=>row.id===laterBinding)).toMatchObject({id:laterBinding,live_member_id:later.member,state:'active'});
  expect(fixture.fake.rosterSnapshot()).toHaveLength(2);
  expect(fixture.fake.rosterSnapshot().find(row=>row.userId===ownerRoster[0]!.userId)).toEqual(ownerRoster[0]);
  await expect(fixture.custody.withGate(gate=>Promise.resolve(gate.inventory().operations.filter(row=>row.kind==='operation').map(row=>row.phase))))
    .resolves.toEqual(['active','bound-closed']);
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},30_000);

type OwnerFixture=Awaited<ReturnType<typeof startActiveOwnerFixture>>;
const extraProvisioner=(fixture:OwnerFixture,alias:string,options:{designatedOwnerId?:string}={designatedOwnerId:fixture.owner},source=nativeTestPolicy())=>
  new BudgetNativeProvisioner(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,nativeTestTarget,nativeTestPolicyFor(alias,source),options);
const extraActivator=(fixture:OwnerFixture,options:{designatedOwnerId?:string}={designatedOwnerId:fixture.owner})=>
  new BudgetNativeActivator(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,options);
const extraRequest=(fixture:OwnerFixture,bindingId:string,purposeAlias:string,memberId=fixture.owner,agent=fixture.ownerAgent)=>
  ({bindingId,credentialGeneration:'0',memberId,agent,incarnation:fixture.incarnation,purposeAlias});
const accountSnapshot=(fixture:OwnerFixture)=>fixture.financial.query(`SELECT id,state,reason,installation_cap,active_window_id,endpoint_generation,recovery_epoch,selected_endpoint
  FROM budget_accounts WHERE kind IN ('installation','member') ORDER BY kind,id`).then(result=>result.rows);
const phases=(fixture:OwnerFixture)=>fixture.custody.withGate(gate=>Promise.resolve(gate.inventory().operations.filter((row):row is NativeOperation=>row.kind==='operation').map(row=>({alias:row.association.purposeAlias,phase:row.phase}))));

it('gives the owner one more key for another served model name on an account that is already open',async()=>{
  const fixture=await startActiveOwnerFixture(),writer=id(),utility=id();
  const before=await accountSnapshot(fixture);
  await expect(extraProvisioner(fixture,'lares-writer').provision(extraRequest(fixture,writer,'lares-writer'))).resolves.toEqual({state:'bound-closed',bindingId:writer,credentialGeneration:'0'});
  // Closed means closed: the new key exists but nothing has opened for it, and the account is untouched.
  expect(await accountSnapshot(fixture)).toEqual(before);
  await expect(phases(fixture)).resolves.toEqual([{alias:'lares-brain',phase:'active'},{alias:'lares-writer',phase:'bound-closed'}]);
  expect(fixture.fake.activationCalls).toEqual({unblock:1,unblockedRead:1});
  await expect(extraActivator(fixture).activate({bindingId:writer,credentialGeneration:'0'})).resolves.toEqual({state:'active',bindingId:writer,credentialGeneration:'0'});
  expect(fixture.fake.activationCalls).toEqual({unblock:2,unblockedRead:2});
  // Opening a key never reopens the account or changes its month.
  expect(await accountSnapshot(fixture)).toEqual(before);
  await expect(phases(fixture)).resolves.toEqual([{alias:'lares-brain',phase:'active'},{alias:'lares-writer',phase:'active'}]);
  await expect(extraProvisioner(fixture,'lares-utility').provision(extraRequest(fixture,utility,'lares-utility'))).resolves.toMatchObject({state:'bound-closed'});
  await expect(extraActivator(fixture).activate({bindingId:utility,credentialGeneration:'0'})).resolves.toMatchObject({state:'active'});
  const bindings=(await fixture.financial.query("SELECT purpose_alias,state,profile_hash FROM budget_gateway_bindings WHERE live_member_id=$1 ORDER BY purpose_alias",[fixture.owner])).rows;
  expect(bindings.map((row:any)=>[row.purpose_alias,row.state])).toEqual([['lares-brain','active'],['lares-utility','active'],['lares-writer','active']]);
  expect(new Set(bindings.map((row:any)=>row.profile_hash)).size).toBe(1);
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
  // The one person has one native user and one team, with three keys.
  const custody=await fixture.custody.withGate(gate=>Promise.resolve(gate.inventory()));
  expect(custody.users.filter(row=>row.kind==='user')).toHaveLength(1);expect(custody.teams.filter(row=>row.kind==='team')).toHaveLength(1);
  // The same key cannot be made twice, and a finished request is not repeated.
  await expect(extraProvisioner(fixture,'lares-writer').provision(extraRequest(fixture,id(),'lares-writer'))).rejects.toThrow('Native budget provisioning refused');
  await expect(extraProvisioner(fixture,'lares-writer').provision(extraRequest(fixture,writer,'lares-writer'))).rejects.toThrow('Native budget provisioning refused');
  expect(fixture.fake.calls.key).toBe(3);
},60_000);

it('refuses an extra key for anyone but the configured owner, for a missing owner, and for an owner the request names',async()=>{
  const fixture=await startActiveOwnerFixture(),later=await addLaterAccount(fixture);await grantLaterAgentUse(fixture,later);
  const laterBrain=id();
  await expect(fixture.provisioner.provision(extraRequest(fixture,laterBrain,'lares-brain',later.member,later.agent))).resolves.toMatchObject({state:'bound-closed'});
  await expect(extraActivator(fixture).activate({bindingId:laterBrain,credentialGeneration:'0'})).resolves.toMatchObject({state:'active'});
  const keys=fixture.fake.calls.key;
  // A member whose own main key is active still gets no second key.
  await expect(extraProvisioner(fixture,'lares-writer').provision(extraRequest(fixture,id(),'lares-writer',later.member,later.agent))).rejects.toThrow('Native budget provisioning refused');
  // No configured owner, or a different one, means no extra keys for anyone.
  await expect(extraProvisioner(fixture,'lares-writer',{}).provision(extraRequest(fixture,id(),'lares-writer'))).rejects.toThrow('Native budget provisioning refused');
  await expect(extraProvisioner(fixture,'lares-writer',{designatedOwnerId:later.member}).provision(extraRequest(fixture,id(),'lares-writer'))).rejects.toThrow('Native budget provisioning refused');
  expect(fixture.fake.calls.key).toBe(keys);
  await expect(phases(fixture)).resolves.toHaveLength(2);
  expect((await fixture.financial.query("SELECT purpose_alias FROM budget_gateway_bindings WHERE state='active' ORDER BY live_member_id,purpose_alias")).rows).toHaveLength(2);
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},60_000);

it('refuses an extra key under another capability, for a name the capability does not serve, or as a second main key',async()=>{
  const fixture=await startActiveOwnerFixture(),base=nativeTestPolicy();
  // Another capability gives another hash: the main key's capability is the only one an extra key may use.
  const otherCapability={...base.capability,model:'another-model'};
  const other={...base,capability:otherCapability,pricing:{...base.pricing,capabilityHash:gatewayHash(gatewayCanonical(otherCapability))}};
  await expect(extraProvisioner(fixture,'lares-writer',{designatedOwnerId:fixture.owner},other).provision(extraRequest(fixture,id(),'lares-writer'))).rejects.toThrow('Native budget provisioning refused');
  // A name the capability does not serve cannot even be built into a policy.
  expect(()=>extraProvisioner(fixture,'lares-unlisted')).toThrow();
  // A request for a name other than the policy's key is refused before anything is made.
  await expect(extraProvisioner(fixture,'lares-writer').provision(extraRequest(fixture,id(),'lares-gate'))).rejects.toThrow('Native budget provisioning refused');
  // The main key's name is made once only: a second main-key request is not an extra key.
  await expect(fixture.provisioner.provision(extraRequest(fixture,id(),'lares-brain'))).rejects.toThrow('Native budget provisioning refused');
  expect(fixture.fake.calls.key).toBe(1);
  await expect(phases(fixture)).resolves.toEqual([{alias:'lares-brain',phase:'active'}]);
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},60_000);

it('leaves the main key working when an extra key is refused or its activation is refused, and finishes on a later run',async()=>{
  const fixture=await startActiveOwnerFixture(),writer=id();
  const before=await accountSnapshot(fixture);
  await expect(extraProvisioner(fixture,'lares-writer',{}).provision(extraRequest(fixture,writer,'lares-writer'))).rejects.toThrow();
  expect(await accountSnapshot(fixture)).toEqual(before);
  await expect(phases(fixture)).resolves.toEqual([{alias:'lares-brain',phase:'active'}]);
  // A key made by an owner is not opened by a host that does not know the owner.
  await expect(extraProvisioner(fixture,'lares-writer').provision(extraRequest(fixture,writer,'lares-writer'))).resolves.toMatchObject({state:'bound-closed'});
  await expect(extraActivator(fixture,{}).activate({bindingId:writer,credentialGeneration:'0'})).rejects.toThrow('Native budget activation refused');
  await expect(phases(fixture)).resolves.toEqual([{alias:'lares-brain',phase:'active'},{alias:'lares-writer',phase:'bound-closed'}]);
  expect(await accountSnapshot(fixture)).toEqual(before);
  expect((await fixture.financial.query("SELECT state FROM budget_gateway_bindings WHERE id=$1",[fixture.ownerBinding])).rows[0]).toEqual({state:'active'});
  await expect(extraActivator(fixture).activate({bindingId:writer,credentialGeneration:'0'})).resolves.toMatchObject({state:'active'});
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},60_000);

it('still records an activation that fails after its claim as uncertain, and stops the key store, while another caller waits in line',async()=>{
  const fixture=await startActiveOwnerFixture(),writer=id();
  await expect(extraProvisioner(fixture,'lares-writer').provision(extraRequest(fixture,writer,'lares-writer'))).resolves.toMatchObject({state:'bound-closed'});
  // The unblock is claimed and sent, then its readback disagrees: the activation fails after its claim.
  fixture.fake.setRejectUnblockedReadback(true);
  let release!:()=>void;const holding=new Promise<void>(resolve=>release=resolve);let waiter:Promise<void>|undefined;
  const real=fixture.fake.native as unknown as Record<string,(...args:any[])=>Promise<unknown>>;
  const native={...real,unblockKey:async(fingerprint:string)=>{
    const answer=await real.unblockKey!(fingerprint);
    // A page's status read arrives while the activation holds the gate, and waits its turn behind it.
    waiter=fixture.custody.withGate(async()=>{await holding;},{waitMs:10_000});
    return answer;
  }};
  const activating=new BudgetNativeActivator(fixture.financial,fixture.journal,fixture.custody,native as unknown as BudgetNativeCredentialClient,{designatedOwnerId:fixture.owner})
    .activate({bindingId:writer,credentialGeneration:'0'});
  let settled=false;activating.then(()=>{settled=true;},()=>{settled=true;});
  await vi.waitFor(()=>expect(waiter).toBeDefined(),{timeout:20_000,interval:20});
  // The gate passed to the waiter when the activation's work failed; the uncertain record waits behind it.
  await new Promise(resolve=>setTimeout(resolve,200));
  release();await waiter;
  await expect(activating).rejects.toThrow('Native budget activation refused');expect(settled).toBe(true);
  const directory=join(fixture.root,'native');
  const snapshot=JSON.parse(readFileSync(join(directory,'snapshot.json'),'utf8')) as {operations:NativeOperation[]};
  expect(snapshot.operations.find(row=>row.kind==='operation'&&row.bindingId===writer)?.phase).toBe('uncertain');
  expect(JSON.parse(readFileSync(join(directory,'control.json'),'utf8')).state).toBe('uncertain');
  await expect(fixture.custody.withGate(async()=>undefined)).rejects.toThrow('reconciliation');
},120_000);

it('lets the runtime authority recognise the extra key of an owner whose main key is active, and nobody else',async()=>{
  const fixture=await startActiveOwnerFixture(),writer=id();
  await extraProvisioner(fixture,'lares-writer').provision(extraRequest(fixture,writer,'lares-writer'));
  await extraActivator(fixture).activate({bindingId:writer,credentialGeneration:'0'});
  const authority=(alias:string)=>createNativeRuntimeAuthority({custody:fixture.custody,journal:fixture.journal,pool:fixture.financial as never,reviewedPolicy:nativeTestPolicyFor(alias),
    designatedOwnerId:fixture.owner,gatewayOrigin:nativeTestTarget.origin,endpointHash:nativeTestTarget.hash});
  const identity=(purposeAlias:string)=>({agent:fixture.ownerAgent,incarnation:fixture.incarnation,purposeAlias});
  await expect(authority('lares-brain').current(identity('lares-brain'))).resolves.toEqual({state:'active'});
  await expect(authority('lares-writer').current(identity('lares-writer'))).resolves.toEqual({state:'active'});
  // A name that has no key made for it is held.
  await expect(authority('lares-gate').current(identity('lares-gate'))).resolves.toMatchObject({state:'held'});
},60_000);

it('freezes the whole key store on an uncertain extra key, and lifting the stop frees the main key but never the uncertain one',async()=>{
  const fixture=await startActiveOwnerFixture(),writer=id();
  const authority=(custody:BudgetNativeCustodyStore,alias:string)=>createNativeRuntimeAuthority({custody,journal:fixture.journal,pool:fixture.financial as never,reviewedPolicy:nativeTestPolicyFor(alias),
    designatedOwnerId:fixture.owner,gatewayOrigin:nativeTestTarget.origin,endpointHash:nativeTestTarget.hash});
  const identity=(purposeAlias:string)=>({agent:fixture.ownerAgent,incarnation:fixture.incarnation,purposeAlias});
  await expect(authority(fixture.custody,'lares-brain').current(identity('lares-brain'))).resolves.toEqual({state:'active'});
  const bindingsBefore=(await fixture.financial.query('SELECT id,state FROM budget_gateway_bindings ORDER BY id')).rows;
  // The gateway cannot confirm the new extra key, so provisioning records it as uncertain.
  const unconfirmed={...fixture.fake.native,lookupKey:async()=>({kind:'mismatch' as const})} as unknown as BudgetNativeCredentialClient;
  const failing=new BudgetNativeProvisioner(fixture.financial,fixture.journal,fixture.custody,unconfirmed,nativeTestTarget,nativeTestPolicyFor('lares-writer'),{designatedOwnerId:fixture.owner});
  await expect(failing.provision(extraRequest(fixture,writer,'lares-writer'))).rejects.toThrow('Native budget provisioning refused');
  // The stop covers the whole installation: the main key is held too, not only the uncertain one.
  await expect(fixture.custody.withGate(async()=>undefined)).rejects.toThrow();
  await expect(authority(fixture.custody,'lares-brain').current(identity('lares-brain'))).resolves.toMatchObject({state:'held'});
  fixture.custody.close();
  const directory=join(fixture.root,'native'),owned={ownershipUid:testJournalUid,ownershipGid:process.getgid!(),lock};
  expect(BudgetNativeCustodyStore.controlStateForOwner(directory)).toBe('uncertain');
  expect(()=>openNativeTestCustody(directory)).toThrow();
  // The owner proves the ledger and lifts the stop (`lares budget recover`).
  BudgetNativeCustodyStore.closeUncertainForOwner(directory,owned);
  expect(BudgetNativeCustodyStore.controlStateForOwner(directory)).toBe('closed');
  const reopened=openNativeTestCustody(directory);fixtureCustodies.push(reopened);
  await expect(authority(reopened,'lares-brain').current(identity('lares-brain'))).resolves.toEqual({state:'active'});
  // Lifting the stop does not settle the extra key: it stays uncertain, is never opened and is never used.
  await expect(reopened.withGate(gate=>Promise.resolve(gate.inventory().operations.filter((row):row is NativeOperation=>row.kind==='operation')
    .map(row=>({alias:row.association.purposeAlias,phase:row.phase}))))).resolves.toEqual([{alias:'lares-brain',phase:'active'},{alias:'lares-writer',phase:'uncertain'}]);
  const unblocks=fixture.fake.activationCalls.unblock;
  await expect(new BudgetNativeActivator(fixture.financial,fixture.journal,reopened,fixture.fake.native,{designatedOwnerId:fixture.owner}).activate({bindingId:writer,credentialGeneration:'0'}))
    .rejects.toThrow('Native budget activation refused');
  expect(fixture.fake.activationCalls.unblock).toBe(unblocks);
  await expect(authority(reopened,'lares-writer').current(identity('lares-writer'))).resolves.toMatchObject({state:'held'});
  // Nothing was bound in SQL for the uncertain key, and the main key's binding is untouched.
  expect((await fixture.financial.query('SELECT id,state FROM budget_gateway_bindings ORDER BY id')).rows).toEqual(bindingsBefore);
  await expect(reopened.withGate(gate=>Promise.resolve(gate.inventory().operations.find((row):row is NativeOperation=>row.kind==='operation'&&row.association.purposeAlias==='lares-writer')?.plaintext)))
    .resolves.toBe('present');
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},60_000);

it('completes a reopened prepared native retry using the current verified target state and retained owner roster',async()=>{
  const fixture=await startActiveOwnerFixture(),later=await addLaterAccount(fixture,'neutral-native-prepared-retry'),binding=id();
  await grantLaterAgentUse(fixture,later);
  const team=(await fixture.custody.withGate(gate=>Promise.resolve(gate.inventory().teams[0])))!;
  const definitionHash=(await fixture.financial.query('SELECT hash FROM agent_definitions WHERE name=$1',[later.agent])).rows[0]!.hash;
  await fixture.custody.withGate(async gate=>{
    const user=gate.reserveUser(later.accountId,team.ownershipId,policy);
    gate.prepareOperation({bindingId:binding,credentialGeneration:'0',userOwnershipId:user.ownershipId,
      association:{agent:later.agent,incarnation:fixture.incarnation,definitionHash,purposeAlias:'lares-brain'},reviewedPolicy:policy},`sk-${randomBytes(32).toString('base64url')}`);
  });
  const ownerBefore=fixture.fake.rosterSnapshot().find(row=>row.userId===fixture.ownerNativeUserId);
  fixture.custody.close();
  const custody=BudgetNativeCustodyStore.openExisting(join(fixture.root,'native'),{ownershipUid:testJournalUid,ownershipGid:process.getgid!(),lock});
  fixtureCustodies.push(custody);
  fixture.custody=custody;
  const provisioner=new BudgetNativeProvisioner(fixture.financial,fixture.journal,custody,fixture.fake.native,nativeTestTarget,policy);
  await expect(provisioner.provision({bindingId:binding,credentialGeneration:'0',memberId:later.member,agent:later.agent,incarnation:fixture.incarnation,purposeAlias:'lares-brain'}))
    .resolves.toMatchObject({state:'bound-closed'});
  expect(fixture.fake.rosterSnapshot().find(row=>row.userId===fixture.ownerNativeUserId)).toEqual(ownerBefore);
  await expect(custody.withGate(gate=>Promise.resolve(gate.inventory().users.find((row):row is Extract<typeof row,{kind:'user'}>=>row.kind==='user'&&row.accountId===later.accountId))))
    .resolves.toMatchObject({userCreateAttempt:'verified',membershipCreateAttempt:'verified'});
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},30_000);

it('does not dispatch another native mutation after delayed SQL deadline replies cross the original grant expiry',async()=>{
  const fixture=await startActiveOwnerFixture(),later=await addLaterAccount(fixture,'neutral-native-delayed-deadline');
  const ownerCalls={...fixture.fake.calls};
  const grant=await grantLaterAgentUse(fixture,later,1_700);expect(grant.validUntil).toEqual(expect.any(String));
  const delayed:{remainingMs:number;replyAfterExpiry:boolean}[]=[];
  let userReplyAfterExpiry=false;
  const source={query:fixture.financial.query.bind(fixture.financial),connect:async()=>{
    const client=await fixture.financial.connect();
    return{...client,query:async(sql:string|{text:string},values?:unknown[])=>{
      const text=typeof sql==='string'?sql:sql.text;
      const result=await client.query(sql as never,values as never) as {rows:any[]};
      if(text.includes('AS remaining_ms')){
        const remainingMs=Number(result.rows[0]?.remaining_ms);
        await client.query('SELECT pg_sleep(0.3)');
        const afterDelay=await client.query('SELECT clock_timestamp()>=$1::timestamptz AS expired',[grant.validUntil]);
        delayed.push({remainingMs,replyAfterExpiry:afterDelay.rows[0]?.expired===true});
      }
      return result;
    },release:client.release.bind(client)};
  }} as unknown as Pool;
  fixture.fake.setAfterCreateUser(async()=>{
    await fixture.financial.query(`SELECT pg_sleep(GREATEST(0::double precision,
      EXTRACT(EPOCH FROM ($1::timestamptz-clock_timestamp()))::double precision+0.05))`,[grant.validUntil]);
    userReplyAfterExpiry=(await fixture.financial.query('SELECT clock_timestamp()>=$1::timestamptz AS expired',[grant.validUntil])).rows[0]?.expired===true;
  });
  try{
    const provisioner=new BudgetNativeProvisioner(source,fixture.journal,fixture.custody,fixture.fake.native,nativeTestTarget,policy);
    await expect(provisioner.provision({bindingId:id(),credentialGeneration:'0',memberId:later.member,agent:later.agent,incarnation:fixture.incarnation,purposeAlias:'lares-brain'})).rejects.toThrow();
    expect(delayed).toHaveLength(2);expect(delayed.every(row=>row.remainingMs>250&&row.replyAfterExpiry===false)).toBe(true);
    expect(userReplyAfterExpiry).toBe(true);
    expect(fixture.fake.calls).toMatchObject({team:ownerCalls.team,user:ownerCalls.user+1,membership:ownerCalls.membership,key:ownerCalls.key});
    expect((await fixture.financial.query('SELECT count(*)::int AS n FROM budget_gateway_bindings WHERE live_member_id=$1',[later.member])).rows[0]!.n).toBe(0);
    expect(JSON.parse(readFileSync(join(fixture.root,'native','control.json'),'utf8')).state).toBe('uncertain');
    await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
  }finally{fixture.fake.setAfterCreateUser(async()=>undefined);}
},30_000);

it('withholds success after custody completion expires without rewriting the published closed receipt',async()=>{
  const fixture=await startActiveOwnerFixture(),later=await addLaterAccount(fixture,'neutral-native-postgate-expiry'),binding=id();
  const grant=await grantLaterAgentUse(fixture,later,3_000);expect(grant.validUntil).toEqual(expect.any(String));
  const originalWithGate=fixture.custody.withGate.bind(fixture.custody);let delayReturn=false,publishedReceipt:unknown,uncertainWrites=0;
  fixture.custody.withGate=async <T>(work:(gate:NativeCustodyGate)=>Promise<T>)=>{
    const result=await originalWithGate(gate=>work({...gate,
      recordBoundClosed:(operationId,receipt)=>{publishedReceipt=receipt;return gate.recordBoundClosed(operationId,receipt);},
      recordUncertain:(operationId)=>{uncertainWrites++;return gate.recordUncertain(operationId);},
    }));
    if(delayReturn){delayReturn=false;await new Promise(resolve=>setTimeout(resolve,3300));}
    return result;
  };
  delayReturn=true;
  await expect(fixture.provisioner.provision({bindingId:binding,credentialGeneration:'0',memberId:later.member,agent:later.agent,incarnation:fixture.incarnation,purposeAlias:'lares-brain'})).rejects.toThrow();
  expect(uncertainWrites).toBe(0);
  expect((await fixture.financial.query('SELECT state FROM budget_gateway_bindings WHERE live_member_id=$1',[later.member])).rows[0]).toEqual({state:'active'});
  const operation=await fixture.custody.withGate(gate=>Promise.resolve(gate.inventory().operations.find((row):row is NativeOperation=>row.kind==='operation'&&row.bindingId===binding)));
  expect(operation).toMatchObject({phase:'bound-closed',bindingReceipt:publishedReceipt});
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},30_000);

it.each(['grant-expiry','resource-revision'] as const)('revalidates source authority changed during a released-lock native call (%s)',async mutation=>{
  const fixture=await startActiveOwnerFixture(),later=await addLaterAccount(fixture,`neutral-native-${mutation==='grant-expiry'?'grant':'resource'}`);
  const grant=await grantLaterAgentUse(fixture,later,10*60_000);expect(grant.validUntil).toEqual(expect.any(String));
  let mutationCommitted=false,mutationError='';
  const update=async()=>{
    const client=await fixture.operator.connect();
    try{await client.query("SET statement_timeout='2s'");
      if(mutation==='grant-expiry'){
        const revision=(await client.query('SELECT revision FROM agent_access WHERE agent_name=$1',[later.agent])).rows[0]?.revision;
        if(revision===undefined)throw new Error('Held grant mutation lost its access row');
        await new PgGrantStore(fixture.operator).updateAgentAccess(fixture.owner,{agentName:later.agent,expectedRevision:Number(revision),grants:[{
          principal:{kind:'member',id:later.member},permission:'use',expiresAt:new Date(Date.now()+20*60_000).toISOString(),
        }]});
      }
      else await client.query("UPDATE agent_resources SET applied_definition=applied_definition || '{\"model\":\"changed\"}'::jsonb WHERE name=$1",[later.agent]);
      mutationCommitted=true;
    }catch(error){mutationError=error instanceof Error?error.message:String(error);throw error;
    }finally{try{await client.query('RESET statement_timeout');}catch{}client.release();}
  };
  fixture.fake.setAfterCreateUser(update);
  try{
    const service=new BudgetNativeProvisioner(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,nativeTestTarget,policy);
    const outcome=await service.provision({bindingId:id(),credentialGeneration:'0',memberId:later.member,agent:later.agent,incarnation:fixture.incarnation,purposeAlias:'lares-brain'}).then(value=>({value}),error=>({error}));
    expect(mutationCommitted,`held native callback must commit its source mutation; error=${mutationError}; outcome=${'error' in outcome?String(outcome.error):'success'}; calls=${JSON.stringify(fixture.fake.calls)}`).toBe(true);
    const sourceChange=(await fixture.operator.query(mutation==='grant-expiry'?'SELECT revision<>$2 AS changed FROM agent_access WHERE agent_name=$1':"SELECT applied_definition->>'model'='changed' AS changed,applied_definition->>'model' AS model FROM agent_resources WHERE name=$1",
      mutation==='grant-expiry'?[later.agent,grant.accessRevision]:[later.agent])).rows[0];
    expect(sourceChange?.changed,`source mutation did not persist: ${JSON.stringify({sourceChange,mutationCommitted,mutationError,calls:fixture.fake.calls})}`).toBe(true);
    expect('error' in outcome,'provisioning must refuse after the changed authority readback').toBe(true);
    expect((await fixture.financial.query('SELECT count(*)::int AS n FROM budget_gateway_bindings WHERE live_member_id=$1',[later.member])).rows[0]!.n).toBe(0);
    expect(JSON.parse(readFileSync(join(fixture.root,'native','control.json'),'utf8')).state).toBe('uncertain');
    await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
  }finally{fixture.fake.setAfterCreateUser(async()=>undefined);}
},30_000);

it('refuses a full-roster readback when the retained owner membership changes during member addition',async()=>{
  const fixture=await startActiveOwnerFixture(),later=await addLaterAccount(fixture,'neutral-native-roster-change');
  await grantLaterAgentUse(fixture,later);
  fixture.fake.setAfterAddMember(()=>fixture.fake.changeMembership(fixture.ownerNativeUserId,{maxBudget:1}));
  try{
    const service=new BudgetNativeProvisioner(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,nativeTestTarget,policy);
    const callsBefore={...fixture.fake.calls};
    await expect(service.provision({bindingId:id(),credentialGeneration:'0',memberId:later.member,agent:later.agent,incarnation:fixture.incarnation,purposeAlias:'lares-brain'})).rejects.toThrow();
    expect(fixture.fake.calls.membership).toBe(callsBefore.membership+1);expect(fixture.fake.calls.key).toBe(callsBefore.key);
    expect(fixture.fake.rosterSnapshot().find(row=>row.userId===fixture.ownerNativeUserId)?.maxBudget).toBe(1);
    expect((await fixture.financial.query('SELECT count(*)::int AS n FROM budget_gateway_bindings WHERE live_member_id=$1',[later.member])).rows[0]!.n).toBe(0);
    expect(JSON.parse(readFileSync(join(fixture.root,'native','control.json'),'utf8')).state).toBe('uncertain');
    await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
  }finally{fixture.fake.setAfterAddMember(()=>undefined);}
},30_000);

it('keeps an activation with an unknown SQL COMMIT non-dispatchable and never unblocks twice',async()=>{
  await resetDatabase();
  const root=mkdtempSync(join(realpathSync(tmpdir()),'lares-native-activation-unknown-'));chmodSync(root,0o700);roots.push(root);
  const member=id(),incarnation=id(),agent='neutral-activation-unknown';await seed(member,[agent],incarnation);
  const directory=join(root,'financial'),client=await pool.connect();try{await prepareFinancialCustody(directory,client,journalOptions);}finally{client.release();}
  const journal=HostFinancialJournal.openExisting(directory,{...journalOptions,requirePrepared:true});journals.push(journal);
  await provisionBudgetAccounts(pool,journal,{installationCap:'100',memberIds:[member]});
  const custodyPath=join(root,'native'),custody=createNativeTestCustody(custodyPath),fake=nativeFake(),provisioner=new BudgetNativeProvisioner(pool,journal,custody,fake.native,nativeTestTarget,policy),binding=id();
  try{
    await expect(provisioner.provision({bindingId:binding,credentialGeneration:'0',memberId:member,agent,incarnation,purposeAlias:'lares-brain'})).resolves.toMatchObject({state:'bound-closed'});
    const original=await custody.withGate(gate=>Promise.resolve(gate.inventory().operations.find((value):value is NativeOperation=>value.kind==='operation'&&value.bindingId===binding)?.bindingReceipt));
    let reportUnknownCommit=false;
    const unknownCommitSource={query:pool.query.bind(pool),connect:async()=>{const owned=await pool.connect();return {
      query:async(sql:string|{text:string},values?:unknown[])=>{const text=typeof sql==='string'?sql:sql.text;const result=await (owned.query as (query:any,parameters?:unknown[])=>Promise<{rows:any[];command?:string}>)(sql,values);
        if(/UPDATE budget_accounts\s+SET\s+state\s*=\s*'open'/i.test(text))reportUnknownCommit=true;
        if(/^COMMIT$/i.test(text)&&reportUnknownCommit){reportUnknownCommit=false;return {...result,command:'UNKNOWN'};}return result;},release:owned.release.bind(owned),
    };}} as unknown as typeof pool;
    const activator=new BudgetNativeActivator(unknownCommitSource,journal,custody,fake.native);
    await expect(activator.activate({bindingId:binding,credentialGeneration:'0'})).rejects.toThrow();
    expect((await pool.query("SELECT state,reason FROM budget_accounts WHERE kind='member' AND live_member_id=$1",[member])).rows[0]).toEqual({state:'open',reason:'approved'});
    const uncertain=JSON.parse(readFileSync(join(custodyPath,'snapshot.json'),'utf8')).operations.find((value:any)=>value.kind==='operation'&&value.bindingId===binding);
    expect(uncertain).toMatchObject({phase:'activation-pending',activationIntent:{unblockAttempt:'verified'},bindingReceipt:original,activationReceipt:null});
    expect(JSON.parse(readFileSync(join(custodyPath,'control.json'),'utf8')).state).toBe('uncertain');expect(fake.activationCalls).toEqual({unblock:1,unblockedRead:1});
    await expect(new BudgetNativeActivator(pool,journal,custody,fake.native).activate({bindingId:binding,credentialGeneration:'0'})).rejects.toThrow();expect(fake.activationCalls).toEqual({unblock:1,unblockedRead:1});
  }finally{custody.close();}
},120_000);

it('keeps activation SQL committed but non-dispatchable when observed-publication fsync fails',async()=>{
  await resetDatabase();
  const root=mkdtempSync(join(realpathSync(tmpdir()),'lares-native-activation-fsync-'));chmodSync(root,0o700);roots.push(root);
  const member=id(),incarnation=id(),agent='neutral-activation-fsync';await seed(member,[agent],incarnation);
  const directory=join(root,'financial'),client=await pool.connect();try{await prepareFinancialCustody(directory,client,journalOptions);}finally{client.release();}
  let failNextJournalSync=false;const failingJournalOptions={...journalOptions,sync:(fd:number)=>{if(failNextJournalSync){failNextJournalSync=false;throw new Error('synthetic post-observation fsync failure');}fsyncSync(fd);}};
  const journal=HostFinancialJournal.openExisting(directory,{...failingJournalOptions,requirePrepared:true});journals.push(journal);
  await provisionBudgetAccounts(pool,journal,{installationCap:'100',memberIds:[member]});
  const custodyPath=join(root,'native'),custody=createNativeTestCustody(custodyPath),fake=nativeFake(),provisioner=new BudgetNativeProvisioner(pool,journal,custody,fake.native,nativeTestTarget,policy),binding=id();
  try{
    await expect(provisioner.provision({bindingId:binding,credentialGeneration:'0',memberId:member,agent,incarnation,purposeAlias:'lares-brain'})).resolves.toMatchObject({state:'bound-closed'});
    const original=await custody.withGate(gate=>Promise.resolve(gate.inventory().operations.find((value):value is NativeOperation=>value.kind==='operation'&&value.bindingId===binding)?.bindingReceipt));
    let ownerCommitted=false,observerReading=false;
    const postCommitSource={query:pool.query.bind(pool),connect:async()=>{const owned=await pool.connect();return {
      query:async(sql:string|{text:string},values?:unknown[])=>{const text=typeof sql==='string'?sql:sql.text;const result=await (owned.query as (query:any,parameters?:unknown[])=>Promise<{rows:any[];command?:string}>)(sql,values);
        if(ownerCommitted&&text.includes('pg_control_system'))observerReading=true;
        if(/^COMMIT$/i.test(text)){if(ownerCommitted&&observerReading){observerReading=false;failNextJournalSync=true;}else ownerCommitted=true;}return result;},release:owned.release.bind(owned),
    };}} as unknown as typeof pool;
    await expect(new BudgetNativeActivator(postCommitSource,journal,custody,fake.native).activate({bindingId:binding,credentialGeneration:'0'})).rejects.toThrow();
    expect((await pool.query("SELECT state,reason FROM budget_accounts WHERE kind='member' AND live_member_id=$1",[member])).rows[0]).toEqual({state:'open',reason:'approved'});
    const uncertain=JSON.parse(readFileSync(join(custodyPath,'snapshot.json'),'utf8')).operations.find((value:any)=>value.kind==='operation'&&value.bindingId===binding);
    expect(uncertain).toMatchObject({phase:'activation-pending',activationIntent:{unblockAttempt:'verified'},bindingReceipt:original,activationReceipt:null});
    expect(JSON.parse(readFileSync(join(custodyPath,'control.json'),'utf8')).state).toBe('uncertain');expect(fake.activationCalls).toEqual({unblock:1,unblockedRead:1});
    await expect(new BudgetNativeActivator(pool,journal,custody,fake.native).activate({bindingId:binding,credentialGeneration:'0'})).rejects.toThrow();expect(fake.activationCalls).toEqual({unblock:1,unblockedRead:1});
    await expect(journal.operation('native-activation',async()=>undefined)).rejects.toThrow();
  }finally{custody.close();}
},120_000);

it.each(['grant','month','absolute'] as const)('keeps activation non-dispatchable when the %s deadline expires after the unblock claim',async expiry=>{
  await resetDatabase();
  const root=mkdtempSync(join(realpathSync(tmpdir()),'lares-native-activation-deadline-'));chmodSync(root,0o700);roots.push(root);
  const member=id(),incarnation=id(),agent=`neutral-activation-${expiry}`;
  const selected=expiry==='grant'?await seed(member,[],incarnation):await seed(member,[agent],incarnation);
  const grantor=expiry==='grant'?id():undefined;if(grantor)await seed(grantor,[agent],incarnation,selected.org);
  const directory=join(root,'financial'),client=await pool.connect();try{await prepareFinancialCustody(directory,client,journalOptions);}finally{client.release();}
  const journal=HostFinancialJournal.openExisting(directory,{...journalOptions,requirePrepared:true});journals.push(journal);
  await provisionBudgetAccounts(pool,journal,{installationCap:'100',memberIds:[member]});
  if(expiry==='grant'){
    await pool.query(`INSERT INTO resource_grants(id,resource_kind,resource_id,principal_member_id,permission,grantor_member_id,issued_access_revision,expires_at)
      SELECT $1,'agent',$2,$3,'use',$4,revision,clock_timestamp()+interval '5 seconds' FROM agent_access WHERE agent_name=$2`,[id(),agent,member,grantor]);
  }
  const custodyPath=join(root,'native'),custody=createNativeTestCustody(custodyPath);let crossedAfterUnblock=false;
  const realNow=Date.now;
  const fake=nativeFake({afterUnblock:async()=>{crossedAfterUnblock=true;if(expiry==='grant')await new Promise(resolve=>setTimeout(resolve,5_500));if(expiry==='absolute')Date.now=()=>realNow()+21_000;}});
  const provisioner=new BudgetNativeProvisioner(pool,journal,custody,fake.native,nativeTestTarget,policy),binding=id();
  try{
    await expect(provisioner.provision({bindingId:binding,credentialGeneration:'0',memberId:member,agent,incarnation,purposeAlias:'lares-brain'})).resolves.toMatchObject({state:'bound-closed'});
    const original=await custody.withGate(gate=>Promise.resolve(gate.inventory().operations.find((value):value is NativeOperation=>value.kind==='operation'&&value.bindingId===binding)?.bindingReceipt));
    const source=expiry==='month'?{query:pool.query.bind(pool),connect:async()=>{const owned=await pool.connect();return {
      query:async(sql:string|{text:string},values?:unknown[])=>{const text=typeof sql==='string'?sql:sql.text;const result=await (owned.query as (query:any,parameters?:unknown[])=>Promise<{rows:any[];command?:string}>)(sql,values);
        if(crossedAfterUnblock&&/^SELECT 1 WHERE \$1::timestamptz>clock_timestamp\(\)/i.test(text))return {...result,rows:[]};return result;},release:owned.release.bind(owned),
    };}} as unknown as typeof pool:pool;
    await expect(new BudgetNativeActivator(source,journal,custody,fake.native).activate({bindingId:binding,credentialGeneration:'0'})).rejects.toThrow();
    expect(crossedAfterUnblock).toBe(true);
    expect((await pool.query("SELECT state,reason FROM budget_accounts WHERE kind='member' AND live_member_id=$1",[member])).rows[0]).toEqual({state:'closed',reason:'unreconciled'});
    const uncertain=JSON.parse(readFileSync(join(custodyPath,'snapshot.json'),'utf8')).operations.find((value:any)=>value.kind==='operation'&&value.bindingId===binding);
    expect(uncertain).toMatchObject({phase:expiry==='absolute'?'uncertain':'activation-pending',activationIntent:{unblockAttempt:'attempted'},bindingReceipt:original,activationReceipt:null});
    expect(JSON.parse(readFileSync(join(custodyPath,'control.json'),'utf8')).state).toBe('uncertain');expect(fake.activationCalls.unblock).toBe(1);
    await expect(new BudgetNativeActivator(pool,journal,custody,fake.native).activate({bindingId:binding,credentialGeneration:'0'})).rejects.toThrow();expect(fake.activationCalls.unblock).toBe(1);
  }finally{Date.now=realNow;custody.close();}
},120_000);

it('keeps an unknown financial commit unpublished in fresh custody',async()=>{
  await resetDatabase();
  let isolatedJournal:HostFinancialJournal|undefined,unknownCommitStore:BudgetNativeCustodyStore|undefined;
  const root=mkdtempSync(join(realpathSync(tmpdir()),'lares-native-unknown-commit-'));chmodSync(root,0o700);roots.push(root);
  try{
    const member=id(),incarnation=id(),agent='neutral-unknown-commit';await seed(member,[agent],incarnation);
    const directory=join(root,'financial'),client=await pool.connect();
    try{await prepareFinancialCustody(directory,client,journalOptions);}finally{client.release();}
    isolatedJournal=HostFinancialJournal.openExisting(directory,{...journalOptions,requirePrepared:true});journals.push(isolatedJournal);
    await provisionBudgetAccounts(pool,isolatedJournal,{installationCap:'100',memberIds:[member]});
    let hideNextCommit=false;
    const unknownCommitSource={query:pool.query.bind(pool),connect:async()=>{const owned=await pool.connect();return {
      query:async(sql:unknown,values?:unknown[])=>{const text=typeof sql==='string'?sql:sql&&typeof sql==='object'&&'text'in sql?String((sql as {text:unknown}).text):'';
        const result=await (owned.query as (query:unknown,parameters?:unknown[])=>Promise<{rows:any[];command?:string}>)(sql,values);
        if(/^INSERT INTO budget_gateway_bindings/i.test(text))hideNextCommit=true;
        if(/^COMMIT$/i.test(text)&&hideNextCommit){hideNextCommit=false;return {...result,command:'UNKNOWN'};}return result;},
      release:owned.release.bind(owned),
    };}} as unknown as typeof pool;
    const custodyPath=join(root,'native'),fake=nativeFake();unknownCommitStore=createNativeTestCustody(custodyPath);
    const service=new BudgetNativeProvisioner(unknownCommitSource,isolatedJournal,unknownCommitStore,fake.native,nativeTestTarget,policy),bindingId=id();
    await expect(service.provision({bindingId,credentialGeneration:'0',memberId:member,agent,incarnation,purposeAlias:'lares-brain'})).rejects.toThrow();
    expect((await pool.query('SELECT count(*)::int AS count FROM budget_gateway_bindings')).rows[0]!.count).toBe(1);
    const custody=JSON.parse(readFileSync(join(custodyPath,'snapshot.json'),'utf8'));
    expect(custody.operations).toHaveLength(1);expect(custody.operations[0]).toMatchObject({phase:'native-blocked-verified',bindingReceipt:null});
    await expect(isolatedJournal.operation('member-remove',async()=>undefined)).rejects.toThrow();
  }finally{
    unknownCommitStore?.close();
  }
},120_000);

it('keeps native runtime eligibility read-only across source, custody, journal, and role denials',async()=>{
  await resetDatabase();
  const owner=id(),secondOwner=id(),duplicateOwner=id(),creativeOwner=id(),missingOwner=id(),unknownOwner=id(),capOwner=id(),grantOwner=id(),grantee=id(),incarnation=id();
  const chief='neutral-runtime-chief',duplicateAgent='neutral-runtime-duplicate',creative='neutral-runtime-creative',missing='neutral-runtime-missing',unknown='neutral-runtime-unknown',capChief='neutral-runtime-cap',delegated='neutral-runtime-grant';
  const selected=await seed(owner,[chief],incarnation);
  await seed(creativeOwner,[creative],incarnation,selected.org,{[creative]:'creative'});
  await seed(secondOwner,[],incarnation,selected.org);
  await seed(duplicateOwner,[duplicateAgent],incarnation,selected.org);
  await seed(missingOwner,[missing],incarnation,selected.org,{[missing]:null});
  await seed(unknownOwner,[unknown],incarnation,selected.org,{[unknown]:'unadapted-role'});
  await seed(capOwner,[capChief],incarnation,selected.org);
  await seed(grantOwner,[delegated],incarnation,selected.org);
  await seed(grantee,[],incarnation,selected.org);
  const members=[owner,secondOwner,duplicateOwner,creativeOwner,missingOwner,unknownOwner,capOwner,grantOwner,grantee];
  const root=mkdtempSync(join(realpathSync(tmpdir()),'lares-native-runtime-authority-'));chmodSync(root,0o700);roots.push(root);
  const directory=join(root,'financial'),db=await pool.connect();try{await prepareFinancialCustody(directory,db,journalOptions);}finally{db.release();}
  const journal=HostFinancialJournal.openExisting(directory,{...journalOptions,requirePrepared:true});journals.push(journal);
  await provisionBudgetAccounts(pool,journal,{installationCap:'100',memberIds:members});
  let grantId=id();
  await pool.query(`INSERT INTO resource_grants(id,resource_kind,resource_id,principal_member_id,permission,grantor_member_id,issued_access_revision,expires_at)
    SELECT $1,'agent',$2,$3,'use',owner_member_id,revision,clock_timestamp()+interval '1 hour' FROM agent_access WHERE agent_name=$2`,[grantId,delegated,grantee]);
  const chiefGrantId=id();
  await pool.query(`INSERT INTO resource_grants(id,resource_kind,resource_id,principal_member_id,permission,grantor_member_id,issued_access_revision,expires_at)
    SELECT $1,'agent',$2,$3,'use',owner_member_id,revision,clock_timestamp()+interval '1 hour' FROM agent_access WHERE agent_name=$2`,[chiefGrantId,chief,secondOwner]);
  const custodyPath=join(root,'native'),custody=createNativeTestCustody(custodyPath),fake=nativeFake(),provisioner=new BudgetNativeProvisioner(pool,journal,custody,fake.native,nativeTestTarget,policy);
  const entries=[{member:owner,agent:chief},{member:creativeOwner,agent:creative},{member:missingOwner,agent:missing},{member:unknownOwner,agent:unknown},{member:capOwner,agent:capChief},{member:grantee,agent:delegated},{member:duplicateOwner,agent:duplicateAgent}];
  const bindings=new Map<string,string>();
  const emptyAuthority=createNativeRuntimeAuthority({custody,journal,pool:pool as never,reviewedPolicy:policy,designatedOwnerId:owner,gatewayOrigin:nativeTestTarget.origin,endpointHash:nativeTestTarget.hash});
  await expect(emptyAuthority.current({agent:chief,incarnation,purposeAlias:'lares-brain'})).resolves.toMatchObject({state:'held'});
  expect(JSON.parse(readFileSync(join(custodyPath,'control.json'),'utf8')).state).toBe('open');
  const readerFor=async(member:string,agent:string,selectedJournal=journal)=>{
    const inventory=await custody.withGate(gate=>Promise.resolve(gate.inventory()));
    const operation=inventory.operations.find((row):row is NativeOperation=>row.kind==='operation'&&row.association.agent===agent);
    if(!operation)throw new Error('Test operation unavailable');
    return {authority:createNativeRuntimeAuthority({custody,journal:selectedJournal,pool:pool as never,reviewedPolicy:policy,designatedOwnerId:member,gatewayOrigin:nativeTestTarget.origin,endpointHash:nativeTestTarget.hash}),
      identity:{agent:operation.association.agent,incarnation:operation.association.incarnation,purposeAlias:operation.association.purposeAlias}};
  };
  try{
    for(const entry of entries){
      const binding=id();bindings.set(entry.agent,binding);
      await expect(provisioner.provision({bindingId:binding,credentialGeneration:'0',memberId:entry.member,agent:entry.agent,incarnation,purposeAlias:'lares-brain'})).resolves.toMatchObject({state:'bound-closed'});
    }
    const secondChiefBinding=id();
    await expect(provisioner.provision({bindingId:secondChiefBinding,credentialGeneration:'0',memberId:secondOwner,agent:chief,incarnation,purposeAlias:'lares-brain'})).resolves.toMatchObject({state:'bound-closed'});
    const chiefReader=await readerFor(owner,chief);
    await expect(chiefReader.authority.current(chiefReader.identity)).resolves.toEqual({state:'held',reason:'Native budget activation required'});
    expect(JSON.parse(readFileSync(join(custodyPath,'control.json'),'utf8')).state).toBe('open');
    const activator=new BudgetNativeActivator(pool,journal,custody,fake.native);
    await expect(activator.activate({bindingId:bindings.get(chief)!,credentialGeneration:'0'})).resolves.toMatchObject({state:'active'});
    await expect(chiefReader.authority.current(chiefReader.identity)).resolves.toEqual({state:'active'});
    for(const entry of entries.slice(1)){await expect(activator.activate({bindingId:bindings.get(entry.agent)!,credentialGeneration:'0'})).resolves.toMatchObject({state:'active'});}
    await expect(activator.activate({bindingId:secondChiefBinding,credentialGeneration:'0'})).resolves.toMatchObject({state:'active'});
    await expect(chiefReader.authority.current(chiefReader.identity)).resolves.toEqual({state:'active'});
    const duplicateReader=await readerFor(duplicateOwner,duplicateAgent);
    await expect(duplicateReader.authority.current(duplicateReader.identity)).resolves.toEqual({state:'active'});
    const duplicateBinding=bindings.get(duplicateAgent)!;
    const duplicateOperation=await custody.withGate(gate=>Promise.resolve(gate.inventory().operations.find((row):row is NativeOperation=>row.kind==='operation'&&row.bindingId===duplicateBinding)));
    expect(duplicateOperation).toBeDefined();
    await custody.withGate(gate=>{gate.prepareOperation({bindingId:id(),credentialGeneration:'0',userOwnershipId:duplicateOperation!.userOwnershipId,
      association:duplicateOperation!.association,reviewedPolicy:policy},`sk-${'x'.repeat(43)}`);return Promise.resolve();});
    await expect(duplicateReader.authority.current(duplicateReader.identity)).resolves.toMatchObject({state:'held'});
    expect(JSON.parse(readFileSync(join(custodyPath,'control.json'),'utf8')).state).toBe('open');
    const changedEndpointReader=createNativeRuntimeAuthority({custody,journal,pool:pool as never,reviewedPolicy:policy,designatedOwnerId:owner,
      gatewayOrigin:nativeTestTarget.origin,endpointHash:'b'.repeat(64)});
    await expect(changedEndpointReader.current(chiefReader.identity)).resolves.toMatchObject({state:'held'});
    for(const entry of entries.slice(1,4)){
      const reader=await readerFor(entry.member,entry.agent);
      await expect(reader.authority.current(reader.identity)).resolves.toEqual({state:'held',reason:'Native budget activation required'});
    }

    await pool.query("UPDATE agent_definitions SET duties='stale source' WHERE name=$1",[chief]);
    await expect(chiefReader.authority.current(chiefReader.identity)).resolves.toMatchObject({state:'held'});
    await pool.query("UPDATE agent_definitions SET duties='' WHERE name=$1",[chief]);
    await expect(chiefReader.authority.current(chiefReader.identity)).resolves.toEqual({state:'active'});

    await pool.query('UPDATE resource_grants SET revoked_at=clock_timestamp() WHERE id=$1',[grantId]);
    const delegatedReader=await readerFor(grantee,delegated);
    await expect(delegatedReader.authority.current(delegatedReader.identity)).resolves.toMatchObject({state:'held'});
    grantId=id();
    await pool.query(`INSERT INTO resource_grants(id,resource_kind,resource_id,principal_member_id,permission,grantor_member_id,issued_access_revision,expires_at)
      SELECT $1,'agent',$2,$3,'use',owner_member_id,revision,clock_timestamp()+interval '2 months' FROM agent_access WHERE agent_name=$2`,[grantId,delegated,grantee]);
    await expect(delegatedReader.authority.current(delegatedReader.identity)).resolves.toEqual({state:'active'});
    await pool.query('UPDATE resource_grants SET revoked_at=clock_timestamp() WHERE id=$1',[grantId]);
    grantId=id();
    await pool.query(`INSERT INTO resource_grants(id,resource_kind,resource_id,principal_member_id,permission,grantor_member_id,issued_access_revision,expires_at)
      SELECT $1,'agent',$2,$3,'use',owner_member_id,revision,clock_timestamp()+interval '5 seconds' FROM agent_access WHERE agent_name=$2`,[grantId,delegated,grantee]);
    const originalPoolConnectDescriptor=Object.getOwnPropertyDescriptor(pool,'connect');
    const originalConnect=pool.connect.bind(pool) as (...args:any[])=>any;
    type WrappedClient={client:any;queryDescriptor:PropertyDescriptor|undefined;releaseDescriptor:PropertyDescriptor|undefined;originalQuery:any;originalRelease:any;
      restore:()=>void;restoredAtRelease:boolean};
    const wrappedClients:WrappedClient[]=[];
    const restoreProperty=(client:any,key:'query'|'release',descriptor:PropertyDescriptor|undefined):void=>{
      if(descriptor)Object.defineProperty(client,key,descriptor);else delete client[key];
    };
    const installCommitDelay=(client:any)=>{
      const entry:WrappedClient={client,queryDescriptor:Object.getOwnPropertyDescriptor(client,'query'),releaseDescriptor:Object.getOwnPropertyDescriptor(client,'release'),
        originalQuery:client.query,originalRelease:client.release,restore:()=>{},restoredAtRelease:false};
      let restored=false;
      entry.restore=()=>{if(restored)return;restored=true;restoreProperty(client,'query',entry.queryDescriptor);restoreProperty(client,'release',entry.releaseDescriptor);};
      const wrappedQuery=function(...args:any[]){
        const sql=typeof args[0]==='string'?args[0]:args[0]?.text;
        const result=entry.originalQuery.apply(client,args);
        if(!/^COMMIT$/i.test(String(sql))||args.some(value=>typeof value==='function'))return result;
        return Promise.resolve(result).then(async acknowledged=>{
          commitsReached++;await entry.originalQuery.call(client,'SELECT pg_sleep(5.5)');
          expiredAtAcknowledgement=(await entry.originalQuery.call(client,'SELECT expires_at<=clock_timestamp() AS expired FROM resource_grants WHERE id=$1',[grantId])).rows[0]!.expired===true;
          return acknowledged;
        });
      };
      const wrappedRelease=function(...args:any[]){
        entry.restore();entry.restoredAtRelease=client.query===entry.originalQuery&&client.release===entry.originalRelease;
        return entry.originalRelease.apply(client,args);
      };
      Object.defineProperty(client,'query',{configurable:true,writable:true,value:wrappedQuery});
      Object.defineProperty(client,'release',{configurable:true,writable:true,value:wrappedRelease});
      wrappedClients.push(entry);return client;
    };
    let commitsReached=0;
    let expiredAtAcknowledgement=false;
    (pool as any).connect=(...args:any[])=>{
      const callbackIndex=args.findIndex(value=>typeof value==='function');
      if(callbackIndex>=0){const forwarded=[...args],callback=forwarded[callbackIndex];forwarded[callbackIndex]=(error:any,client:any,...rest:any[])=>callback(error,client?installCommitDelay(client):client,...rest);return originalConnect(...forwarded);}
      return Promise.resolve(originalConnect(...args)).then(installCommitDelay);
    };
    let expiryResult;
    try{expiryResult=await delegatedReader.authority.current(delegatedReader.identity);}finally{
      if(originalPoolConnectDescriptor)Object.defineProperty(pool,'connect',originalPoolConnectDescriptor);else delete (pool as any).connect;
      for(const entry of wrappedClients)entry.restore();
    }
    expect(commitsReached).toBe(1);
    expect(expiryResult).toMatchObject({state:'held'});
    expect(expiredAtAcknowledgement).toBe(true);
    expect(wrappedClients).toHaveLength(1);
    expect(wrappedClients[0]!.restoredAtRelease).toBe(true);
    expect(wrappedClients.every(entry=>entry.client.query===entry.originalQuery&&entry.client.release===entry.originalRelease)).toBe(true);
    const afterExpiryConnection=await pool.connect();
    try{await expect(afterExpiryConnection.query('SELECT 1 AS ok')).resolves.toMatchObject({rows:[{ok:1}]});}finally{afterExpiryConnection.release();}
    expect(JSON.parse(readFileSync(join(custodyPath,'control.json'),'utf8')).state).toBe('open');

    const capReader=await readerFor(capOwner,capChief);
    await expect(capReader.authority.current(capReader.identity)).resolves.toEqual({state:'active'});
    const policyUpdate=await pool.connect();try{await policyUpdate.query('UPDATE org_member_policy SET spend_cap_usd_month=24.99 WHERE user_id=$1',[capOwner]);}finally{policyUpdate.release();}
    await expect(capReader.authority.current(capReader.identity)).resolves.toMatchObject({state:'held'});
    expect(JSON.parse(readFileSync(join(custodyPath,'control.json'),'utf8')).state).toBe('open');
    await expect(chiefReader.authority.current(chiefReader.identity)).resolves.toEqual({state:'active'});

    let busyResult;
    await journal.operation('member-remove',async operationId=>{
      expect(journal.aborted(operationId,'not-started')).toBeDefined();
      busyResult=await chiefReader.authority.current(chiefReader.identity);
    });
    // Still held (never active), and told apart from a refusal: the ledger was only mid-write.
    expect(busyResult).toEqual({state:'held',reason:'Native budget activation required',detail:'ledger-busy'});
    await expect(chiefReader.authority.current(chiefReader.identity)).resolves.toEqual({state:'active'});

    const accountLookup=await pool.connect();let memberAccount:string;
    try{memberAccount=(await accountLookup.query("SELECT id FROM budget_accounts WHERE kind='member' AND live_member_id=$1",[owner])).rows[0]!.id;}finally{accountLookup.release();}
    const organisationWriter=await pool.connect(),monitor=await pool.connect();let restoreConnect:(()=>Promise<any>)|undefined;
    try{
      await organisationWriter.query('BEGIN');
      await organisationWriter.query("SELECT pg_advisory_xact_lock(hashtextextended('lares-console-source:' || $1,0))",[selected.org]);
      let readerPid:number|undefined;
      const connect=pool.connect.bind(pool);restoreConnect=connect;(pool as any).connect=async()=>{const client=await connect();await client.query("SET application_name='lares-runtime-authority-lock-reader'");readerPid=Number((await client.query('SELECT pg_backend_pid() AS pid')).rows[0]!.pid);return client;};
      const read=chiefReader.authority.current(chiefReader.identity);
      let waiting=false,activity:unknown[]=[];
      for(let attempt=0;attempt<100&&!waiting;attempt++){
        activity=(await monitor.query("SELECT pid,application_name,state,wait_event_type,wait_event,left(query,160) AS query FROM pg_stat_activity WHERE pid=$1",[readerPid??-1])).rows;
        waiting=activity.some((row:any)=>Number(row.pid)===readerPid&&row.application_name==='lares-runtime-authority-lock-reader'&&row.wait_event_type==='Lock');
        if(!waiting)await new Promise(resolve=>setTimeout(resolve,20));
      }
      expect(waiting,JSON.stringify(activity)).toBe(true);
      await organisationWriter.query("SET LOCAL lock_timeout='300ms'");
      await expect(organisationWriter.query('SELECT id FROM budget_accounts WHERE id=$1 FOR UPDATE',[memberAccount])).resolves.toMatchObject({rowCount:1});
      await organisationWriter.query('COMMIT');
      await expect(read).resolves.toEqual({state:'active'});
    }finally{if(restoreConnect)(pool as any).connect=restoreConnect;try{await organisationWriter.query('ROLLBACK');}catch{}organisationWriter.release();monitor.release();}

    await expect(chiefReader.authority.current(chiefReader.identity)).resolves.toEqual({state:'active'});
    await journal.drainForShutdown();
    await expect(chiefReader.authority.current(chiefReader.identity)).resolves.toMatchObject({state:'held'});

    // A journal's writer marker is part of its custody. Exercise each transition on
    // the original directory with a clean close/reopen instead of copying live state.
    journal.close();
    const closedJournal=HostFinancialJournal.openExisting(directory,{...journalOptions,requirePrepared:true});journals.push(closedJournal);
    const closedReader=await readerFor(owner,chief,closedJournal);
    await expect(closedReader.authority.current(closedReader.identity)).resolves.toEqual({state:'active'});
    closedJournal.close();
    await expect(closedReader.authority.current(closedReader.identity)).resolves.toMatchObject({state:'held'});

    const frozenJournal=HostFinancialJournal.openExisting(directory,{...journalOptions,requirePrepared:true});journals.push(frozenJournal);
    const frozenReader=await readerFor(owner,chief,frozenJournal);
    await expect(frozenReader.authority.current(frozenReader.identity)).resolves.toEqual({state:'active'});
    frozenJournal.freeze();
    await expect(frozenReader.authority.current(frozenReader.identity)).resolves.toMatchObject({state:'held'});

  }finally{custody.close();}
},60_000);

const coverage=(financial:Pool)=>financial.query(`SELECT a.kind,a.state,w.opening_cap::text AS cap,w.opening_liability::text AS opening,
    w.starts_at<=clock_timestamp() AND w.ends_at>clock_timestamp() AS covers_now
  FROM budget_accounts a JOIN budget_windows w ON w.id=a.active_window_id ORDER BY a.kind,a.id`).then(result=>result.rows);
const activeOwnerReader=async(fixture:Awaited<ReturnType<typeof startActiveOwnerFixture>>)=>{
  const reader=createNativeRuntimeAuthority({custody:fixture.custody,journal:fixture.journal,pool:fixture.financial as never,reviewedPolicy:policy,designatedOwnerId:fixture.owner,gatewayOrigin:nativeTestTarget.origin,endpointHash:nativeTestTarget.hash});
  return ()=>reader.current({agent:fixture.ownerAgent,incarnation:fixture.incarnation,purposeAlias:'lares-brain'});
};
const journalRecords=(root:string)=>readFileSync(join(root,'financial','journal.jsonl'),'utf8').trimEnd().split('\n').length;

it('keeps an installation running after the UTC month changes, and lets setup finish in the new month',async()=>{
  const fixture=await startActiveOwnerFixture('-1 month');
  const {financial,journal,custody,fake,owner,incarnation,org,operator,root}=fixture;
  const later=await addLaterAccount(fixture);
  await grantLaterAgentUse(fixture,later);
  const laterBinding=id();
  await expect(fixture.provisioner.provision({bindingId:laterBinding,credentialGeneration:'0',memberId:later.member,agent:later.agent,incarnation,purposeAlias:'lares-brain'})).resolves.toMatchObject({state:'bound-closed'});
  const current=await activeOwnerReader(fixture);
  await expect(current()).resolves.toEqual({state:'active'});
  const untouched=journalRecords(root);
  expect(await openBudgetMonth(financial,journal)).toEqual({opened:0,skipped:0,blocked:0,failed:0});
  expect(journalRecords(root)).toBe(untouched);

  await moveFinancialClock('0');
  await expect(current()).resolves.toMatchObject({state:'held'});
  expect((await coverage(financial)).every(row=>row.covers_now===false)).toBe(true);
  await expect(provisionBudgetAccounts(financial,journal,{installationCap:'100',memberIds:[later.member]})).rejects.toThrow();

  expect(await openBudgetMonth(financial,journal)).toEqual({opened:3,skipped:0,blocked:0,failed:0});
  expect(await coverage(financial)).toEqual(expect.arrayContaining([
    {kind:'installation',state:'open',cap:'100',opening:'0',covers_now:true},
    {kind:'member',state:'open',cap:'45',opening:'0',covers_now:true},
    {kind:'member',state:'closed',cap:'40',opening:'0',covers_now:true},
  ]));
  expect((await financial.query('SELECT count(*)::int AS n FROM budget_windows')).rows[0].n).toBe(6);
  expect((await financial.query(`SELECT count(*)::int AS n FROM budget_accounts a JOIN budget_windows w ON w.id=a.active_window_id WHERE w.policy_revision<>a.policy_generation`)).rows[0].n).toBe(0);
  await expect(current()).resolves.toEqual({state:'active'});

  const settled=journalRecords(root);
  expect(await openBudgetMonth(financial,journal)).toEqual({opened:0,skipped:0,blocked:0,failed:0});
  expect(journalRecords(root)).toBe(settled);
  await verifyFinancialContinuity(journal,financial as never);

  // Someone part way through setup across the change can finish it, and new people can join.
  await expect(new BudgetNativeActivator(financial,journal,custody,fake.native).activate({bindingId:laterBinding,credentialGeneration:'0'})).resolves.toMatchObject({state:'active'});
  await expect(current()).resolves.toEqual({state:'active'});
  const newcomer=id();await seed(newcomer,[],incarnation,org,{},operator,'member',owner);
  await setCapThroughRegisteredAction(owner,newcomer,fixture.sessionToken,'30');
  await expect(provisionBudgetAccounts(financial,journal,{installationCap:'100',memberIds:[newcomer]})).resolves.toMatchObject({accountsCreated:1,windowsCreated:1});
  await verifyFinancialContinuity(journal,financial as never);
},120_000);

it('opens the month by itself as the clock crosses it, and catches up after being down',async()=>{
  const fixture=await startActiveOwnerFixture('-1 month');
  const {financial,journal,operator}=fixture,logs:string[]=[];
  const current=await activeOwnerReader(fixture);
  // Put the financial clock four seconds before the end of the month the fixture opened in.
  const row=(await operator.query(`SELECT ((date_trunc('month',pg_catalog.clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')-pg_catalog.clock_timestamp()-interval '4 seconds')::text AS shift`)).rows[0];
  await moveFinancialClock(row.shift as string);
  const stop=startBudgetMonthOpening(financial,journal,line=>logs.push(line));
  try{
    await expect(current()).resolves.toEqual({state:'active'});
    expect(logs).toEqual([]);
    await vi.waitFor(async()=>expect((await coverage(financial)).filter(row=>row.covers_now).length).toBe(2),{timeout:15_000,interval:100});
    await vi.waitFor(()=>expect(logs).toContain('keeper: budget month opened for 2 accounts'),{timeout:5000,interval:50});
    await expect(current()).resolves.toEqual({state:'active'});
  }finally{await stop();}
  await verifyFinancialContinuity(journal,financial as never);
  // A keeper that was down across the next change catches up when it starts.
  await moveFinancialClock('1 month');
  expect((await coverage(financial)).some(row=>row.covers_now)).toBe(false);
  const restarted=startBudgetMonthOpening(financial,journal,line=>logs.push(line));
  try{await vi.waitFor(async()=>expect((await coverage(financial)).filter(row=>row.covers_now).length).toBe(2),{timeout:15_000,interval:100});}
  finally{await restarted();}
  expect((await financial.query('SELECT count(*)::int AS n FROM budget_windows')).rows[0].n).toBe(6);
  await verifyFinancialContinuity(journal,financial as never);
},120_000);

/** What a console save does to the rows the budget key is checked against: definition.save publishes the new
 * definition, and the keeper's saved() marks it waiting for Apply exactly when a part that needs a restart
 * changed (the same shared rule, restart-parts.ts). */
async function saveDefinition(operator:Pool,agent:string,edit:(definition:any)=>any,duties=''){
  const row=(await operator.query('SELECT d.definition,d.voice,r.applied_definition FROM agent_definitions d JOIN agent_resources r ON r.name=d.name WHERE d.name=$1',[agent])).rows[0]!;
  const definition=parseDefinition(definitionSchema.parse(edit(structuredClone(row.definition))));
  await operator.query('UPDATE agent_definitions SET definition=$2::jsonb,duties=$3,hash=$4 WHERE name=$1',[agent,JSON.stringify(definition),duties,hashOf({definition,dutiesMd:duties,voiceMd:row.voice})]);
  const pending=!restartPartsApplied(parseDefinition(definitionSchema.parse(row.applied_definition)),definition,{model:true});
  await operator.query('UPDATE agent_resources SET pending=$2 WHERE name=$1',[agent,pending]);
  return pending;
}
/** What Apply (definition.reconcile) records before it starts the agent: the saved definition is the applied one. */
async function applySaved(operator:Pool,agent:string){
  await operator.query('UPDATE agent_resources r SET applied_definition=d.definition,pending=false FROM agent_definitions d WHERE d.name=r.name AND r.name=$1',[agent]);
}

it('keeps a started agent on its key through an ordinary edit, and brings a door change in on Apply',async()=>{
  const fixture=await startActiveOwnerFixture(),read=await activeOwnerReader(fixture);
  await expect(read()).resolves.toEqual({state:'active'});
  const recorded=async()=>(await fixture.custody.withGate(gate=>Promise.resolve(gate.inventory().operations.find((row):row is NativeOperation=>row.kind==='operation'&&row.bindingId===fixture.ownerBinding))))!.association.definitionHash;
  const atStart=await recorded();
  // Description, instructions and schedules: live at once, no Apply, and the key still covers the agent.
  await expect(saveDefinition(fixture.operator,fixture.ownerAgent,d=>({...d,description:'Edited after the start'}),'New instructions after the start.')).resolves.toBe(false);
  await expect(read()).resolves.toEqual({state:'active'});
  const current=(await fixture.operator.query('SELECT hash FROM agent_definitions WHERE name=$1',[fixture.ownerAgent])).rows[0]!.hash;
  // The key store still holds the hash from when the key was made. It is kept, and no longer compared.
  expect(await recorded()).toBe(atStart);expect(current).not.toBe(atStart);
  // Switching a door on needs a restart: it waits for Apply, and until then the key does not cover the agent.
  await expect(saveDefinition(fixture.operator,fixture.ownerAgent,d=>({...d,doors:[{kind:'telegram',enabled:true,settings:{}}]}),'New instructions after the start.')).resolves.toBe(true);
  await expect(read()).resolves.toMatchObject({state:'held'});
  await applySaved(fixture.operator,fixture.ownerAgent);
  await expect(read()).resolves.toEqual({state:'active'});
  // A row whose recorded hash no longer matches its files is still refused.
  await fixture.operator.query("UPDATE agent_definitions SET duties='changed without a save' WHERE name=$1",[fixture.ownerAgent]);
  await expect(read()).resolves.toMatchObject({state:'held'});
},60_000);

it('lets budget checks that meet wait their turn on the real key store and ledger, instead of reading as no permission',async()=>{
  const fixture=await startActiveOwnerFixture();
  const authority=createNativeRuntimeAuthority({custody:fixture.custody,journal:fixture.journal,pool:fixture.financial as never,reviewedPolicy:policy,
    designatedOwnerId:fixture.owner,gatewayOrigin:nativeTestTarget.origin,endpointHash:nativeTestTarget.hash});
  const identity={agent:fixture.ownerAgent,incarnation:fixture.incarnation,purposeAlias:'lares-brain'};
  const wait={waitMs:10_000},active={state:'active'},held={state:'held',reason:'Native budget activation required'};
  const later=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
  // A page's status read and an Apply's start check at the same moment: each waits its turn and each passes.
  await expect(Promise.all([authority.current(identity,wait),authority.current(identity,wait),authority.current(identity,wait)])).resolves.toEqual([active,active,active]);

  // A model call holds the gate until its response headers, as the transport does.
  let headers!:()=>void;const awaitingHeaders=new Promise<void>(resolve=>headers=resolve);
  const dispatch=fixture.custody.withGate(async gate=>{gate.inventory();await awaitingHeaders;});
  // A check that asks for no wait is turned away as before, and reads as a plain hold.
  await expect(authority.current(identity)).resolves.toEqual(held);
  // An Apply's check waits, and passes once the headers are in.
  let settled=false;const apply=authority.current(identity,wait).finally(()=>{settled=true;});
  await later(100);expect(settled).toBe(false);
  headers();await dispatch;
  await expect(apply).resolves.toEqual(active);

  // A hold that outlasts the wait is busy: never active, never a plain hold, and the store stays open for the next check.
  let release!:()=>void;const longHold=new Promise<void>(resolve=>release=resolve);
  const holder=fixture.custody.withGate(async()=>{await longHold;});
  await expect(authority.current(identity,{waitMs:200})).resolves.toEqual({...held,detail:'key-store-busy'});
  release();await holder;
  await expect(authority.current(identity,wait)).resolves.toEqual(active);

  // The other way round: a model call that may wait gets the gate after a check that holds it.
  const check=authority.current(identity);
  await expect(fixture.custody.withGate(async gate=>gate.inventory().operations.length,{waitMs:10_000})).resolves.toBeGreaterThan(0);
  await expect(check).resolves.toEqual(active);

  // The spending ledger mid-write: a check whose wait runs out says the ledger was busy; one that may wait passes after it.
  let finish!:()=>void;const writing=new Promise<void>(resolve=>finish=resolve);
  const ledger=fixture.journal.operation('member-remove',async operationId=>{expect(fixture.journal.aborted(operationId,'not-started')).toBeDefined();await writing;});
  await expect(authority.current(identity,{waitMs:200})).resolves.toEqual({...held,detail:'ledger-busy'});
  settled=false;const afterLedger=authority.current(identity,wait).finally(()=>{settled=true;});
  await later(150);expect(settled).toBe(false);
  finish();await ledger;
  await expect(afterLedger).resolves.toEqual(active);
  expect(JSON.parse(readFileSync(join(fixture.root,'native','control.json'),'utf8')).state).toBe('open');
},120_000);

it('lets a started agent change its model name only to one the owner holds a key for',async()=>{
  const fixture=await startActiveOwnerFixture(),writer=id();
  await extraProvisioner(fixture,'lares-writer').provision(extraRequest(fixture,writer,'lares-writer'));
  await extraActivator(fixture).activate({bindingId:writer,credentialGeneration:'0'});
  const authority=(alias:string)=>createNativeRuntimeAuthority({custody:fixture.custody,journal:fixture.journal,pool:fixture.financial as never,reviewedPolicy:nativeTestPolicyFor(alias),
    designatedOwnerId:fixture.owner,gatewayOrigin:nativeTestTarget.origin,endpointHash:nativeTestTarget.hash});
  const identity=(purposeAlias:string)=>({agent:fixture.ownerAgent,incarnation:fixture.incarnation,purposeAlias});
  // Before the change, the key for the other name already stands on the agent's own key: this is what the
  // keeper asks before it lets the save through (lifecycle refuseModelWithoutKey).
  await expect(authority('lares-writer').current(identity('lares-writer'))).resolves.toEqual({state:'active'});
  await expect(authority('lares-gate').current(identity('lares-gate'))).resolves.toEqual({state:'held',reason:'Native budget activation required',detail:'no-matching-key'});
  // A model change waits for Apply; after it the agent runs on the key for its new model name.
  await expect(saveDefinition(fixture.operator,fixture.ownerAgent,d=>({...d,model:'lares-writer'}))).resolves.toBe(true);
  await expect(authority('lares-writer').current(identity('lares-writer'))).resolves.toMatchObject({state:'held'});
  await applySaved(fixture.operator,fixture.ownerAgent);
  await expect(authority('lares-writer').current(identity('lares-writer'))).resolves.toEqual({state:'active'});
  // A name nobody made a key for stays held, and says that no key matches.
  await saveDefinition(fixture.operator,fixture.ownerAgent,d=>({...d,model:'lares-gate'}));await applySaved(fixture.operator,fixture.ownerAgent);
  await expect(authority('lares-gate').current(identity('lares-gate'))).resolves.toEqual({state:'held',reason:'Native budget activation required',detail:'no-matching-key'});
},60_000);

it('makes the first key after an edit saved between create and the first start',async()=>{
  // The fixture's own provisioning and activation expectations are the proof: before this change the edit made key creation refuse.
  const fixture=await startActiveOwnerFixture(undefined,async(operator,agent)=>{
    await expect(saveDefinition(operator,agent,d=>({...d,description:'Edited before the first start'}),'Instructions written before the first start.')).resolves.toBe(false);
  });
  await expect((await activeOwnerReader(fixture))()).resolves.toEqual({state:'active'});
},60_000);

// One person, several agents, one monthly limit. A person whose account is already open gets a main key for each
// further agent; switching it on opens nothing new, so every agent of theirs spends from the same account and month.
const ownerProvisioner=(fixture:OwnerFixture,native=fixture.fake.native,custody=fixture.custody)=>
  new BudgetNativeProvisioner(fixture.financial,fixture.journal,custody,native,nativeTestTarget,policy,{designatedOwnerId:fixture.owner});
const ownerActivator=(fixture:OwnerFixture,custody=fixture.custody)=>
  new BudgetNativeActivator(fixture.financial,fixture.journal,custody,fixture.fake.native,{designatedOwnerId:fixture.owner});
const mainRequest=(fixture:OwnerFixture,bindingId:string,agent:string,memberId=fixture.owner)=>extraRequest(fixture,bindingId,'lares-brain',memberId,agent);
/** Every account and window row, every column: what a further agent's key must leave exactly as it was. */
const financialRows=async(fixture:OwnerFixture)=>({
  accounts:(await fixture.financial.query('SELECT * FROM budget_accounts ORDER BY id')).rows,
  windows:(await fixture.financial.query('SELECT * FROM budget_windows ORDER BY id')).rows,
});
const keyPhases=(fixture:OwnerFixture,custody=fixture.custody)=>custody.withGate(gate=>Promise.resolve(gate.inventory().operations
  .filter((row):row is NativeOperation=>row.kind==='operation').map(row=>({agent:row.association.agent,phase:row.phase})).sort((a,b)=>a.agent.localeCompare(b.agent))));
const runtimeState=(fixture:OwnerFixture,agent:string,custody=fixture.custody)=>
  createNativeRuntimeAuthority({custody,journal:fixture.journal,pool:fixture.financial as never,reviewedPolicy:policy,designatedOwnerId:fixture.owner,
    gatewayOrigin:nativeTestTarget.origin,endpointHash:nativeTestTarget.hash}).current({agent,incarnation:fixture.incarnation,purposeAlias:'lares-brain'});
/** Moves an account to a state through the money journal, as the keeper's own writers do, so the ledger stays continuous. */
const journaledAccountState=(fixture:OwnerFixture,accountId:string,state:string,reason:string)=>new JournalBudgetFinancialWriter(fixture.journal).run('provision',boundary=>
  consoleSourceTransaction(fixture.financial as unknown as SourcePool,async db=>{
    await db.query('UPDATE budget_accounts SET state=$2,reason=$3 WHERE id=$1',[accountId,state,reason]);noteBudgetFinancialChange(db,'budget_accounts',accountId);
  },boundary));
/** The exact words the keeper action gives back for each refusal: nothing about other people or keys. */
const PROVISION_REFUSED=/^Native budget provisioning refused; reconciliation may be required$/,ACTIVATION_REFUSED=/^Native budget activation refused; reconciliation may be required$/;
const keyStoreOpen=(custody:BudgetNativeCustodyStore)=>expect(custody.withGate(async()=>'open')).resolves.toBe('open');
const nativeUsers=(fixture:OwnerFixture)=>fixture.custody.withGate(gate=>Promise.resolve(gate.inventory().users.filter(row=>row.kind==='user').length));
async function laterMemberWithTwoAgents(fixture:OwnerFixture){
  const later=await addLaterAccount(fixture,'neutral-native-later-a');await grantLaterAgentUse(fixture,later);
  const second={member:later.member,agent:'neutral-native-later-b'};
  await seedAgent(fixture.operator,second.agent,fixture.incarnation,fixture.owner,fixture.org);await grantLaterAgentUse(fixture,second);
  return {later,second};
}

it('gives the owner a main key for a second agent on the account the first one opened, and opens nothing new for it',async()=>{
  const fixture=await startActiveOwnerFixture(),second='neutral-native-owner-second',binding=id();
  await seedAgent(fixture.operator,second,fixture.incarnation,fixture.owner,fixture.org);
  const before=await financialRows(fixture);
  await expect(ownerProvisioner(fixture).provision(mainRequest(fixture,binding,second))).resolves.toEqual({state:'bound-closed',bindingId:binding,credentialGeneration:'0'});
  expect(await financialRows(fixture)).toEqual(before);
  await expect(keyPhases(fixture)).resolves.toEqual([{agent:fixture.ownerAgent,phase:'active'},{agent:second,phase:'bound-closed'}]);
  await expect(ownerActivator(fixture).activate({bindingId:binding,credentialGeneration:'0'})).resolves.toEqual({state:'active',bindingId:binding,credentialGeneration:'0'});
  // Same account, same month, same limit: not one account or window value moved.
  expect(await financialRows(fixture)).toEqual(before);
  await expect(keyPhases(fixture)).resolves.toEqual([{agent:fixture.ownerAgent,phase:'active'},{agent:second,phase:'active'}]);
  const bindings=(await fixture.financial.query("SELECT agent,member_account_id,purpose_alias,state FROM budget_gateway_bindings WHERE live_member_id=$1 ORDER BY agent",[fixture.owner])).rows;
  expect(bindings).toEqual([{agent:fixture.ownerAgent,member_account_id:fixture.ownerAccountId,purpose_alias:'lares-brain',state:'active'},
    {agent:second,member_account_id:fixture.ownerAccountId,purpose_alias:'lares-brain',state:'active'}]);
  // One person is one native user with two keys, both switched on.
  await expect(nativeUsers(fixture)).resolves.toBe(1);
  expect(fixture.fake.calls.key).toBe(2);expect(fixture.fake.activationCalls).toEqual({unblock:2,unblockedRead:2});
  await expect(runtimeState(fixture,fixture.ownerAgent)).resolves.toEqual({state:'active'});
  await expect(runtimeState(fixture,second)).resolves.toEqual({state:'active'});
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
  // Each agent is judged on its own: a row whose files no longer match its recorded hash holds only that agent.
  await fixture.operator.query("UPDATE agent_definitions SET duties='changed after the key was made' WHERE name=$1",[second]);
  await expect(runtimeState(fixture,second)).resolves.toMatchObject({state:'held'});
  await expect(runtimeState(fixture,fixture.ownerAgent)).resolves.toEqual({state:'active'});
  await fixture.operator.query("UPDATE agent_definitions SET duties='' WHERE name=$1",[second]);
  await expect(runtimeState(fixture,second)).resolves.toEqual({state:'active'});
  // The second agent's main key is made once only.
  await expect(ownerProvisioner(fixture).provision(mainRequest(fixture,id(),second))).rejects.toThrow('Native budget provisioning refused');
  expect(fixture.fake.calls.key).toBe(2);
},60_000);

it('gives a later member a main key for a second agent on the one account their first agent opened',async()=>{
  const fixture=await startActiveOwnerFixture(),{later,second}=await laterMemberWithTwoAgents(fixture),first=id(),next=id();
  await expect(ownerProvisioner(fixture).provision(mainRequest(fixture,first,later.agent,later.member))).resolves.toMatchObject({state:'bound-closed'});
  await expect(ownerActivator(fixture).activate({bindingId:first,credentialGeneration:'0'})).resolves.toMatchObject({state:'active'});
  expect((await fixture.financial.query('SELECT state,reason FROM budget_accounts WHERE id=$1',[later.accountId])).rows[0]).toEqual({state:'open',reason:'approved'});
  const before=await financialRows(fixture);
  await expect(ownerProvisioner(fixture).provision(mainRequest(fixture,next,second.agent,later.member))).resolves.toMatchObject({state:'bound-closed'});
  await expect(ownerActivator(fixture).activate({bindingId:next,credentialGeneration:'0'})).resolves.toMatchObject({state:'active'});
  expect(await financialRows(fixture)).toEqual(before);
  expect((await fixture.financial.query("SELECT count(DISTINCT member_account_id)::int AS accounts,count(*)::int AS keys FROM budget_gateway_bindings WHERE live_member_id=$1",[later.member])).rows[0]).toEqual({accounts:1,keys:2});
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},60_000);

it('refuses a further agent key, and changes nothing, when the agent or the account is not exactly ready',async()=>{
  const fixture=await startActiveOwnerFixture(),{later,second}=await laterMemberWithTwoAgents(fixture),first=id();
  await ownerProvisioner(fixture).provision(mainRequest(fixture,first,later.agent,later.member));
  await ownerActivator(fixture).activate({bindingId:first,credentialGeneration:'0'});
  const ungranted='neutral-native-ungranted';await seedAgent(fixture.operator,ungranted,fixture.incarnation,fixture.owner,fixture.org);
  const refusedWithoutChange=async(request:ReturnType<typeof mainRequest>)=>{
    const rows=await financialRows(fixture),bindings=(await fixture.financial.query('SELECT * FROM budget_gateway_bindings ORDER BY id')).rows,
      phasesBefore=await keyPhases(fixture),keys=fixture.fake.calls.key,unblocks=fixture.fake.activationCalls.unblock;
    await expect(ownerProvisioner(fixture).provision(request)).rejects.toThrow(PROVISION_REFUSED);
    expect(await financialRows(fixture)).toEqual(rows);
    expect((await fixture.financial.query('SELECT * FROM budget_gateway_bindings ORDER BY id')).rows).toEqual(bindings);
    await expect(keyPhases(fixture)).resolves.toEqual(phasesBefore);
    expect(fixture.fake.calls.key).toBe(keys);expect(fixture.fake.activationCalls.unblock).toBe(unblocks);
  };
  // No use grant for the agent.
  await refusedWithoutChange(mainRequest(fixture,id(),ungranted,later.member));
  // The agent is waiting for a change, or not ready.
  await fixture.operator.query('UPDATE agent_resources SET pending=true WHERE name=$1',[second.agent]);
  await refusedWithoutChange(mainRequest(fixture,id(),second.agent,later.member));
  await fixture.operator.query("UPDATE agent_resources SET pending=false,state='provisioning' WHERE name=$1",[second.agent]);
  await refusedWithoutChange(mainRequest(fixture,id(),second.agent,later.member));
  await fixture.operator.query("UPDATE agent_resources SET state='ready' WHERE name=$1",[second.agent]);
  // A second main key for the agent that already has one.
  await refusedWithoutChange(mainRequest(fixture,id(),later.agent,later.member));
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
  // A key made while the account is open is not switched on once the account is frozen, and no other is made.
  const made=id(),third={member:later.member,agent:'neutral-native-later-c'};
  await seedAgent(fixture.operator,third.agent,fixture.incarnation,fixture.owner,fixture.org);await grantLaterAgentUse(fixture,third);
  await expect(ownerProvisioner(fixture).provision(mainRequest(fixture,made,second.agent,later.member))).resolves.toMatchObject({state:'bound-closed'});
  const switchOnRefused=async()=>{
    const rows=await financialRows(fixture),unblocks=fixture.fake.activationCalls.unblock;
    await expect(ownerActivator(fixture).activate({bindingId:made,credentialGeneration:'0'})).rejects.toThrow(ACTIVATION_REFUSED);
    expect(await financialRows(fixture)).toEqual(rows);expect(fixture.fake.activationCalls.unblock).toBe(unblocks);
    await expect(keyPhases(fixture)).resolves.toContainEqual({agent:second.agent,phase:'bound-closed'});
    await keyStoreOpen(fixture.custody);
  };
  // Something about the agent changes after its key was made: the key is not switched on.
  await fixture.operator.query('UPDATE agent_resources SET pending=true WHERE name=$1',[second.agent]);await switchOnRefused();
  await fixture.operator.query("UPDATE agent_resources SET pending=false,state='provisioning' WHERE name=$1",[second.agent]);await switchOnRefused();
  await fixture.operator.query("UPDATE agent_resources SET state='ready' WHERE name=$1",[second.agent]);
  const revision=(await fixture.operator.query('SELECT revision FROM agent_access WHERE agent_name=$1',[second.agent])).rows[0]!.revision;
  await new PgGrantStore(fixture.operator).updateAgentAccess(fixture.owner,{agentName:second.agent,expectedRevision:Number(revision),grants:[]});
  await switchOnRefused();
  await grantLaterAgentUse(fixture,second);
  await journaledAccountState(fixture,later.accountId,'frozen','recovery_mismatch');
  await refusedWithoutChange(mainRequest(fixture,id(),third.agent,later.member));
  await switchOnRefused();
  // The installation is stopped while the person's own account is open.
  await journaledAccountState(fixture,later.accountId,'open','approved');
  await journaledAccountState(fixture,fixture.installationId,'frozen','recovery_mismatch');
  await refusedWithoutChange(mainRequest(fixture,id(),third.agent,later.member));
  await switchOnRefused();
  await journaledAccountState(fixture,fixture.installationId,'open','approved');
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
  // The owner removes the member: the account is retired and no further key is made or switched on.
  resetActions();registerMemberRemovalAction({pool:fixture.financial,journal:fixture.journal,designatedOwnerId:fixture.owner,nativeCustody:fixture.custody});
  await expect(runAction('member.remove',{sessionToken:fixture.sessionToken,targetMemberId:later.member},{actor:'native test owner',audit:async()=>{}}))
    // Both of the member's keys, one per agent, are taken out of use together.
    .resolves.toEqual({removed:true,nativeCleanup:{status:'pending',remaining:2}});
  expect((await fixture.financial.query('SELECT state FROM budget_accounts WHERE id=$1',[later.accountId])).rows[0]).toEqual({state:'retired'});
  await refusedWithoutChange(mainRequest(fixture,id(),third.agent,later.member));
  const rows=await financialRows(fixture),unblocks=fixture.fake.activationCalls.unblock;
  await expect(ownerActivator(fixture).activate({bindingId:made,credentialGeneration:'0'})).rejects.toThrow('Native budget activation refused');
  expect(await financialRows(fixture)).toEqual(rows);expect(fixture.fake.activationCalls.unblock).toBe(unblocks);
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},90_000);

it('never makes a key the person could not switch on: ten keys is the ceiling, and the tenth still switches on',async()=>{
  const fixture=await startActiveOwnerFixture(),made:string[]=[];
  for(let index=1;index<10;index++){
    const agent=`neutral-native-many-${index}`,binding=id();made.push(binding);
    await seedAgent(fixture.operator,agent,fixture.incarnation,fixture.owner,fixture.org);
    await expect(ownerProvisioner(fixture).provision(mainRequest(fixture,binding,agent))).resolves.toMatchObject({state:'bound-closed'});
  }
  expect(fixture.fake.calls.key).toBe(10);
  const eleventh='neutral-native-many-10';await seedAgent(fixture.operator,eleventh,fixture.incarnation,fixture.owner,fixture.org);
  const rows=await financialRows(fixture),phasesBefore=await keyPhases(fixture);
  await expect(ownerProvisioner(fixture).provision(mainRequest(fixture,id(),eleventh))).rejects.toThrow(PROVISION_REFUSED);
  // The same ceiling holds for the owner's extra key (another model name) on an agent that has room for one: refused
  // cleanly up front, where before it reached the gateway's key list and stopped the whole key store.
  await expect(extraProvisioner(fixture,'lares-writer').provision(extraRequest(fixture,id(),'lares-writer'))).rejects.toThrow(PROVISION_REFUSED);
  // Refused before anything was made or recorded, and the key store stays open.
  expect(fixture.fake.calls.key).toBe(10);
  await expect(keyPhases(fixture)).resolves.toEqual(phasesBefore);
  expect(await financialRows(fixture)).toEqual(rows);
  await expect(fixture.custody.withGate(async()=>'open')).resolves.toBe('open');
  // Each of the ten keys that were made can still be switched on.
  for(const binding of made)await expect(ownerActivator(fixture).activate({bindingId:binding,credentialGeneration:'0'})).resolves.toMatchObject({state:'active'});
  expect(await financialRows(fixture)).toEqual(rows);
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},120_000);

it('makes and switches on no further key for a person while one of their agent keys is uncertain',async()=>{
  const fixture=await startActiveOwnerFixture(),second='neutral-native-uncertain',third='neutral-native-after-uncertain',binding=id();
  await seedAgent(fixture.operator,second,fixture.incarnation,fixture.owner,fixture.org);await seedAgent(fixture.operator,third,fixture.incarnation,fixture.owner,fixture.org);
  const bindingsBefore=(await fixture.financial.query('SELECT * FROM budget_gateway_bindings ORDER BY id')).rows,rows=await financialRows(fixture);
  // The gateway cannot confirm the second agent's new key, as after a restart part way through: it is recorded as uncertain.
  const unconfirmed={...fixture.fake.native,lookupKey:async()=>({kind:'mismatch' as const})} as unknown as BudgetNativeCredentialClient;
  await expect(ownerProvisioner(fixture,unconfirmed).provision(mainRequest(fixture,binding,second))).rejects.toThrow('Native budget provisioning refused');
  await expect(fixture.custody.withGate(async()=>undefined)).rejects.toThrow();
  fixture.custody.close();
  const directory=join(fixture.root,'native');
  BudgetNativeCustodyStore.closeUncertainForOwner(directory,{ownershipUid:testJournalUid,ownershipGid:process.getgid!(),lock});
  const reopened=openNativeTestCustody(directory);fixtureCustodies.push(reopened);
  // Once the owner lifts the stop, the first agent runs again. The uncertain key is never switched on or used,
  // and no further key is made for this person until it is settled.
  await expect(runtimeState(fixture,fixture.ownerAgent,reopened)).resolves.toEqual({state:'active'});
  await expect(runtimeState(fixture,second,reopened)).resolves.toMatchObject({state:'held'});
  const keys=fixture.fake.calls.key,unblocks=fixture.fake.activationCalls.unblock;
  await expect(ownerActivator(fixture,reopened).activate({bindingId:binding,credentialGeneration:'0'})).rejects.toThrow('Native budget activation refused');
  await expect(ownerProvisioner(fixture,fixture.fake.native,reopened).provision(mainRequest(fixture,id(),third))).rejects.toThrow('Native budget provisioning refused');
  expect(fixture.fake.calls.key).toBe(keys);expect(fixture.fake.activationCalls.unblock).toBe(unblocks);
  await expect(keyPhases(fixture,reopened)).resolves.toEqual([{agent:fixture.ownerAgent,phase:'active'},{agent:second,phase:'uncertain'}]);
  expect((await fixture.financial.query('SELECT * FROM budget_gateway_bindings ORDER BY id')).rows).toEqual(bindingsBefore);
  expect(await financialRows(fixture)).toEqual(rows);
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},60_000);

it('takes two further agents of one person one at a time: the second caller waits its turn, and nothing is made twice',async()=>{
  const fixture=await startActiveOwnerFixture(),agents=['neutral-native-together-b','neutral-native-together-c'],bindings=[id(),id()];
  for(const agent of agents)await seedAgent(fixture.operator,agent,fixture.incarnation,fixture.owner,fixture.org);
  const rows=await financialRows(fixture);
  const settle=async(work:(index:number)=>Promise<unknown>)=>{
    // The key store lets one caller in at a time. The second waits in line, reading and making nothing, until the
    // first is done; this does not show two callers overlapping inside the work.
    const results=await Promise.allSettled([work(0),work(1)]);
    expect(results.map(result=>result.status)).toEqual(['fulfilled','fulfilled']);
    await keyStoreOpen(fixture.custody);
  };
  await settle(index=>ownerProvisioner(fixture).provision(mainRequest(fixture,bindings[index]!,agents[index]!)));
  await expect(keyPhases(fixture)).resolves.toEqual([{agent:fixture.ownerAgent,phase:'active'},{agent:agents[0],phase:'bound-closed'},{agent:agents[1],phase:'bound-closed'}]);
  await settle(index=>ownerActivator(fixture).activate({bindingId:bindings[index]!,credentialGeneration:'0'}));
  await expect(keyPhases(fixture)).resolves.toEqual([{agent:fixture.ownerAgent,phase:'active'},{agent:agents[0],phase:'active'},{agent:agents[1],phase:'active'}]);
  // Never a second opening of the account, never a key made twice or left half-made.
  expect(await financialRows(fixture)).toEqual(rows);
  expect(fixture.fake.calls.key).toBe(3);
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},60_000);

it('refuses a further agent key until the new month has opened, and the same call works after it opens',async()=>{
  const fixture=await startActiveOwnerFixture('-1 month'),second='neutral-native-month-b',third='neutral-native-month-c',early=id(),late=id();
  await seedAgent(fixture.operator,second,fixture.incarnation,fixture.owner,fixture.org);await seedAgent(fixture.operator,third,fixture.incarnation,fixture.owner,fixture.org);
  await expect(ownerProvisioner(fixture).provision(mainRequest(fixture,early,second))).resolves.toMatchObject({state:'bound-closed'});
  await moveFinancialClock('0');
  const rows=await financialRows(fixture),keys=fixture.fake.calls.key,unblocks=fixture.fake.activationCalls.unblock;
  await expect(ownerProvisioner(fixture).provision(mainRequest(fixture,late,third))).rejects.toThrow('Native budget provisioning refused');
  await expect(ownerActivator(fixture).activate({bindingId:early,credentialGeneration:'0'})).rejects.toThrow('Native budget activation refused');
  expect(await financialRows(fixture)).toEqual(rows);expect(fixture.fake.calls.key).toBe(keys);expect(fixture.fake.activationCalls.unblock).toBe(unblocks);
  expect(await openBudgetMonth(fixture.financial,fixture.journal)).toMatchObject({opened:2,failed:0});
  const opened=await financialRows(fixture);
  await expect(ownerActivator(fixture).activate({bindingId:early,credentialGeneration:'0'})).resolves.toMatchObject({state:'active'});
  await expect(ownerProvisioner(fixture).provision(mainRequest(fixture,late,third))).resolves.toMatchObject({state:'bound-closed'});
  await expect(ownerActivator(fixture).activate({bindingId:late,credentialGeneration:'0'})).resolves.toMatchObject({state:'active'});
  expect(await financialRows(fixture)).toEqual(opened);
  for(const agent of [fixture.ownerAgent,second,third])await expect(runtimeState(fixture,agent)).resolves.toEqual({state:'active'});
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},120_000);

it('refuses a further agent key, freezing nothing, when the ledger says the account is open but the key store shows no key of that person switched on',async()=>{
  const fixture=await startActiveOwnerFixture(),later=await addLaterAccount(fixture),made=id();await grantLaterAgentUse(fixture,later);
  // The member's first key is made while the account is closed, as usual, and is not switched on.
  await expect(ownerProvisioner(fixture).provision(mainRequest(fixture,made,later.agent,later.member))).resolves.toMatchObject({state:'bound-closed'});
  // The ledger then shows the account open although no key of this person was ever switched on: the two disagree.
  await journaledAccountState(fixture,later.accountId,'open','approved');
  const second={member:later.member,agent:'neutral-native-later-b'};
  await seedAgent(fixture.operator,second.agent,fixture.incarnation,fixture.owner,fixture.org);await grantLaterAgentUse(fixture,second);
  const rows=await financialRows(fixture),bindings=(await fixture.financial.query('SELECT * FROM budget_gateway_bindings ORDER BY id')).rows,
    phasesBefore=await keyPhases(fixture),keys=fixture.fake.calls.key,unblocks=fixture.fake.activationCalls.unblock;
  // Switching the made key on would join an account nobody opened, and making a key for the second agent would stand on nothing.
  await expect(ownerActivator(fixture).activate({bindingId:made,credentialGeneration:'0'})).rejects.toThrow(ACTIVATION_REFUSED);
  await expect(ownerProvisioner(fixture).provision(mainRequest(fixture,id(),second.agent,later.member))).rejects.toThrow(PROVISION_REFUSED);
  expect(fixture.fake.calls.key).toBe(keys);expect(fixture.fake.activationCalls.unblock).toBe(unblocks);
  expect(await financialRows(fixture)).toEqual(rows);
  expect((await fixture.financial.query('SELECT * FROM budget_gateway_bindings ORDER BY id')).rows).toEqual(bindings);
  await expect(keyPhases(fixture)).resolves.toEqual(phasesBefore);
  await keyStoreOpen(fixture.custody);
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},60_000);

// Making and switching on a key wait their turn at the key store for a bounded time. A wait that runs out, or a turn
// that comes too late to finish inside the call's deadline, gives the keeper's busy answer having changed nothing; a
// closed or frozen store keeps the ordinary refusal.
/** Everything a busy answer must leave exactly as it was: gateway calls, the key store's records and stop state, the
 * money journal, and every binding, account and window row. Read only while nobody holds the key store. */
const untouched=async(fixture:OwnerFixture)=>({calls:{...fixture.fake.calls},activation:{...fixture.fake.activationCalls},phases:await keyPhases(fixture),
  store:readFileSync(join(fixture.root,'native','snapshot.json'),'utf8'),control:JSON.parse(readFileSync(join(fixture.root,'native','control.json'),'utf8')).state,
  journal:journalRecords(fixture.root),bindings:(await fixture.financial.query('SELECT * FROM budget_gateway_bindings ORDER BY id')).rows,rows:await financialRows(fixture)});
/** Takes the key store as a long model call does, until released. */
const holdKeyStore=(fixture:OwnerFixture)=>{
  let release!:()=>void;const held=new Promise<void>(resolve=>release=resolve);
  const holder=fixture.custody.withGate(async()=>{await held;});
  return async()=>{release();await holder;};
};
const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const busyAnswer=async(attempt:Promise<unknown>,sentence:string)=>{
  const error=await attempt.then(()=>undefined,(value:unknown)=>value);
  expect(error).toBeInstanceOf(KeeperRefusedError);expect((error as Error).message).toBe(sentence);
};
const laterProvisioner=(fixture:OwnerFixture,gateWaitMs?:number)=>new BudgetNativeProvisioner(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,nativeTestTarget,policy,
  {designatedOwnerId:fixture.owner,...(gateWaitMs===undefined?{}:{gateWaitMs})});
const laterActivator=(fixture:OwnerFixture,gateWaitMs?:number)=>new BudgetNativeActivator(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,
  {designatedOwnerId:fixture.owner,...(gateWaitMs===undefined?{}:{gateWaitMs})});

it('makes and switches on a person\'s first key once a busy key store frees within the wait, and says busy, changing nothing, when it stays busy',async()=>{
  const fixture=await startActiveOwnerFixture(),later=await addLaterAccount(fixture);await grantLaterAgentUse(fixture,later);
  const binding=id(),request=mainRequest(fixture,binding,later.agent,later.member);
  const before=await untouched(fixture);
  // Held past the wait: the busy answer, and the key store open for the next caller.
  let release=holdKeyStore(fixture);
  await busyAnswer(laterProvisioner(fixture,200).provision(request),NATIVE_KEY_STORE_BUSY_NOT_MADE);
  await release();
  expect(await untouched(fixture)).toEqual(before);
  // Held for a moment: the call waits its turn, then makes the key, once, under the same binding id.
  release=holdKeyStore(fixture);let settled=false;
  const making=laterProvisioner(fixture).provision(request).finally(()=>{settled=true;});
  await pause(300);expect(settled).toBe(false);
  await release();
  await expect(making).resolves.toEqual({state:'bound-closed',bindingId:binding,credentialGeneration:'0'});
  expect(fixture.fake.calls.key).toBe(before.calls.key+1);

  // Switching it on, the same two ways. A busy answer leaves the key made and blocked, the account closed.
  const made=await untouched(fixture);
  expect(made.phases).toContainEqual({agent:later.agent,phase:'bound-closed'});
  release=holdKeyStore(fixture);
  await busyAnswer(laterActivator(fixture,200).activate({bindingId:binding,credentialGeneration:'0'}),NATIVE_KEY_STORE_BUSY_NOT_SWITCHED_ON);
  await release();
  expect(await untouched(fixture)).toEqual(made);
  expect((await fixture.financial.query('SELECT state FROM budget_accounts WHERE id=$1',[later.accountId])).rows[0]).toEqual({state:'closed'});
  release=holdKeyStore(fixture);settled=false;
  const switching=laterActivator(fixture).activate({bindingId:binding,credentialGeneration:'0'}).finally(()=>{settled=true;});
  await pause(300);expect(settled).toBe(false);
  await release();
  await expect(switching).resolves.toEqual({state:'active',bindingId:binding,credentialGeneration:'0'});
  expect(fixture.fake.activationCalls.unblock).toBe(made.activation.unblock+1);
  await expect(keyPhases(fixture)).resolves.toContainEqual({agent:later.agent,phase:'active'});
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},120_000);

it('gives back a turn at the key store that came too late to finish in time, as busy, changing nothing',async()=>{
  const fixture=await startActiveOwnerFixture(),second='neutral-native-late-turn',binding=id();
  await seedAgent(fixture.operator,second,fixture.incarnation,fixture.owner,fixture.org);
  const now=Date.now.bind(Date),before=await untouched(fixture);
  const lateTurn=async(attempt:()=>Promise<unknown>,sentence:string)=>{
    const release=holdKeyStore(fixture),pending=attempt();
    await pause(100);
    // The gate comes back 15 of the call's 20 seconds in: too little left to finish, so nothing is started.
    const clock=vi.spyOn(Date,'now').mockImplementation(()=>now()+15_000);
    try{await release();await busyAnswer(pending,sentence);}finally{clock.mockRestore();}
  };
  await lateTurn(()=>ownerProvisioner(fixture).provision(mainRequest(fixture,binding,second)),NATIVE_KEY_STORE_BUSY_NOT_MADE);
  expect(await untouched(fixture)).toEqual(before);
  // Run again, the same call makes the key.
  await expect(ownerProvisioner(fixture).provision(mainRequest(fixture,binding,second))).resolves.toMatchObject({state:'bound-closed'});
  const made=await untouched(fixture);
  await lateTurn(()=>ownerActivator(fixture).activate({bindingId:binding,credentialGeneration:'0'}),NATIVE_KEY_STORE_BUSY_NOT_SWITCHED_ON);
  expect(await untouched(fixture)).toEqual(made);
  await expect(ownerActivator(fixture).activate({bindingId:binding,credentialGeneration:'0'})).resolves.toMatchObject({state:'active'});
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},120_000);

it('keeps the ordinary refusal, never busy, when the key store freezes while a key call waits its turn',async()=>{
  const fixture=await startActiveOwnerFixture(),second='neutral-native-frozen-wait',third='neutral-native-frozen-after',binding=id();
  for(const agent of [second,third])await seedAgent(fixture.operator,agent,fixture.incarnation,fixture.owner,fixture.org);
  await expect(ownerProvisioner(fixture).provision(mainRequest(fixture,binding,second))).resolves.toMatchObject({state:'bound-closed'});
  const keys=fixture.fake.calls.key,unblocks=fixture.fake.activationCalls.unblock;
  let fail!:(error:Error)=>void;const failing=new Promise<void>((_,reject)=>fail=reject);
  const broken=fixture.custody.withGate(async()=>{await failing;});
  const making=ownerProvisioner(fixture).provision(mainRequest(fixture,id(),third)),switching=ownerActivator(fixture).activate({bindingId:binding,credentialGeneration:'0'});
  await pause(100);
  // Something inside the gate fails: the store stops, and everyone waiting is refused as a fault.
  fail(new Error('injected failure inside the key store'));
  await expect(broken).rejects.toThrow('injected failure');
  for(const [attempt,refused] of [[making,PROVISION_REFUSED],[switching,ACTIVATION_REFUSED]] as const){
    const error=await attempt.then(()=>undefined,(value:unknown)=>value);
    expect(error).not.toBeInstanceOf(KeeperRefusedError);expect((error as Error).message).toMatch(refused);
  }
  // A stopped store refuses at once, as before, with the same words.
  await expect(ownerActivator(fixture).activate({bindingId:binding,credentialGeneration:'0'})).rejects.toThrow(ACTIVATION_REFUSED);
  expect(fixture.fake.calls.key).toBe(keys);expect(fixture.fake.activationCalls.unblock).toBe(unblocks);
  expect(JSON.parse(readFileSync(join(fixture.root,'native','control.json'),'utf8')).state).toBe('uncertain');
},120_000);

it('keeps the ordinary refusal, never busy, when the key store shuts down while a key call waits its turn',async()=>{
  const fixture=await startActiveOwnerFixture(),second='neutral-native-shutdown-wait',third='neutral-native-shutdown-made',binding=id(),made=id();
  for(const agent of [second,third])await seedAgent(fixture.operator,agent,fixture.incarnation,fixture.owner,fixture.org);
  await expect(ownerProvisioner(fixture).provision(mainRequest(fixture,made,third))).resolves.toMatchObject({state:'bound-closed'});
  const before=await untouched(fixture),release=holdKeyStore(fixture);
  const making=ownerProvisioner(fixture).provision(mainRequest(fixture,binding,second)),switching=ownerActivator(fixture).activate({bindingId:made,credentialGeneration:'0'});
  await pause(100);
  // The keeper begins to shut down: everyone waiting is refused as a fault, and the holder finishes.
  const draining=fixture.custody.drainForShutdown();
  for(const [attempt,refused] of [[making,PROVISION_REFUSED],[switching,ACTIVATION_REFUSED]] as const){
    const error=await attempt.then(()=>undefined,(value:unknown)=>value);
    expect(error).not.toBeInstanceOf(KeeperRefusedError);expect((error as Error).message).toMatch(refused);
  }
  await release();await draining;
  expect({calls:{...fixture.fake.calls},activation:{...fixture.fake.activationCalls},journal:journalRecords(fixture.root),
    store:readFileSync(join(fixture.root,'native','snapshot.json'),'utf8'),control:JSON.parse(readFileSync(join(fixture.root,'native','control.json'),'utf8')).state,
    bindings:(await fixture.financial.query('SELECT * FROM budget_gateway_bindings ORDER BY id')).rows,rows:await financialRows(fixture)})
    .toEqual({calls:before.calls,activation:before.activation,journal:before.journal,store:before.store,control:before.control,bindings:before.bindings,rows:before.rows});
},120_000);


// A change of the gateway's models: the utility job moves to a model of its own, so the fingerprint changes for every job.
function replacedModelSet(change:{utilityInput?:string;personLimit?:string;brainInput?:string}={}):{brain:BudgetNativeReviewedPolicy;document:{endpointHash:string;policies:BudgetNativeReviewedPolicy[]}}{
  const capability={...policy.capability,purposeModels:{'lares-utility':'synthetic-model-two'}},capabilityHash=gatewayHash(gatewayCanonical(capability));
  const priced=(alias:string,input:string):BudgetNativeReviewedPolicy=>{
    const pricing={...policy.pricing,capabilityHash,usdPerMillionTokens:{...policy.pricing.usdPerMillionTokens,input}};
    const person=change.personLimit,limits=person===undefined?{}:{user:{...policy.user,maxBudget:person},membership:{...policy.membership,maxBudget:person}};
    return {...policy,capability,pricing,maximumLiability:gatewayMaximumLiability(pricing as never),...limits,key:{...policy.key,...(person===undefined?{}:{maxBudget:person}),models:[alias]}};
  };
  const brain=priced('lares-brain',change.brainInput??policy.pricing.usdPerMillionTokens.input);
  return {brain,document:{endpointHash:nativeTestTarget.hash,policies:[brain,priced('lares-utility',change.utilityInput??'3')]}};
}
/** The gateway confirms each switched-off key is gone, as the cleanup step records it. */
async function confirmDeletedAtGateway(fixture:OwnerFixture):Promise<number>{
  let done=0;
  await fixture.custody.withGate(async gate=>{
    for(const op of gate.inventory().operations)if(op.kind==='operation'&&op.phase==='revoke-pending'){
      const request=gate.prepareNativeAbsence(op.operationId);
      const client=new AbsenceClient(request.origin,'sk-master-fixture-0123456789',async()=>new Response(JSON.stringify({key:[request.fingerprint],info:[]}),{headers:{'content-type':'application/json'}}));
      const read=await client.lookupKeyHashOnly(request.fingerprint,request.challenge);if(read.kind!=='absent')throw new Error('Absence fixture failed');
      gate.recordNativeAbsence(op.operationId,read.receipt);fixture.fake.forgetKey(op.keyFingerprint);done++;
    }
  });
  return done;
}

it('does not move the team while an erased person\'s old key is still to be deleted at the gateway',async()=>{
  const fixture=await startActiveOwnerFixture(),{document}=replacedModelSet();
  const retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  const replacement=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>document as never,()=>retirer);
  await expect(replacement.retire(fixture.ownerAgent)).resolves.toMatchObject({revoked:1});
  await expect(confirmDeletedAtGateway(fixture)).resolves.toBe(1);
  // An earlier erase left one key the gateway has not yet confirmed deleted: the key store keeps it only as a cleanup record.
  const erased={kind:'cleanup',accountCommitment:'1'.repeat(64),coordinateCommitment:'2'.repeat(64),operationCommitment:'3'.repeat(64),endpoint:nativeTestTarget,
    keyFingerprint:'4'.repeat(64),policyDigest:'5'.repeat(64),revocationReceiptHash:'6'.repeat(64),erasureReceiptHash:'7'.repeat(64),
    phase:'revoke-pending',plaintext:'removed',nativeDeletion:'unverified'};
  const withErased={withGate:(work:(gate:NativeCustodyGate)=>Promise<unknown>,options?:{waitMs?:number})=>fixture.custody.withGate(gate=>work({...gate,
    inventory:()=>{const snapshot=gate.inventory();return {...snapshot,operations:[...snapshot.operations,erased]};}} as NativeCustodyGate),options)} as unknown as BudgetNativeCustodyStore;
  const waiting=new BudgetKeyReplacement(fixture.financial as never,withErased,()=>document as never,()=>retirer);
  await expect(waiting.status()).resolves.toMatchObject({team:'old',toSwitchOff:[],cleanupPending:1});
  await expect(waiting.moveTeam()).rejects.toThrow('not yet deleted at the gateway');
  await expect(replacement.status()).resolves.toMatchObject({team:'old',cleanupPending:0});
  // Once it is deleted, the team moves.
  await expect(replacement.moveTeam()).resolves.toEqual({moved:true});
},120_000);

it('moves every key onto a new model set: switches the old ones off, moves the team, makes them again, and keeps every limit and spent amount',async()=>{
  const fixture=await startActiveOwnerFixture(),{brain,document}=replacedModelSet();
  const retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  const replacement=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>document as never,()=>retirer);
  const before=await financialRows(fixture);
  const reader=(reviewedPolicy:BudgetNativeReviewedPolicy)=>createNativeRuntimeAuthority({custody:fixture.custody,journal:fixture.journal,pool:fixture.financial as never,reviewedPolicy,
    designatedOwnerId:fixture.owner,gatewayOrigin:nativeTestTarget.origin,endpointHash:nativeTestTarget.hash}).current({agent:fixture.ownerAgent,incarnation:fixture.incarnation,purposeAlias:'lares-brain'});
  // Under the new model set the old key can no longer spend: the agent is held until its key is made again.
  await expect(reader(brain)).resolves.toMatchObject({state:'held'});
  await expect(replacement.status()).resolves.toEqual({capabilityHash:brain.pricing.capabilityHash,policyDigest:budgetPolicyDocumentDigest(document as never),team:'old',refusal:null,
    toSwitchOff:[{agent:fixture.ownerAgent,incarnation:fixture.incarnation,memberId:fixture.owner,aliases:['lares-brain']}],capacityRefusal:null,callsUnderWay:0,cleanupPending:0,unsettled:0,toIssue:[],toActivate:[]});
  // The team cannot move while a key is still on.
  await expect(replacement.moveTeam()).rejects.toThrow('Some spending keys are still on');
  // Nothing is switched off or moved under any file but the one confirmed.
  await expect(replacement.retire(fixture.ownerAgent,'0'.repeat(64))).rejects.toThrow('changed after it was checked, so nothing was switched off');
  await expect(replacement.moveTeam('0'.repeat(64))).rejects.toThrow('changed after it was checked, so the team was not moved');
  expect((await fixture.financial.query("SELECT count(*)::int AS n FROM budget_gateway_bindings WHERE state='active'")).rows[0]).toEqual({n:1});

  await expect(replacement.retire(fixture.ownerAgent)).resolves.toEqual({revoked:1,gateway:{status:'blocked',remaining:1}});
  await expect(replacement.status()).resolves.toMatchObject({team:'old',toSwitchOff:[],cleanupPending:1,toIssue:[]});
  await expect(replacement.moveTeam()).rejects.toThrow('not yet deleted at the gateway');
  await expect(confirmDeletedAtGateway(fixture)).resolves.toBe(1);
  await expect(replacement.moveTeam()).resolves.toEqual({moved:true});
  await expect(replacement.moveTeam()).resolves.toEqual({moved:false});
  await expect(replacement.status()).resolves.toMatchObject({team:'current',cleanupPending:0,
    toIssue:[{agent:fixture.ownerAgent,incarnation:fixture.incarnation,memberId:fixture.owner,aliases:['lares-brain']}]});
  // A run interrupted here, with the reviewed prices of the unchanged job edited before it resumes, is still refused.
  const edited=replacedModelSet({brainInput:'1.5'});
  await expect(new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>edited.document as never,()=>retirer).status())
    .resolves.toMatchObject({team:'current',refusal:expect.stringContaining('prices of lares-brain')});

  // Made again under the reviewed policy, joining the account the old key opened: a new binding beside the switched-off one.
  const next=id(),provisioner=new BudgetNativeProvisioner(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,nativeTestTarget,brain,{designatedOwnerId:fixture.owner});
  await expect(provisioner.provision({bindingId:next,credentialGeneration:'0',memberId:fixture.owner,agent:fixture.ownerAgent,incarnation:fixture.incarnation,purposeAlias:'lares-brain'}))
    .resolves.toEqual({state:'bound-closed',bindingId:next,credentialGeneration:'0'});
  await expect(replacement.status()).resolves.toMatchObject({toIssue:[],toActivate:[{bindingId:next,credentialGeneration:'0',agent:fixture.ownerAgent,alias:'lares-brain'}]});
  // A key already made under the reviewed policy pins its prices until the change is finished.
  await expect(new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>replacedModelSet({utilityInput:'9',brainInput:'1'}).document as never,()=>retirer).status())
    .resolves.toMatchObject({refusal:null});
  await expect(new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>edited.document as never,()=>retirer).status())
    .resolves.toMatchObject({refusal:expect.stringContaining('changed after some keys were made')});
  await expect(new BudgetNativeActivator(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,{designatedOwnerId:fixture.owner}).activate({bindingId:next,credentialGeneration:'0'}))
    .resolves.toEqual({state:'active',bindingId:next,credentialGeneration:'0'});
  await expect(replacement.status()).resolves.toMatchObject({team:'current',toSwitchOff:[],toIssue:[],toActivate:[],cleanupPending:0,unsettled:0});
  await expect(reader(brain)).resolves.toEqual({state:'active'});
  await expect(reader(policy)).resolves.toMatchObject({state:'held'});
  // An edit after the last key is switched on is still refused: every key made must match the reviewed policy.
  await expect(new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>edited.document as never,()=>retirer).status())
    .resolves.toMatchObject({refusal:expect.stringContaining('changed after some keys were made')});
  // The same account and month: every account and window value is exactly as it was, so the limits and what was spent carry over.
  expect(await financialRows(fixture)).toEqual(before);
  expect((await fixture.financial.query('SELECT state,profile_hash FROM budget_gateway_bindings WHERE agent=$1 ORDER BY state',[fixture.ownerAgent])).rows)
    .toEqual([{state:'active',profile_hash:brain.pricing.capabilityHash},{state:'revoked',profile_hash:policy.pricing.capabilityHash}]);
  // Still one key per agent and model name on the reviewed model set.
  await expect(provisioner.provision({bindingId:id(),credentialGeneration:'0',memberId:fixture.owner,agent:fixture.ownerAgent,incarnation:fixture.incarnation,purposeAlias:'lares-brain'}))
    .rejects.toThrow(PROVISION_REFUSED);
  await expect(replacement.retire(fixture.ownerAgent)).resolves.toMatchObject({revoked:0});
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},120_000);

/** A whole model set: the main model, a job with a model of its own if any, and the main job's input price. */
function modelSet(model:string,purposeModels:Record<string,string>|undefined,brainInput:string):{brain:BudgetNativeReviewedPolicy;document:{endpointHash:string;policies:BudgetNativeReviewedPolicy[]}}{
  const capability={...policy.capability,model,...(purposeModels?{purposeModels}:{})},capabilityHash=gatewayHash(gatewayCanonical(capability));
  const pricing={...policy.pricing,capabilityHash,usdPerMillionTokens:{...policy.pricing.usdPerMillionTokens,input:brainInput}};
  const brain:BudgetNativeReviewedPolicy={...policy,capability,pricing,maximumLiability:gatewayMaximumLiability(pricing as never)};
  return {brain,document:{endpointHash:nativeTestTarget.hash,policies:[brain]}};
}
/** Runs one whole replacement for the fixture's owner agent onto `next`. */
async function replaceOnto(fixture:OwnerFixture,next:ReturnType<typeof modelSet>,retirer:AgentSpendingKeyRetirer):Promise<void>{
  const replacement=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>next.document as never,()=>retirer);
  await expect(replacement.retire(fixture.ownerAgent)).resolves.toMatchObject({revoked:1});
  await confirmDeletedAtGateway(fixture);
  await expect(replacement.moveTeam()).resolves.toEqual({moved:true});
  const binding=id();
  await new BudgetNativeProvisioner(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,nativeTestTarget,next.brain,{designatedOwnerId:fixture.owner})
    .provision({bindingId:binding,credentialGeneration:'0',memberId:fixture.owner,agent:fixture.ownerAgent,incarnation:fixture.incarnation,purposeAlias:'lares-brain'});
  await new BudgetNativeActivator(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,{designatedOwnerId:fixture.owner}).activate({bindingId:binding,credentialGeneration:'0'});
}

it('goes back to a model set used before: the keys switched off the first time do not block the new ones',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  const before=await financialRows(fixture);
  await replaceOnto(fixture,modelSet('synthetic-model-b',undefined,'4'),retirer);
  const back=modelSet(policy.capability.model,undefined,policy.pricing.usdPerMillionTokens.input);
  expect(back.brain.pricing.capabilityHash).toBe(policy.pricing.capabilityHash);
  await replaceOnto(fixture,back,retirer);
  await expect(new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>back.document as never,()=>retirer).status())
    .resolves.toMatchObject({team:'current',refusal:null,toSwitchOff:[],toIssue:[],toActivate:[],cleanupPending:0,unsettled:0});
  await expect(runtimeState(fixture,fixture.ownerAgent)).resolves.toEqual({state:'active'});
  expect((await fixture.financial.query("SELECT count(*)::int AS n FROM budget_gateway_bindings WHERE agent=$1 AND state='active'",[fixture.ownerAgent])).rows[0]).toEqual({n:1});
  expect(await financialRows(fixture)).toEqual(before);
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},120_000);

it('compares with the newest record of a model set used before, before anything is switched off',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  await replaceOnto(fixture,modelSet('synthetic-model-b',undefined,'4'),retirer);
  // Back to the first model set, with a new price for the main job (allowed: its model changed again).
  await replaceOnto(fixture,modelSet(policy.capability.model,undefined,'2'),retirer);
  // Then only the utility job moves. Putting the main job back to its very first price (1) is a change from the 2 it has now.
  const next=modelSet(policy.capability.model,{'lares-utility':'synthetic-model-two'},'1');
  const replacement=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>next.document as never,()=>retirer);
  await expect(replacement.status()).resolves.toMatchObject({team:'old',refusal:expect.stringContaining('prices of lares-brain')});
  await expect(replacement.retire(fixture.ownerAgent)).rejects.toThrow('prices of lares-brain');
  expect((await fixture.financial.query("SELECT count(*)::int AS n FROM budget_gateway_bindings WHERE agent=$1 AND state='active'",[fixture.ownerAgent])).rows[0]).toEqual({n:1});
},120_000);

it('compares with the prices last in use when a change was cut off after the move and replaced by another',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  // A to B (only the utility job moves): cut off after the team moved, before any key was made under B.
  const b=modelSet(policy.capability.model,{'lares-utility':'synthetic-model-two'},policy.pricing.usdPerMillionTokens.input);
  const first=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>b.document as never,()=>retirer);
  await expect(first.retire(fixture.ownerAgent)).resolves.toMatchObject({revoked:1});
  await confirmDeletedAtGateway(fixture);
  await expect(first.moveTeam()).resolves.toEqual({moved:true});
  // Then C (the gate job moves too) with a new price for the main job, whose model never changed.
  const c=modelSet(policy.capability.model,{'lares-utility':'synthetic-model-two','lares-gate':'synthetic-model-three'},'9');
  const next=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>c.document as never,()=>retirer);
  await expect(next.status()).resolves.toMatchObject({team:'old',refusal:expect.stringContaining('prices of lares-brain')});
  await expect(next.moveTeam()).rejects.toThrow('prices of lares-brain');
  // The same change at the main job's own price is accepted.
  const same=modelSet(policy.capability.model,{'lares-utility':'synthetic-model-two','lares-gate':'synthetic-model-three'},policy.pricing.usdPerMillionTokens.input);
  await expect(new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>same.document as never,()=>retirer).status()).resolves.toMatchObject({refusal:null});
},120_000);

it('resumes a replacement key that was only recorded when the keeper stopped, and makes keys only under the pinned policy',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  const next=modelSet('synthetic-model-b',undefined,'4');
  const replacement=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>next.document as never,()=>retirer);
  await replacement.retire(fixture.ownerAgent);await confirmDeletedAtGateway(fixture);await replacement.moveTeam();
  // The keeper stopped right after recording the new key, before making it at the gateway.
  const binding=id();
  await fixture.custody.withGate(async gate=>{
    const team=gate.inventory().teams[0]!,user=gate.inventory().users.find(row=>row.kind==='user')!;
    gate.prepareOperation({bindingId:binding,credentialGeneration:'0',userOwnershipId:user.ownershipId,
      association:{agent:fixture.ownerAgent,incarnation:fixture.incarnation,definitionHash:'c'.repeat(64),purposeAlias:'lares-brain'},reviewedPolicy:next.brain},`sk-${'r'.repeat(43)}`);
    expect(team.capabilityHash).toBe(next.brain.pricing.capabilityHash);
  });
  await expect(replacement.status()).resolves.toMatchObject({unsettled:0,refusal:null,toIssue:[expect.objectContaining({aliases:['lares-brain']})]});
  // The pinned digest is the reviewed file's; any other file is refused before anything is made.
  const digest=(await replacement.status()).policyDigest;
  expect(digest).toBe(budgetPolicyDocumentDigest(next.document as never));
  expect(()=>assertPinnedPolicy(modelSet('synthetic-model-b',undefined,'5').document as never,digest)).toThrow('changed after it was checked');
  expect(()=>assertPinnedPolicy(next.document as never,digest)).not.toThrow();
  expect(()=>assertPinnedPolicy(next.document as never,undefined)).not.toThrow();
},120_000);

it('makes the key again when a change cut off after switching off is put back to the same model set',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  const b=modelSet('synthetic-model-b',undefined,'4');
  await new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>b.document as never,()=>retirer).retire(fixture.ownerAgent);
  await confirmDeletedAtGateway(fixture);
  // Cut off here (the team never moved), then the policy is put back as it was.
  const back={endpointHash:nativeTestTarget.hash,policies:[policy]};
  const replacement=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>back as never,()=>retirer);
  await expect(replacement.status()).resolves.toMatchObject({team:'current',refusal:null,toSwitchOff:[],
    toIssue:[{agent:fixture.ownerAgent,incarnation:fixture.incarnation,memberId:fixture.owner,aliases:['lares-brain']}]});
  const binding=id();
  await ownerProvisioner(fixture).provision(mainRequest(fixture,binding,fixture.ownerAgent));
  // Cut off again before it is switched on: the next run still knows to switch it on.
  await expect(replacement.status()).resolves.toMatchObject({toIssue:[],unsettled:0,
    toActivate:[{bindingId:binding,credentialGeneration:'0',agent:fixture.ownerAgent,alias:'lares-brain'}]});
  await ownerActivator(fixture).activate({bindingId:binding,credentialGeneration:'0'});
  await expect(replacement.status()).resolves.toMatchObject({toIssue:[],toActivate:[],unsettled:0});
  await expect(runtimeState(fixture,fixture.ownerAgent)).resolves.toEqual({state:'active'});
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},120_000);

it('counts only live calls as under way: a prepared call past its expiry does not hold the change',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  const b=modelSet('synthetic-model-b',undefined,'4');
  const replacement=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>b.document as never,()=>retirer);
  const accounts=(await fixture.operator.query("SELECT a.id,a.installation_account_id,a.active_window_id AS member_window,i.active_window_id AS installation_window FROM budget_accounts a JOIN budget_accounts i ON i.id=a.installation_account_id WHERE a.id=$1",[fixture.ownerAccountId])).rows[0];
  const attempt=async(expired:boolean)=>{
    const client=await fixture.operator.connect();
    try{
      await client.query("SET session_replication_role=replica");
      await client.query(`INSERT INTO budget_attempts(id,ticket_hash,installation_account_id,member_account_id,binding_id,live_member_id,installation_window_id,member_window_id,endpoint_hash,
          credential_generation,installation_policy_generation,member_policy_generation,endpoint_generation,recovery_epoch,request_hash,authority_hash,profile_hash,reserved_amount,
          installation_cap_snapshot,member_cap_snapshot,created_at,expires_at,state)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,0,0,0,1,'epoch',$10,$10,$11,0.01,100,45,clock_timestamp()-interval '${expired?'1 hour':'0 seconds'}',clock_timestamp()-interval '${expired?'1 hour':'0 seconds'}'+interval '20 seconds','prepared')`,
        [id(),randomBytes(32).toString('hex'),accounts.installation_account_id,accounts.id,fixture.ownerBinding,fixture.owner,accounts.installation_window,accounts.member_window,nativeTestTarget.hash,
          'e'.repeat(64),policy.pricing.capabilityHash]);
    }finally{await client.query("SET session_replication_role=DEFAULT");client.release();}
  };
  await attempt(true);
  await expect(replacement.status()).resolves.toMatchObject({callsUnderWay:0});
  await attempt(false);
  await expect(replacement.status()).resolves.toMatchObject({callsUnderWay:1});
  const cleanup=await fixture.operator.connect();
  try{await cleanup.query("SET session_replication_role=replica");await cleanup.query('DELETE FROM budget_attempts');}
  finally{await cleanup.query("SET session_replication_role=DEFAULT");cleanup.release();}
},120_000);

it('checks for calls under way under the same locks that switch the keys off, and leaves the key store open',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  const accounts=(await fixture.operator.query("SELECT a.id,a.installation_account_id,a.active_window_id AS member_window,i.active_window_id AS installation_window FROM budget_accounts a JOIN budget_accounts i ON i.id=a.installation_account_id WHERE a.id=$1",[fixture.ownerAccountId])).rows[0];
  // A call admitted after any earlier check, recorded through the ledger as admission records it.
  const attemptId=id(),installation=(await fixture.financial.query('SELECT endpoint_generation,recovery_epoch FROM budget_accounts WHERE id=$1',[accounts.installation_account_id])).rows[0];
  await new JournalBudgetFinancialWriter(fixture.journal).run('admit',boundary=>consoleSourceTransaction(fixture.financial as unknown as SourcePool,async db=>{
    await db.query(`INSERT INTO budget_attempts(id,ticket_hash,installation_account_id,member_account_id,binding_id,live_member_id,installation_window_id,member_window_id,endpoint_hash,
        credential_generation,installation_policy_generation,member_policy_generation,endpoint_generation,recovery_epoch,request_hash,authority_hash,profile_hash,reserved_amount,
        installation_cap_snapshot,member_cap_snapshot,created_at,expires_at,admitted_at,state,invocation_hash)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,0,0,0,$12,$13,$10,$10,$11,0.01,100,45,clock_timestamp(),clock_timestamp()+interval '20 seconds',clock_timestamp(),'admitted',$14)`,
      [attemptId,randomBytes(32).toString('hex'),accounts.installation_account_id,accounts.id,fixture.ownerBinding,fixture.owner,accounts.installation_window,accounts.member_window,nativeTestTarget.hash,
        'e'.repeat(64),policy.pricing.capabilityHash,installation.endpoint_generation,installation.recovery_epoch,randomBytes(32).toString('hex')]);
    noteBudgetFinancialChange(db,'budget_attempts',attemptId);
  },boundary));
  // Nothing is switched off, nothing stops, and the ledger stays continuous.
  await expect(retirer.retire(fixture.ownerAgent,fixture.incarnation,{refuseCallsUnderWay:true})).resolves.toMatchObject({revoked:0,callsUnderWay:true});
  expect((await fixture.financial.query("SELECT state FROM budget_gateway_bindings WHERE id=$1",[fixture.ownerBinding])).rows[0]).toEqual({state:'active'});
  await keyStoreOpen(fixture.custody);
  await expect(keyPhases(fixture)).resolves.toEqual([{agent:fixture.ownerAgent,phase:'active'}]);
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},120_000);

it('switches off a closed key of a change that was replaced by another before its keys were switched on',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  const b=modelSet('synthetic-model-b',undefined,'4');
  const toB=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>b.document as never,()=>retirer);
  await toB.retire(fixture.ownerAgent);await confirmDeletedAtGateway(fixture);await toB.moveTeam();
  // The B key is made but not switched on when the policy moves on to C.
  await new BudgetNativeProvisioner(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,nativeTestTarget,b.brain,{designatedOwnerId:fixture.owner})
    .provision({bindingId:id(),credentialGeneration:'0',memberId:fixture.owner,agent:fixture.ownerAgent,incarnation:fixture.incarnation,purposeAlias:'lares-brain'});
  const c=modelSet('synthetic-model-c',undefined,'4');
  const toC=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>c.document as never,()=>retirer);
  await expect(toC.status()).resolves.toMatchObject({unsettled:0,refusal:null,toSwitchOff:[expect.objectContaining({agent:fixture.ownerAgent,aliases:['lares-brain']})]});
  await expect(toC.retire(fixture.ownerAgent)).resolves.toMatchObject({revoked:1});
},120_000);

it('compares with every price still in use for a model name, when keys of one model set carry different prices',async()=>{
  const fixture=await startActiveOwnerFixture(),second='neutral-native-owner-priced';
  await seedAgent(fixture.operator,second,fixture.incarnation,fixture.owner,fixture.org);
  // A price-only edit of the policy (same models, so the same fingerprint) before the second agent's key was made.
  const edited={...policy,pricing:{...policy.pricing,usdPerMillionTokens:{...policy.pricing.usdPerMillionTokens,input:'1.5'}}};
  const priced:BudgetNativeReviewedPolicy={...edited,maximumLiability:gatewayMaximumLiability(edited.pricing as never)};
  const binding=id();
  await new BudgetNativeProvisioner(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,nativeTestTarget,priced,{designatedOwnerId:fixture.owner})
    .provision(mainRequest(fixture,binding,second));
  await ownerActivator(fixture).activate({bindingId:binding,credentialGeneration:'0'});
  const retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  // Only the utility job moves. Whichever of the two prices the main job keeps, the other agent's key would change price.
  for(const input of ['1','1.5']){
    const next=modelSet(policy.capability.model,{'lares-utility':'synthetic-model-two'},input);
    const replacement=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>next.document as never,()=>retirer);
    await expect(replacement.status()).resolves.toMatchObject({team:'old',refusal:expect.stringContaining('prices of lares-brain')});
    await expect(replacement.retire(fixture.ownerAgent)).rejects.toThrow('prices of lares-brain');
  }
},120_000);

it('lets a change replace a key that was only recorded under the change before it, and makes the key again',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  const b=modelSet('synthetic-model-b',undefined,'4');
  const toB=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>b.document as never,()=>retirer);
  await toB.retire(fixture.ownerAgent);await confirmDeletedAtGateway(fixture);await toB.moveTeam();
  // The keeper stopped right after recording the B key, before making it.
  await fixture.custody.withGate(async gate=>{
    const user=gate.inventory().users.find(row=>row.kind==='user')!;
    gate.prepareOperation({bindingId:id(),credentialGeneration:'0',userOwnershipId:user.ownershipId,
      association:{agent:fixture.ownerAgent,incarnation:fixture.incarnation,definitionHash:'c'.repeat(64),purposeAlias:'lares-brain'},reviewedPolicy:b.brain},`sk-${'p'.repeat(43)}`);
  });
  // Then the policy moves on to C: the recorded B key holds nothing up.
  const c=modelSet('synthetic-model-c',undefined,'4');
  const toC=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>c.document as never,()=>retirer);
  await expect(toC.status()).resolves.toMatchObject({team:'old',unsettled:0,refusal:null,toSwitchOff:[]});
  await expect(toC.moveTeam()).resolves.toEqual({moved:true});
  const binding=id();
  await new BudgetNativeProvisioner(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,nativeTestTarget,c.brain,{designatedOwnerId:fixture.owner})
    .provision({bindingId:binding,credentialGeneration:'0',memberId:fixture.owner,agent:fixture.ownerAgent,incarnation:fixture.incarnation,purposeAlias:'lares-brain'});
  await ownerActivator(fixture).activate({bindingId:binding,credentialGeneration:'0'});
  await expect(toC.status()).resolves.toMatchObject({team:'current',toIssue:[],toActivate:[],unsettled:0});
  await keyStoreOpen(fixture.custody);
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},120_000);

it('reports a key already recorded on the reviewed model set, so it is made with its own id and never twice',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  const b=modelSet('synthetic-model-b',undefined,'4');
  const toB=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>b.document as never,()=>retirer);
  await toB.retire(fixture.ownerAgent);await confirmDeletedAtGateway(fixture);await toB.moveTeam();
  // An earlier run recorded the B key with the agent's current definition, then stopped before making it.
  const binding=id(),definitionHash=(await fixture.operator.query('SELECT hash FROM agent_definitions WHERE name=$1',[fixture.ownerAgent])).rows[0].hash;
  await fixture.custody.withGate(async gate=>{
    const user=gate.inventory().users.find(row=>row.kind==='user')!;
    gate.prepareOperation({bindingId:binding,credentialGeneration:'0',userOwnershipId:user.ownershipId,
      association:{agent:fixture.ownerAgent,incarnation:fixture.incarnation,definitionHash,purposeAlias:'lares-brain'},reviewedPolicy:b.brain},`sk-${'q'.repeat(43)}`);
  });
  await expect(toB.status()).resolves.toMatchObject({unsettled:0,
    toIssue:[{agent:fixture.ownerAgent,aliases:['lares-brain'],recorded:{'lares-brain':{bindingId:binding,credentialGeneration:'0'}}}]});
  // Made with that id, it is the one key, and the agent runs.
  await new BudgetNativeProvisioner(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,nativeTestTarget,b.brain,{designatedOwnerId:fixture.owner})
    .provision({bindingId:binding,credentialGeneration:'0',memberId:fixture.owner,agent:fixture.ownerAgent,incarnation:fixture.incarnation,purposeAlias:'lares-brain'});
  await ownerActivator(fixture).activate({bindingId:binding,credentialGeneration:'0'});
  const state=await createNativeRuntimeAuthority({custody:fixture.custody,journal:fixture.journal,pool:fixture.financial as never,reviewedPolicy:b.brain,
    designatedOwnerId:fixture.owner,gatewayOrigin:nativeTestTarget.origin,endpointHash:nativeTestTarget.hash}).current({agent:fixture.ownerAgent,incarnation:fixture.incarnation,purposeAlias:'lares-brain'});
  expect(state).toEqual({state:'active'});
},120_000);

it('reports only the person\'s own recorded key, never another person\'s for the same agent and model name',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  const b=modelSet('synthetic-model-b',undefined,'4');
  const toB=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>b.document as never,()=>retirer);
  await toB.retire(fixture.ownerAgent);await confirmDeletedAtGateway(fixture);await toB.moveTeam();
  const definitionHash=(await fixture.operator.query('SELECT hash FROM agent_definitions WHERE name=$1',[fixture.ownerAgent])).rows[0].hash;
  const association={agent:fixture.ownerAgent,incarnation:fixture.incarnation,definitionHash,purposeAlias:'lares-brain'};
  // Another person's key for the same agent and model name was recorded first.
  const foreign=id(),own=id();let ownerUser='';
  await fixture.custody.withGate(async gate=>{
    const team=gate.inventory().teams.find(row=>row.kind==='team')!;
    ownerUser=gate.inventory().users.find(row=>row.kind==='user')!.ownershipId;
    const other=gate.reserveUser(id(),team.ownershipId,b.brain);
    gate.prepareOperation({bindingId:foreign,credentialGeneration:'0',userOwnershipId:other.ownershipId,association,reviewedPolicy:b.brain},`sk-${'r'.repeat(43)}`);
  });
  const first=await toB.status();
  expect(first.toIssue).toMatchObject([{agent:fixture.ownerAgent,aliases:['lares-brain']}]);
  expect(first.toIssue[0]!.recorded).toBeUndefined();
  // The owner's own record is the one reported.
  await fixture.custody.withGate(async gate=>{
    gate.prepareOperation({bindingId:own,credentialGeneration:'0',userOwnershipId:ownerUser,association,reviewedPolicy:b.brain},`sk-${'q'.repeat(43)}`);
  });
  await expect(toB.status()).resolves.toMatchObject({toIssue:[{agent:fixture.ownerAgent,recorded:{'lares-brain':{bindingId:own,credentialGeneration:'0'}}}]});
},120_000);

it('leaves behind a key only recorded on the reviewed model set under other prices, and makes a new one',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  const b=modelSet('synthetic-model-b',undefined,'4');
  const toB=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>b.document as never,()=>retirer);
  await toB.retire(fixture.ownerAgent);await confirmDeletedAtGateway(fixture);await toB.moveTeam();
  // An earlier run on the same model set recorded keys under other prices (prices are not in the fingerprint), then stopped before
  // making them: one for this model name and one for another.
  const stale=id(),definitionHash=(await fixture.operator.query('SELECT hash FROM agent_definitions WHERE name=$1',[fixture.ownerAgent])).rows[0].hash;
  const atOtherPrice=modelSet('synthetic-model-b',undefined,'5').brain;
  await fixture.custody.withGate(async gate=>{
    const user=gate.inventory().users.find(row=>row.kind==='user')!;
    const association=(purposeAlias:string)=>({agent:fixture.ownerAgent,incarnation:fixture.incarnation,definitionHash,purposeAlias});
    gate.prepareOperation({bindingId:stale,credentialGeneration:'0',userOwnershipId:user.ownershipId,association:association('lares-brain'),reviewedPolicy:atOtherPrice},`sk-${'q'.repeat(43)}`);
    gate.prepareOperation({bindingId:id(),credentialGeneration:'0',userOwnershipId:user.ownershipId,association:association('lares-utility'),
      reviewedPolicy:{...atOtherPrice,key:{...atOtherPrice.key,models:['lares-utility']}}},`sk-${'r'.repeat(43)}`);
  });
  const status=await toB.status();
  expect(status).toMatchObject({refusal:null,unsettled:0,toIssue:[{agent:fixture.ownerAgent,aliases:['lares-brain']}]});
  expect(status.toIssue[0]!.recorded).toBeUndefined();
  // A new key is made under the reviewed policy beside the records left behind, and it is the one the agent spends with.
  const binding=id();
  await new BudgetNativeProvisioner(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,nativeTestTarget,b.brain,{designatedOwnerId:fixture.owner})
    .provision({bindingId:binding,credentialGeneration:'0',memberId:fixture.owner,agent:fixture.ownerAgent,incarnation:fixture.incarnation,purposeAlias:'lares-brain'});
  await ownerActivator(fixture).activate({bindingId:binding,credentialGeneration:'0'});
  const state=await createNativeRuntimeAuthority({custody:fixture.custody,journal:fixture.journal,pool:fixture.financial as never,reviewedPolicy:b.brain,
    designatedOwnerId:fixture.owner,gatewayOrigin:nativeTestTarget.origin,endpointHash:nativeTestTarget.hash}).current({agent:fixture.ownerAgent,incarnation:fixture.incarnation,purposeAlias:'lares-brain'});
  expect(state).toEqual({state:'active'});
  await expect(toB.status()).resolves.toMatchObject({refusal:null,unsettled:0,toIssue:[],toActivate:[]});
},120_000);

it('on a second model change, compares prices with the model set just replaced, not an older one',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  // First change: the main model itself changes, so its price may change too (1 to 4).
  const second=modelSet('synthetic-model-b',undefined,'4');
  await replaceOnto(fixture,second,retirer);
  // Second change: only the utility job moves; the main model stays as it was after the first change.
  const third=modelSet('synthetic-model-b',{'lares-utility':'synthetic-model-two'},'4');
  const replacement=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>third.document as never,()=>retirer);
  await expect(replacement.retire(fixture.ownerAgent)).resolves.toMatchObject({revoked:1});
  await confirmDeletedAtGateway(fixture);
  await expect(replacement.moveTeam()).resolves.toEqual({moved:true});
  await expect(replacement.status()).resolves.toMatchObject({team:'current',refusal:null,toIssue:[expect.objectContaining({aliases:['lares-brain']})]});
  // Editing the main job's price now, before its key is made again, is refused: it is compared with the set just replaced.
  const edited=modelSet('synthetic-model-b',{'lares-utility':'synthetic-model-two'},'5');
  await expect(new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>edited.document as never,()=>retirer).status())
    .resolves.toMatchObject({refusal:expect.stringContaining('prices of lares-brain')});
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},120_000);

it('going back to the model set an agent still waiting for its key last used, keeps that agent\'s prices',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  // A change to B switches the agent's key off and moves the team, then stops before the agent's new key is made.
  const b=modelSet('synthetic-model-b',undefined,'4');
  const toB=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>b.document as never,()=>retirer);
  await toB.retire(fixture.ownerAgent);await confirmDeletedAtGateway(fixture);await toB.moveTeam();
  // The policy goes back to the set the agent last used. For that agent the main job's route did not change, so a new price
  // for it is refused, even though compared with B the route changed.
  const back=(input:string)=>new BudgetKeyReplacement(fixture.financial as never,fixture.custody,
    ()=>modelSet(policy.capability.model,undefined,input).document as never,()=>retirer).status();
  await expect(back('9')).resolves.toMatchObject({team:'old',refusal:expect.stringContaining('prices of lares-brain')});
  await expect(back(policy.pricing.usdPerMillionTokens.input)).resolves.toMatchObject({team:'old',refusal:null});
},120_000);

it('keeps each person\'s own last-used prices when two people hold keys for the same agent and model name',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  // A second person also uses the owner's agent and holds their own main key for it.
  const later=await addLaterAccount(fixture,'neutral-native-shared-unused');
  await grantLaterAgentUse(fixture,{member:later.member,agent:fixture.ownerAgent});
  const laterA=id();
  await fixture.provisioner.provision(extraRequest(fixture,laterA,'lares-brain',later.member));
  await extraActivator(fixture).activate({bindingId:laterA,credentialGeneration:'0'});
  // A change to B switches both keys off; only the second person's is made again before it stops.
  const b=modelSet('synthetic-model-b',undefined,'4'),c=modelSet('synthetic-model-c',undefined,'5');
  const toB=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>b.document as never,()=>retirer);
  await toB.retire(fixture.ownerAgent);await confirmDeletedAtGateway(fixture);await toB.moveTeam();
  const laterB=id();
  await new BudgetNativeProvisioner(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,nativeTestTarget,b.brain,{designatedOwnerId:fixture.owner})
    .provision(extraRequest(fixture,laterB,'lares-brain',later.member));
  await new BudgetNativeActivator(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,{designatedOwnerId:fixture.owner}).activate({bindingId:laterB,credentialGeneration:'0'});
  // A change to C switches that key off too, so its B prices are the newest switched off for this agent and model name.
  const toC=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>c.document as never,()=>retirer);
  await toC.retire(fixture.ownerAgent);await confirmDeletedAtGateway(fixture);await toC.moveTeam();
  // Back to A, the set the owner's key still waits on: for the owner the main job did not change, so a new price is refused.
  const back=(input:string)=>new BudgetKeyReplacement(fixture.financial as never,fixture.custody,
    ()=>modelSet(policy.capability.model,undefined,input).document as never,()=>retirer).status();
  await expect(back('9')).resolves.toMatchObject({refusal:expect.stringContaining('prices of lares-brain')});
},180_000);

it('refuses, changing nothing, a model change that also moves a limit or the price of a job whose model stayed',async()=>{
  const fixture=await startActiveOwnerFixture();
  const retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  for(const [change,words] of [[{personLimit:'40'},'per-person limit'],[{brainInput:'1.5'},'prices of lares-brain']] as const){
    const {document}=replacedModelSet(change);
    const replacement=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>document as never,()=>retirer);
    const status=await replacement.status();expect(status.refusal).toContain(words);
    const snapshot=readFileSync(join(fixture.root,'native','snapshot.json'),'utf8'),journal=journalRecords(fixture.root);
    await expect(replacement.retire(fixture.ownerAgent)).rejects.toThrow(words);
    await expect(replacement.moveTeam()).rejects.toThrow(words);
    expect(readFileSync(join(fixture.root,'native','snapshot.json'),'utf8')).toBe(snapshot);
    expect(journalRecords(fixture.root)).toBe(journal);
    expect((await fixture.financial.query("SELECT count(*)::int AS n FROM budget_gateway_bindings WHERE state='active'")).rows[0]).toEqual({n:1});
  }
  // A changed price for the job whose model changed is fine.
  const {document}=replacedModelSet({utilityInput:'9'});
  await expect(new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>document as never,()=>retirer).status()).resolves.toMatchObject({refusal:null});
},120_000);
it('gives a person a key for a new agent after their only agent was deleted, on the account that agent opened',async()=>{
  const fixture=await startActiveOwnerFixture(),second='neutral-native-owner-next',binding=id();
  await seedAgent(fixture.operator,second,fixture.incarnation,fixture.owner,fixture.org);
  const before=await financialRows(fixture);
  // The only agent of this person is deleted (retired first, as deletion requires): its key is switched off, the account stays open.
  await fixture.operator.query("UPDATE agent_definitions SET status='retired' WHERE name=$1",[fixture.ownerAgent]);
  await expect(new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody).retire(fixture.ownerAgent,fixture.incarnation))
    .resolves.toMatchObject({revoked:1});
  // While the old key may still be at the gateway, no new key is made, and nothing freezes.
  await expect(ownerProvisioner(fixture).provision(mainRequest(fixture,binding,second))).rejects.toThrow();
  await keyStoreOpen(fixture.custody);
  await expect(confirmDeletedAtGateway(fixture)).resolves.toBe(1);
  await expect(ownerProvisioner(fixture).provision(mainRequest(fixture,binding,second))).resolves.toEqual({state:'bound-closed',bindingId:binding,credentialGeneration:'0'});
  await expect(ownerActivator(fixture).activate({bindingId:binding,credentialGeneration:'0'})).resolves.toEqual({state:'active',bindingId:binding,credentialGeneration:'0'});
  await expect(runtimeState(fixture,second)).resolves.toEqual({state:'active'});
  await expect(runtimeState(fixture,fixture.ownerAgent)).resolves.toMatchObject({state:'held'});
  // The same account and month: nothing about the money moved.
  expect(await financialRows(fixture)).toEqual(before);
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},120_000);


it('checks the reviewed policy is one consistent document even when every agent was deleted',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  await fixture.operator.query("UPDATE agent_definitions SET status='retired' WHERE name=$1",[fixture.ownerAgent]);
  await expect(retirer.retire(fixture.ownerAgent,fixture.incarnation)).resolves.toMatchObject({revoked:1});
  await expect(confirmDeletedAtGateway(fixture)).resolves.toBe(1);
  // No key is left to keep prices for, so only the document's own checks stand between it and moving the team.
  const {document}=replacedModelSet(),[brain,utility]=document.policies as [BudgetNativeReviewedPolicy,BudgetNativeReviewedPolicy];
  const mixed={...document,policies:[brain,{...utility,team:{...utility.team,maxBudget:'31'}}]};
  const replacement=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>mixed as never,()=>retirer);
  await expect(replacement.status()).resolves.toMatchObject({team:'old',toIssue:[],refusal:'The reviewed policy is not consistent across model names.'});
  await expect(replacement.moveTeam()).rejects.toThrow('not consistent across model names');
  // A model name described twice: every key would be switched off and none made again for that name.
  const twice=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>({...document,policies:[brain,brain,utility]}) as never,()=>retirer);
  await expect(twice.status()).resolves.toMatchObject({refusal:'The reviewed policy does not describe each model name exactly once.'});
  await expect(twice.moveTeam()).rejects.toThrow('does not describe each model name exactly once');
  await expect(new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>document as never,()=>retirer).status())
    .resolves.toMatchObject({team:'old',refusal:null});
  await keyStoreOpen(fixture.custody);
},120_000);

it('re-checks the pinned policy once it has the key store, and refuses then without changing or freezing anything',async()=>{
  const fixture=await startActiveOwnerFixture(),second='neutral-native-owner-next',binding=id();
  await seedAgent(fixture.operator,second,fixture.incarnation,fixture.owner,fixture.org);
  await fixture.operator.query("UPDATE agent_definitions SET status='retired' WHERE name=$1",[fixture.ownerAgent]);
  await expect(new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody).retire(fixture.ownerAgent,fixture.incarnation))
    .resolves.toMatchObject({revoked:1});
  await expect(confirmDeletedAtGateway(fixture)).resolves.toBe(1);
  // The reviewed file changed while the step waited for its turn at the key store.
  const changed=(outcome:string)=>()=>`${POLICY_CHANGED}, so ${outcome}.`;
  const before=await keyPhases(fixture);
  await expect(new BudgetNativeProvisioner(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,nativeTestTarget,policy,
    {designatedOwnerId:fixture.owner,policyCheck:changed('no key was made')}).provision(mainRequest(fixture,binding,second)))
    .rejects.toThrow(`${POLICY_CHANGED}, so no key was made.`);
  await expect(keyPhases(fixture)).resolves.toEqual(before);
  await keyStoreOpen(fixture.custody);
  // Changed while the step read the ledger and the gateway, after its turn began: refused before the first gateway write, with
  // the key only recorded. The next try makes that recorded key.
  let checks=0;
  await expect(new BudgetNativeProvisioner(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,nativeTestTarget,policy,
    {designatedOwnerId:fixture.owner,policyCheck:()=>checks++===0?undefined:`${POLICY_CHANGED}, so no key was made.`}).provision(mainRequest(fixture,binding,second)))
    .rejects.toThrow(`${POLICY_CHANGED}, so no key was made.`);
  expect(checks).toBe(2);
  await expect(keyPhases(fixture)).resolves.toEqual([...before,{agent:second,phase:'prepared'}]);
  await keyStoreOpen(fixture.custody);
  await expect(ownerProvisioner(fixture).provision(mainRequest(fixture,binding,second))).resolves.toMatchObject({state:'bound-closed'});
  await expect(new BudgetNativeActivator(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,
    {designatedOwnerId:fixture.owner,policyCheck:changed('no key was switched on')}).activate({bindingId:binding,credentialGeneration:'0'}))
    .rejects.toThrow(`${POLICY_CHANGED}, so no key was switched on.`);
  await keyStoreOpen(fixture.custody);
  await expect(runtimeState(fixture,second)).resolves.not.toEqual({state:'active'});
  // Changed while the step read the ledger and the gateway, after its turn began: refused before the key is unblocked.
  let activationChecks=0;
  await expect(new BudgetNativeActivator(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,
    {designatedOwnerId:fixture.owner,policyCheck:()=>activationChecks++===0?undefined:`${POLICY_CHANGED}, so no key was switched on.`})
    .activate({bindingId:binding,credentialGeneration:'0'})).rejects.toThrow(`${POLICY_CHANGED}, so no key was switched on.`);
  expect(activationChecks).toBe(2);
  await keyStoreOpen(fixture.custody);
  await expect(keyPhases(fixture)).resolves.toContainEqual({agent:second,phase:'bound-closed'});
  await expect(runtimeState(fixture,second)).resolves.not.toEqual({state:'active'});
  await expect(ownerActivator(fixture).activate({bindingId:binding,credentialGeneration:'0'})).resolves.toMatchObject({state:'active'});
  await expect(runtimeState(fixture,second)).resolves.toEqual({state:'active'});
},120_000);

it('re-checks the pinned policy with the key store held before switching keys off or moving the team',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  const {document}=replacedModelSet(),edited=replacedModelSet({utilityInput:'4'}).document,pinned=budgetPolicyDocumentDigest(document as never);
  // The file reads as confirmed when the step starts, and as edited by the time it holds the key store.
  const changing=()=>{let reads=0;return ()=>(reads++===0?document:edited) as never;};
  const before=await keyPhases(fixture);
  await expect(new BudgetKeyReplacement(fixture.financial as never,fixture.custody,changing(),()=>retirer).retire(fixture.ownerAgent,pinned))
    .rejects.toThrow(`${POLICY_CHANGED}, so nothing more was switched off.`);
  await expect(keyPhases(fixture)).resolves.toEqual(before);
  await keyStoreOpen(fixture.custody);
  // With the file left as confirmed, the keys go off; the team move then meets the same late edit.
  const steady=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>document as never,()=>retirer);
  await expect(steady.retire(fixture.ownerAgent,pinned)).resolves.toMatchObject({revoked:1});
  await confirmDeletedAtGateway(fixture);
  await expect(new BudgetKeyReplacement(fixture.financial as never,fixture.custody,changing(),()=>retirer).moveTeam(pinned))
    .rejects.toThrow(`${POLICY_CHANGED}, so the team was not moved.`);
  await keyStoreOpen(fixture.custody);
  await expect(steady.status()).resolves.toMatchObject({team:'old'});
  await expect(steady.moveTeam(pinned)).resolves.toEqual({moved:true});
},120_000);

it('refuses to move the team when the keys still to make would not fit',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  const b=modelSet('synthetic-model-b',undefined,'4');
  await new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>b.document as never,()=>retirer).retire(fixture.ownerAgent);
  await confirmDeletedAtGateway(fixture);
  // The keys are off; the store (a team, a user and one switched-off key) has room for no further record.
  const full=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>b.document as never,()=>retirer,{records:3,bytes:1_048_576});
  await expect(full.status()).resolves.toMatchObject({team:'old',toSwitchOff:[],capacityRefusal:expect.stringContaining('no room for 1 new key')});
  await expect(full.moveTeam()).rejects.toThrow('no room for 1 new key');
  await expect(full.status()).resolves.toMatchObject({team:'old'});
},120_000);

it('reserves no room for a new key of a retired agent, which gets none, and still switches its key off',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  const b=modelSet('synthetic-model-b',undefined,'4');
  await fixture.operator.query("UPDATE agent_definitions SET status='retired' WHERE name=$1",[fixture.ownerAgent]);
  // The store (a team, a user and the active key) has no room for a further record.
  const full=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>b.document as never,()=>retirer,{records:3,bytes:1_048_576});
  await expect(full.status()).resolves.toMatchObject({toSwitchOff:[expect.objectContaining({agent:fixture.ownerAgent})],toIssue:[],capacityRefusal:null});
  await expect(full.retire(fixture.ownerAgent)).resolves.toMatchObject({revoked:1});
  await expect(keyPhases(fixture)).resolves.toEqual([{agent:fixture.ownerAgent,phase:'revoke-pending'}]);
},120_000);

it('counts no new record for a key already recorded under exactly the reviewed policy',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  const b=modelSet('synthetic-model-b',undefined,'4'),c=modelSet('synthetic-model-c',undefined,'5');
  const toB=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>b.document as never,()=>retirer);
  await toB.retire(fixture.ownerAgent);await confirmDeletedAtGateway(fixture);await toB.moveTeam();
  // A run onto B recorded the new key, then stopped before making it. A change to C moved the team past it, and the policy then
  // came back to B: that record is made with its own id, so it needs no new one.
  const binding=id(),definitionHash=(await fixture.operator.query('SELECT hash FROM agent_definitions WHERE name=$1',[fixture.ownerAgent])).rows[0].hash;
  await fixture.custody.withGate(async gate=>{
    const user=gate.inventory().users.find(row=>row.kind==='user')!;
    gate.prepareOperation({bindingId:binding,credentialGeneration:'0',userOwnershipId:user.ownershipId,
      association:{agent:fixture.ownerAgent,incarnation:fixture.incarnation,definitionHash,purposeAlias:'lares-brain'},reviewedPolicy:b.brain},`sk-${'q'.repeat(43)}`);
  });
  await expect(new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>c.document as never,()=>retirer).moveTeam()).resolves.toEqual({moved:true});
  // The store holds a team, a user, the switched-off key and that record: exactly enough.
  const full=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>b.document as never,()=>retirer,{records:4,bytes:1_048_576});
  await expect(full.status()).resolves.toMatchObject({team:'old',capacityRefusal:null});
  await expect(full.moveTeam()).resolves.toEqual({moved:true});
  await expect(full.status()).resolves.toMatchObject({team:'current',capacityRefusal:null,
    toIssue:[{agent:fixture.ownerAgent,aliases:['lares-brain'],recorded:{'lares-brain':{bindingId:binding,credentialGeneration:'0'}}}]});
},120_000);

it('checks the room again with the key store held, right before switching any key off',async()=>{
  const fixture=await startActiveOwnerFixture(),real=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  const b=modelSet('synthetic-model-b',undefined,'4');
  // Room for exactly one more record (a team, a user and the active key are there). Another change takes it after the status
  // check and before the switch-off.
  const racing={retire:async(...args:Parameters<AgentSpendingKeyRetirer['retire']>)=>{
    await fixture.custody.withGate(async gate=>{
      const user=gate.inventory().users.find(row=>row.kind==='user')!;
      gate.prepareOperation({bindingId:id(),credentialGeneration:'0',userOwnershipId:user.ownershipId,
        association:{agent:'neutral-native-other',incarnation:id(),definitionHash:'0'.repeat(64),purposeAlias:'lares-brain'},reviewedPolicy:policy},`sk-${'s'.repeat(43)}`);
    });
    return real.retire(...args);
  }} as unknown as AgentSpendingKeyRetirer;
  const replacement=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>b.document as never,()=>racing,{records:4,bytes:1_048_576});
  await expect(replacement.retire(fixture.ownerAgent)).rejects.toThrow('no room for 1 new key');
  // Nothing was switched off, and the key store is still open.
  expect((await fixture.financial.query("SELECT count(*)::int AS n FROM budget_gateway_bindings WHERE state='active'")).rows[0].n).toBe(1);
  await expect(fixture.custody.withGate(gate=>Promise.resolve(gate.inventory().operations.length))).resolves.toBe(2);
},120_000);

it('refuses a key-store change when the ledger cannot be read for the replacement hold, without stopping the key store',async()=>{
  const fixture=await startActiveOwnerFixture();
  const later=await addLaterAccount(fixture);
  // The database is briefly unavailable for the hold's read, the first thing done with the key store held.
  let failNext=true;
  const flaky=new Proxy(fixture.financial,{get(target,key){
    if(key==='connect'&&failNext){failNext=false;return ()=>Promise.reject(new Error('database briefly unavailable'));}
    const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
  }});
  await expect(fixture.custody.withGate(gate=>replacementHold(flaky as never,gate.inventory()))).resolves.toBe(HOLD_UNREAD);
  failNext=true;
  const store=()=>readFileSync(join(fixture.root,'native','snapshot.json'),'utf8'),before=store();
  resetActions();registerMemberRemovalAction({pool:flaky as never,journal:fixture.journal,designatedOwnerId:fixture.owner,nativeCustody:fixture.custody});
  const error=await runAction('member.remove',{sessionToken:fixture.sessionToken,targetMemberId:later.member},{actor:'native test owner',audit:async()=>{}}).then(()=>undefined,(value:unknown)=>value);
  expect(error).toBeInstanceOf(KeeperRefusedError);expect((error as Error).message).toBe(HOLD_UNREAD);
  // Nothing changed, and the key store is still open: the next try goes ahead.
  expect(store()).toBe(before);
  expect(JSON.parse(readFileSync(join(fixture.root,'native','control.json'),'utf8')).state).toBe('open');
  await expect(runAction('member.remove',{sessionToken:fixture.sessionToken,targetMemberId:later.member},{actor:'native test owner',audit:async()=>{}}))
    .resolves.toMatchObject({removed:true});
},120_000);

it('holds the key store for a replacement under way: only the keys it waits for are made, and every other change is refused, changing nothing',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  const {brain,document}=replacedModelSet(),other='neutral-native-hold-other',fresh='neutral-native-hold-new';
  for(const agent of [other,fresh])await seedAgent(fixture.operator,agent,fixture.incarnation,fixture.owner,fixture.org);
  // Before the change: a second agent of the owner holds a key that is on, and a second person has an account.
  const otherKey=id();
  await expect(ownerProvisioner(fixture).provision(mainRequest(fixture,otherKey,other))).resolves.toMatchObject({state:'bound-closed'});
  await expect(ownerActivator(fixture).activate({bindingId:otherKey,credentialGeneration:'0'})).resolves.toMatchObject({state:'active'});
  // A second person's key is made and not yet switched on.
  const later=await addLaterAccount(fixture),laterKey=id();await grantLaterAgentUse(fixture,later);
  await expect(ownerProvisioner(fixture).provision(mainRequest(fixture,laterKey,later.agent,later.member))).resolves.toMatchObject({state:'bound-closed'});
  const replacement=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>document as never,()=>retirer);
  const waiting=()=>fixture.custody.withGate(gate=>keysAwaitingReplacement(fixture.financial,gate.inventory())).then(set=>set.size);
  const removeLater=()=>{
    resetActions();registerMemberRemovalAction({pool:fixture.financial,journal:fixture.journal,designatedOwnerId:fixture.owner,nativeCustody:fixture.custody});
    return runAction('member.remove',{sessionToken:fixture.sessionToken,targetMemberId:later.member},{actor:'native test owner',audit:async()=>{}});
  };
  const state=async()=>({store:readFileSync(join(fixture.root,'native','snapshot.json'),'utf8'),
    control:JSON.parse(readFileSync(join(fixture.root,'native','control.json'),'utf8')).state,
    bindings:(await fixture.financial.query('SELECT * FROM budget_gateway_bindings ORDER BY id')).rows,
    users:(await fixture.financial.query('SELECT id,status FROM users ORDER BY id')).rows,rows:await financialRows(fixture)});
  const refusedWithoutChange=async(attempt:()=>Promise<unknown>)=>{
    const before=await state(),error=await attempt().then(()=>undefined,(value:unknown)=>value);
    expect(error).toBeInstanceOf(KeeperRefusedError);expect((error as Error).message).toBe(REPLACEMENT_UNDER_WAY);
    expect(await state()).toEqual(before);expect(before.control).toBe('open');
  };
  await expect(waiting()).resolves.toBe(0);

  // The first agent's key is switched off: from here the room checked for its new key is held for it.
  await expect(replacement.retire(fixture.ownerAgent)).resolves.toMatchObject({revoked:1});
  await expect(waiting()).resolves.toBe(1);
  // A key for an agent the replacement does not wait for is neither made nor switched on, an agent deleted meanwhile keeps its
  // keys on, and a person is not removed: each would take room held for the replacement. The key store stays open.
  await refusedWithoutChange(()=>ownerProvisioner(fixture).provision(mainRequest(fixture,id(),fresh)));
  await refusedWithoutChange(()=>ownerActivator(fixture).activate({bindingId:laterKey,credentialGeneration:'0'}));
  await refusedWithoutChange(()=>retirer.retire(other,fixture.incarnation));
  await refusedWithoutChange(()=>removeLater());

  // The replacement itself goes on: the other keys are switched off (the second person's too: made, if never switched on), the
  // team moves, and the waiting keys are made.
  await expect(replacement.retire(other)).resolves.toMatchObject({revoked:1});
  await expect(replacement.retire(later.agent)).resolves.toMatchObject({revoked:1});
  await expect(waiting()).resolves.toBe(3);
  await confirmDeletedAtGateway(fixture);
  await expect(replacement.moveTeam()).resolves.toEqual({moved:true});
  const remade=new BudgetNativeProvisioner(fixture.financial,fixture.journal,fixture.custody,fixture.fake.native,nativeTestTarget,brain,{designatedOwnerId:fixture.owner});
  // One agent at a time, as the command does: a person's next key is made once the one before it is on.
  const first=id(),second=id();
  await expect(remade.provision(mainRequest(fixture,first,fixture.ownerAgent))).resolves.toMatchObject({state:'bound-closed'});
  // Made but not yet switched on, the key is still waited for: the hold stays until the last one is on.
  await expect(waiting()).resolves.toBe(3);
  await refusedWithoutChange(()=>remade.provision(mainRequest(fixture,id(),fresh)));
  await expect(ownerActivator(fixture).activate({bindingId:first,credentialGeneration:'0'})).resolves.toMatchObject({state:'active'});
  await expect(waiting()).resolves.toBe(2);
  await refusedWithoutChange(()=>removeLater());
  await expect(remade.provision(mainRequest(fixture,second,other))).resolves.toMatchObject({state:'bound-closed'});
  await expect(ownerActivator(fixture).activate({bindingId:second,credentialGeneration:'0'})).resolves.toMatchObject({state:'active'});
  const third=id();
  await expect(remade.provision(mainRequest(fixture,third,later.agent,later.member))).resolves.toMatchObject({state:'bound-closed'});
  await expect(ownerActivator(fixture).activate({bindingId:third,credentialGeneration:'0'})).resolves.toMatchObject({state:'active'});
  await expect(waiting()).resolves.toBe(0);
  await expect(replacement.status()).resolves.toMatchObject({team:'current',toSwitchOff:[],toIssue:[],toActivate:[],unsettled:0});

  // Once every key is on again, the key store takes other changes.
  await expect(remade.provision(mainRequest(fixture,id(),fresh))).resolves.toMatchObject({state:'bound-closed'});
  await expect(removeLater()).resolves.toMatchObject({removed:true});
  await expect(retirer.retire(other,fixture.incarnation)).resolves.toMatchObject({revoked:1});
  await verifyFinancialContinuity(fixture.journal,fixture.financial as never);
},180_000);

it('counts a key switched off in the ledger but still on in the key store as unsettled, and moves nothing past it',async()=>{
  const fixture=await startActiveOwnerFixture(),retirer=new AgentSpendingKeyRetirer(fixture.financial as never,fixture.journal,fixture.custody);
  const {document}=replacedModelSet(),replacement=new BudgetKeyReplacement(fixture.financial as never,fixture.custody,()=>document as never,()=>retirer);
  const later=await addLaterAccount(fixture);
  await expect(replacement.status()).resolves.toMatchObject({unsettled:0,toSwitchOff:[expect.objectContaining({agent:fixture.ownerAgent})]});
  // A switch-off stopped after the ledger committed and before the key store recorded it: the key may still be at the gateway.
  await fixture.operator.query("UPDATE budget_gateway_bindings SET state='revoked' WHERE agent=$1",[fixture.ownerAgent]);
  await expect(keyPhases(fixture)).resolves.toEqual([{agent:fixture.ownerAgent,phase:'active'}]);
  await expect(replacement.status()).resolves.toMatchObject({team:'old',toSwitchOff:[],cleanupPending:0,unsettled:1});
  // The team does not move and no key is made beside it; the key store stays open for the recovery commands.
  await expect(replacement.moveTeam()).rejects.toThrow('Some spending keys are still on');
  await expect(replacement.retire(fixture.ownerAgent)).rejects.toThrow('half made or half switched on');
  await expect(replacement.status()).resolves.toMatchObject({team:'old'});
  // The key store is held for it as for any key switched off: no other change takes the room its recovery needs.
  await expect(fixture.custody.withGate(gate=>keysAwaitingReplacement(fixture.financial,gate.inventory())).then(set=>set.size)).resolves.toBe(1);
  resetActions();registerMemberRemovalAction({pool:fixture.financial,journal:fixture.journal,designatedOwnerId:fixture.owner,nativeCustody:fixture.custody});
  await expect(runAction('member.remove',{sessionToken:fixture.sessionToken,targetMemberId:later.member},{actor:'native test owner',audit:async()=>{}}))
    .rejects.toThrow(REPLACEMENT_UNDER_WAY);
  // Still held once its agent is retired and no longer runs that incarnation: the recovery still needs the room.
  await fixture.operator.query("UPDATE agent_definitions SET status='retired' WHERE name=$1",[fixture.ownerAgent]);
  await fixture.operator.query('DELETE FROM agent_resources WHERE name=$1',[fixture.ownerAgent]);
  await expect(fixture.custody.withGate(gate=>keysAwaitingReplacement(fixture.financial,gate.inventory())).then(set=>set.size)).resolves.toBe(1);
  await expect(runAction('member.remove',{sessionToken:fixture.sessionToken,targetMemberId:later.member},{actor:'native test owner',audit:async()=>{}}))
    .rejects.toThrow(REPLACEMENT_UNDER_WAY);
  await keyStoreOpen(fixture.custody);
},120_000);

it('refuses a replacement the key store has no room for, before anything is switched off',()=>{
  const op={kind:'operation',reviewedPolicy:{a:'x'.repeat(3000)}},snapshot={teams:[{}],users:[{}],operations:[op,op]};
  const roomy={records:128,bytes:1_048_576};
  expect(custodyRoomRefusal(snapshot,0)).toBeUndefined();
  // Every key made with a record already there needs no new one, but switching keys off still grows theirs.
  const base=Buffer.byteLength(JSON.stringify(snapshot));
  expect(custodyRoomRefusal(snapshot,0,{keysToSwitchOff:2,limits:{records:128,bytes:base+4096}})).toBeUndefined();
  expect(custodyRoomRefusal(snapshot,0,{keysToSwitchOff:2,limits:{records:128,bytes:base+4095}})).toBe('The spending-key store has no room to switch off 2 keys (it holds 4 of 128 records). Nothing was changed.');
  expect(custodyRoomRefusal(snapshot,2,{limits:{records:6,bytes:1_048_576}})).toBeUndefined();
  expect(custodyRoomRefusal(snapshot,3,{limits:{records:6,bytes:1_048_576}})).toBe('The spending-key store has no room for 3 new keys (it holds 4 of 6 records). Nothing was changed.');
  // Size: each new record is reserved as the largest there plus the whole new policy, and each key switched off grows.
  expect(custodyRoomRefusal(snapshot,1,{limits:{records:128,bytes:base+4000}})).toBeUndefined();
  expect(custodyRoomRefusal(snapshot,1,{newPolicyBytes:5000,limits:{records:128,bytes:base+4000}})).toContain('no room for 1 new key');
  expect(custodyRoomRefusal(snapshot,1,{keysToSwitchOff:2,limits:{records:128,bytes:base+4000}})).toContain('no room for 1 new key');
  expect(custodyRoomRefusal(snapshot,1,{newPolicyBytes:100,keysToSwitchOff:1,limits:roomy})).toBeUndefined();
  // A key made with its record already there adds no record, but that record grows: it is reserved as much as a new one.
  const perRecord=Buffer.byteLength(JSON.stringify(op))+1;
  expect(custodyRoomRefusal(snapshot,0,{keysToComplete:2,limits:{records:4,bytes:base+2*perRecord}})).toBeUndefined();
  expect(custodyRoomRefusal(snapshot,0,{keysToComplete:2,limits:{records:4,bytes:base+2*perRecord-1}}))
    .toBe('The spending-key store has no room to make 2 keys already recorded (it holds 4 of 4 records). Nothing was changed.');
  expect(custodyRoomRefusal(snapshot,1,{keysToComplete:1,limits:{records:5,bytes:base+2*perRecord-1}})).toContain('no room for 1 new key');
});
