import {chmodSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {PostgreSqlContainer,type StartedPostgreSqlContainer} from '@testcontainers/postgresql';
import {Pool} from 'pg';
import {afterAll,beforeAll,expect,it} from 'vitest';
import {consoleSourceTransaction,noteBudgetFinancialChange,type SourcePool} from '@lares/agent-kit/console-source-transaction';
import {JournalBudgetFinancialWriter} from '../lib/budget-financial-writer.js';
import {HostFinancialJournal} from '../lib/financial-journal.js';
import {prepareFinancialCustody} from '../lib/financial-continuity.js';
import {provisionBudgetAccounts} from '../lib/budget-account-provisioning.js';
import {BudgetNativeCustodyStore,type BudgetNativeReviewedPolicy,type NativeOperation} from '../lib/budget-native-custody.js';
import {AgentSpendingKeyRetirer} from '../lib/budget-agent-retirement.js';
import {cleanupOneNativeCredential} from '../lib/budget-native-cleanup.js';
import {quiet} from './helpers/quiet-pool.js';
import {platformTestJournalLock,testJournalUid} from './helpers/financial-journal.js';
import {nativeTestPolicy,nativeTestTarget} from './helpers/native-cleanup.js';

let accounts:{id:string;installation_account_id:string},nativeDirectory:string;
let container:StartedPostgreSqlContainer,pool:Pool,journal:HostFinancialJournal,directory:string,native:BudgetNativeCustodyStore;
const roots:string[]=[];
const nativeOptions={ownershipUid:testJournalUid,ownershipGid:process.getgid!(),lock:platformTestJournalLock};
beforeAll(async()=>{
  container=await new PostgreSqlContainer('pgvector/pgvector:pg16').start();pool=quiet(new Pool({connectionString:container.getConnectionUri(),max:2,connectionTimeoutMillis:3000}));
  const sqlDir=new URL('../../box/sql/',import.meta.url);
  for(const name of readdirSync(sqlDir).filter(name=>/^\d{3}_.*\.sql$/.test(name)).sort())await pool.query(readFileSync(new URL(name,sqlDir),'utf8'));
  await pool.query("INSERT INTO orgs(id,display_name) VALUES('retire-org','Retire')");
  await pool.query("INSERT INTO users(id,display_name,org_id,org_role,status) VALUES('retire-member','Retire member','retire-org','member','active')");
  await pool.query("INSERT INTO member_provider_identities(member_id,issuer,subject,tenant_id) VALUES('retire-member','https://identity.example.invalid','retire','tenant')");
  await pool.query("INSERT INTO org_member_policy(user_id,spend_cap_usd_month) VALUES('retire-member',30)");
  const root=mkdtempSync(join(realpathSync(tmpdir()),'lares-agent-retirement-'));chmodSync(root,0o700);roots.push(root);directory=join(root,'financial');
  const client=await pool.connect();try{await prepareFinancialCustody(directory,client,{ownershipUid:testJournalUid,lock:platformTestJournalLock});}finally{client.release();}
  journal=HostFinancialJournal.openExisting(directory,{ownershipUid:testJournalUid,lock:platformTestJournalLock,requirePrepared:true});
});
afterAll(async()=>{try{native?.close();}catch{}try{journal?.close();}catch{}if(pool)await pool.end();if(container)await container.stop();for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});


const policy:BudgetNativeReviewedPolicy=nativeTestPolicy();
let counter=0;
/** One bound, active spending key for (agent, incarnation), exactly as provisioning leaves it. */
async function bind(agent:string,incarnation:string,alias='lares-brain',bindIt=true):Promise<NativeOperation>{
  const secret=`sk-${String(++counter).padStart(43,'k')}`,fingerprint=createHash('sha256').update(secret).digest('hex');
  let operation!:NativeOperation;
  await native.withGate(async gate=>{
    let team=gate.reserveTeam(accounts.installation_account_id,nativeTestTarget,policy),user=gate.reserveUser(accounts.id,team.ownershipId,policy);
    if(team.createAttempt==='not-attempted'){gate.claimTeamCreate(team.ownershipId);gate.verifyTeamCreated(team.ownershipId);}
    team=gate.reserveTeam(accounts.installation_account_id,nativeTestTarget,policy);user=gate.reserveUser(accounts.id,team.ownershipId,policy);
    if(user.userCreateAttempt==='not-attempted'){gate.claimUserCreate(user.ownershipId);gate.verifyUserCreated(user.ownershipId);}
    user=gate.reserveUser(accounts.id,team.ownershipId,policy);if(user.membershipCreateAttempt==='not-attempted'){gate.claimMembershipCreate(user.ownershipId);gate.verifyMembershipCreated(user.ownershipId);}
    user=gate.reserveUser(accounts.id,team.ownershipId,policy);
    operation=gate.prepareOperation({bindingId:randomUUID(),credentialGeneration:'0',userOwnershipId:user.ownershipId,
      association:{agent,incarnation,definitionHash:'c'.repeat(64),purposeAlias:'lares-brain'},reviewedPolicy:policy},secret);
    gate.beginProvisioning(operation.operationId);gate.claimKeyCreate(operation.operationId);
    // A key whose creation outcome is not yet known: it may exist at the gateway with no ledger binding.
    if(!bindIt)return;
    gate.verifyKeyCreated(operation.operationId);gate.recordNativeBlockedVerification(operation.operationId);
    await new JournalBudgetFinancialWriter(journal).runWithReceipt('provision',boundary=>consoleSourceTransaction(pool as unknown as SourcePool,async db=>{
      await db.query(`INSERT INTO budget_gateway_bindings(id,installation_account_id,member_account_id,live_member_id,endpoint_hash,credential_generation,key_fingerprint,agent,incarnation,native_team,native_user,purpose_alias,profile_hash,maximum_liability,state,pricing_profile)
        VALUES($1,$2,$3,'retire-member',$4,0,$5,$6,$7,$8,$9,$10,$11,$12,'active',$13)`,[operation.bindingId,accounts.installation_account_id,accounts.id,nativeTestTarget.hash,fingerprint,
        agent,incarnation,team.ownershipId,user.ownershipId,`${alias}-${counter}`,policy.pricing.capabilityHash,policy.maximumLiability,policy.pricing]);
      noteBudgetFinancialChange(db,'budget_gateway_bindings',operation.bindingId);
    },boundary),receipt=>{gate.linkFinancialOperation(operation.operationId,receipt.operationId,receipt.journalId);gate.recordBoundClosed(operation.operationId,receipt);return undefined;});
  });
  return operation;
}
const active=async(agent?:string)=>Number((await pool.query(`SELECT count(*) AS n FROM budget_gateway_bindings WHERE member_account_id=$1 AND state='active' AND ($2::text IS NULL OR agent=$2)`,[accounts.id,agent??null])).rows[0].n);
const phases=()=>native.withGate(async gate=>gate.inventory().operations.filter((row):row is NativeOperation=>row.kind==='operation'));

it('switches off one agent identity\'s keys and nothing else, journal and key store first',async()=>{
  await provisionBudgetAccounts(pool as unknown as SourcePool,journal,{installationCap:'100',memberIds:['retire-member']});
  accounts=(await pool.query("SELECT id,installation_account_id FROM budget_accounts WHERE live_member_id='retire-member'")).rows[0];
  nativeDirectory=join(roots[0]!,'native');native=BudgetNativeCustodyStore.createNew(nativeDirectory,nativeOptions);
  const first=randomUUID(),second=randomUUID(),other=randomUUID();
  const doomed=[await bind('helper-one',first),await bind('helper-one',first)],again=await bind('helper-one',second),sibling=await bind('helper-two',other);
  expect(await active()).toBe(4);
  // No gateway is configured, so the gateway step cannot finish: the ledger and key store must still be done.
  const result=await new AgentSpendingKeyRetirer(pool,journal,native).retire('helper-one',first);
  expect(result).toEqual({revoked:2,gateway:{status:'blocked',remaining:2}});
  expect(await active()).toBe(2);
  expect(await active('helper-two')).toBe(1);
  const states=await pool.query("SELECT id,state FROM budget_gateway_bindings ORDER BY id");
  for(const op of doomed)expect(states.rows.find(row=>row.id===op.bindingId)?.state).toBe('revoked');
  expect(states.rows.find(row=>row.id===again.bindingId)?.state).toBe('active');
  expect(states.rows.find(row=>row.id===sibling.bindingId)?.state).toBe('active');
  const ops=await phases();
  for(const op of doomed)expect(ops.find(row=>row.operationId===op.operationId)).toMatchObject({phase:'revoke-pending',plaintext:'removed',nativeDeletion:'unverified',revocationReceipt:{operation:'agent-retire'}});
  for(const op of [again,sibling])expect(ops.find(row=>row.operationId===op.operationId)).toMatchObject({phase:'bound-closed',plaintext:'present'});
  expect(readdirSync(nativeDirectory)).not.toContain(`${doomed[0]!.operationId}.key`);
  const records=readFileSync(join(directory,'journal.jsonl'),'utf8').trimEnd().split('\n').map(line=>JSON.parse(line).record);
  expect(records.filter(record=>record.kind==='begin').at(-1)).toMatchObject({operation:'agent-retire'});
  // The failed gateway step leaves exactly what the existing cleanup command picks up: nothing is forgotten.
  await expect(native.withGate(gate=>cleanupOneNativeCredential(gate,{gatewayUrl:undefined,masterKeyFile:undefined}))).resolves.toEqual({status:'blocked',remaining:2});
  // A repeat finds nothing active and does not touch the journal again.
  const before=readFileSync(join(directory,'journal.jsonl'),'utf8');
  await expect(new AgentSpendingKeyRetirer(pool,journal,native).retire('helper-one',first)).resolves.toEqual({revoked:0,gateway:{status:'blocked',remaining:2}});
  expect(readFileSync(join(directory,'journal.jsonl'),'utf8')).toBe(before);
  await expect(new AgentSpendingKeyRetirer(pool,journal,native).retire('helper-three',randomUUID())).resolves.toEqual({revoked:0,gateway:{status:'complete',remaining:0}});
});

it('keeps a person under ten keys across repeated delete and recreate of the same agent name',async()=>{
  const keeper=new AgentSpendingKeyRetirer(pool,journal,native),before=await active();
  // Two keys each cycle: without the change six cycles would leave twelve active keys, past the limit of ten.
  for(let cycle=0;cycle<6;cycle++){const incarnation=randomUUID();await bind('helper-cycle',incarnation);await bind('helper-cycle',incarnation);await keeper.retire('helper-cycle',incarnation);}
  expect(await active()).toBe(before);
  const live=randomUUID();await bind('helper-cycle',live);await bind('helper-cycle',live);
  expect(await active()).toBe(before+2);
  expect(await active()).toBeLessThan(10);
});

it('does not call a retry complete when the ledger revoked a key the key store never recorded',async()=>{
  const incarnation=randomUUID(),operation=await bind('helper-stalled',incarnation);
  // The ledger commit happened, then keeper stopped before the key store was told.
  await pool.query("UPDATE budget_gateway_bindings SET state='revoked' WHERE id=$1",[operation.bindingId]);
  const result=await new AgentSpendingKeyRetirer(pool,journal,native).retire('helper-stalled',incarnation);
  expect(result).toEqual({revoked:0,gateway:{status:'blocked',remaining:null}});
  expect((await phases()).find(row=>row.operationId===operation.operationId)).toMatchObject({phase:'bound-closed',plaintext:'present'});
});

it('does not call a retry complete when a key may exist at the gateway with no ledger binding',async()=>{
  const incarnation=randomUUID(),operation=await bind('helper-unbound',incarnation,'lares-brain',false);
  expect((await phases()).find(row=>row.operationId===operation.operationId)).toMatchObject({phase:'provisioning',plaintext:'present'});
  const result=await new AgentSpendingKeyRetirer(pool,journal,native).retire('helper-unbound',incarnation);
  expect(result).toEqual({revoked:0,gateway:{status:'blocked',remaining:null}});
});
