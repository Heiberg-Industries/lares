import {chmodSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {PostgreSqlContainer,type StartedPostgreSqlContainer} from '@testcontainers/postgresql';
import {Pool} from 'pg';
import {afterAll,beforeAll,expect,it} from 'vitest';
import {quiet} from './helpers/quiet-pool.js';
import {platformTestJournalLock,testJournalUid} from './helpers/financial-journal.js';
import {resetActions,runAction} from '../lib/actions.js';
import {auditor} from '../lib/audit.js';
import {provisionBudgetAccounts} from '../lib/budget-account-provisioning.js';
import {NativeCustodyBusy} from '../lib/budget-native-custody.js';
import {readAgentStartStatus,readAgentsWithOwnKey,registerBudgetAgentStartActions,type AgentStartStatus} from '../lib/budget-agent-start.js';
import {HostFinancialJournal} from '../lib/financial-journal.js';
import {prepareFinancialCustody} from '../lib/financial-continuity.js';
import {provisionEngineDatabasePrivileges} from '../../box/lib/database-privileges.js';

const database='budget_agent_start',agent='my-agent',incarnation=randomUUID();
const owner='start-owner',person='start-person',stranger='start-stranger',org='start-org';
const passwords={application:Buffer.from('agent-start-app-role-test-password-0001'),financial:Buffer.from('agent-start-financial-role-test-password'),outsideCustody:Buffer.from('agent-start-outside-role-test-password01')};
let container:StartedPostgreSqlContainer,selected:Pool,financial:Pool,journal:HostFinancialJournal,root:string;
const pools:Pool[]=[];

function poolFor(user?:string,password?:Buffer):Pool{
  const uri=new URL(container.getConnectionUri());
  if(user){uri.username=user;uri.password=password!.toString('ascii');}
  const pool=quiet(new Pool({connectionString:uri.toString(),max:3,connectionTimeoutMillis:3000}));pools.push(pool);return pool;
}
const status=(member?:string)=>runAction('budget.agent-start-status',{agent,...(member?{member}:{})},context(),{host:true}) as Promise<AgentStartStatus>;
const context=()=>({actor:'host',audit:auditor(selected)});
const limitOf=async(id:string)=>(await selected.query('SELECT spend_cap_usd_month::text AS cap FROM org_member_policy WHERE user_id=$1',[id])).rows[0]?.cap;

beforeAll(async()=>{
  container=await new PostgreSqlContainer('pgvector/pgvector:pg16').withDatabase(database).start();
  selected=poolFor();
  const sqlDir=new URL('../../box/sql/',import.meta.url);
  for(const name of readdirSync(sqlDir).filter(name=>/^\d{3}_.*\.sql$/.test(name)).sort())
    await selected.query(readFileSync(new URL(name,sqlDir),'utf8'));
  const operator=await selected.connect();
  try{await provisionEngineDatabasePrivileges(operator,{expectedDatabase:database,passwords});}finally{operator.release();}
  // The action runs with the keeper's real financial login, so a missing grant fails here.
  financial=poolFor('lares_financial',passwords.financial);

  await selected.query("INSERT INTO orgs(id,display_name) VALUES($1,'Agent start test')",[org]);
  for(const [id,role,email] of [[owner,'owner','owner@example.test'],[person,'member','Person@example.test'],[stranger,'member','stranger@example.test']]){
    await selected.query("INSERT INTO users(id,display_name,org_id,org_role,status,primary_email) VALUES($1,$1,$2,$3,'active',$4)",[id,org,role,email]);
  }
  // The installer gives the owner a policy row with no limit; an invited person starts without a row.
  await selected.query('INSERT INTO org_member_policy(user_id) VALUES($1)',[owner]);
  for(const id of [owner,person])
    await selected.query("INSERT INTO member_provider_identities(member_id,issuer,subject,tenant_id) VALUES($1,'https://identity.example.invalid',$1,'tenant')",[id]);
  const definition={name:agent,role:'chief-of-staff',model:'lares-brain',grants:[]},hash='a'.repeat(64);
  await selected.query("INSERT INTO agent_definitions(name,definition,hash,status) VALUES($1,$2::jsonb,$3,'valid')",[agent,JSON.stringify(definition),hash]);
  await selected.query("INSERT INTO agent_resources(name,address,workflow_database,ownership,ownership_token,runtime_control_token,state,pending) VALUES($1,'172.30.0.9','wf','owned',$2,$2,'ready',false)",[agent,incarnation]);

  root=mkdtempSync(join(realpathSync(tmpdir()),'lares-agent-start-'));chmodSync(root,0o700);
  const directory=join(root,'journal'),options={ownershipUid:testJournalUid,lock:platformTestJournalLock},connection=await selected.connect();
  try{await prepareFinancialCustody(directory,connection,options);}finally{connection.release();}
  journal=HostFinancialJournal.openExisting(directory,{...options,requirePrepared:true});
  resetActions();
  registerBudgetAgentStartActions({pool:financial,designatedOwnerId:owner});
},120_000);
afterAll(async()=>{
  resetActions();journal?.close();
  await Promise.allSettled(pools.map(pool=>pool.end()));
  await container?.stop();
  if(root)rmSync(root,{recursive:true,force:true});
});

it('stays reachable only from the host command',async()=>{
  await expect(runAction('budget.agent-start-status',{agent},{actor:'owner@example.test',audit:auditor(selected)},{host:false})).rejects.toThrow(/host command/);
  await expect(runAction('budget.apply-default-member-limit',{memberId:person,monthlyLimit:'15'},{actor:'owner@example.test',audit:auditor(selected)},{host:false})).rejects.toThrow(/host command/);
});

it('reads a not-yet-started agent and the owner by default',async()=>{
  expect(await status()).toEqual({
    agent:{status:'valid',model:'lares-brain',incarnation,state:'ready',pending:false,pendingReason:null,owned:true},
    member:{id:owner,active:true,verified:true,limit:null,canUse:false},
    installation:null,account:null,binding:null,bindings:[],owner:true,
  });
});

it('finds a person by exact email in any case or by id, and says when nobody matches',async()=>{
  expect((await status('person@EXAMPLE.test')).member?.id).toBe(person);
  expect((await status(person)).member?.id).toBe(person);
  expect((await status('nobody@example.test')).member).toBeNull();
  expect((await status(stranger)).member).toMatchObject({verified:false,canUse:false});
});

it('reports an agent that does not exist',async()=>{
  const missing=await runAction('budget.agent-start-status',{agent:'no-such-agent'},context(),{host:true}) as AgentStartStatus;
  expect(missing.agent).toBeNull();
  expect(missing.member?.canUse).toBe(false);
});

it('applies the default limit only to a person without one',async()=>{
  await expect(runAction('budget.apply-default-member-limit',{memberId:person,monthlyLimit:'15'},context(),{host:true})).resolves.toEqual({saved:true});
  expect(await limitOf(person)).toBe('15');
  await expect(runAction('budget.apply-default-member-limit',{memberId:person,monthlyLimit:'99'},context(),{host:true})).resolves.toEqual({saved:false});
  expect(await limitOf(person)).toBe('15');
  expect((await status(person)).member?.limit).toBe('15');
});

it('refuses an amount the ledger would not store as written',async()=>{
  for(const monthlyLimit of ['0','12.50','ten'])
    await expect(runAction('budget.apply-default-member-limit',{memberId:owner,monthlyLimit},context(),{host:true}),monthlyLimit).rejects.toThrow(/invalid/);
  expect(await limitOf(owner)).toBeNull();
});

it('sees access, the account and the binding once they exist',async()=>{
  // Adoption's own rules are the grant store's tests; this is the row it leaves.
  await selected.query('INSERT INTO agent_access(agent_name,owner_member_id,organisation_id) VALUES($1,$2,$3)',[agent,owner,org]);
  expect((await status()).member?.canUse).toBe(true);
  expect((await status(person)).member?.canUse).toBe(false);
  await runAction('budget.apply-default-member-limit',{memberId:owner,monthlyLimit:'15'},context(),{host:true});
  await provisionBudgetAccounts(selected,journal,{installationCap:'100',memberIds:[owner]});
  const provisioned=await status();
  expect(provisioned.installation).toEqual({state:'closed'});
  expect(provisioned.account).toEqual({state:'closed'});
  expect(provisioned.binding).toBeNull();

  const accounts=(await selected.query(`SELECT id,installation_account_id FROM budget_accounts WHERE kind='member' AND live_member_id=$1`,[owner])).rows[0];
  const bindingId=randomUUID(),fingerprint='b'.repeat(64),connection=await selected.connect();
  try{
    // The binding's own writer needs a real gateway; only the read is under test here.
    await connection.query("SET session_replication_role=replica");
    await connection.query(`INSERT INTO budget_gateway_bindings(id,installation_account_id,member_account_id,live_member_id,endpoint_hash,credential_generation,key_fingerprint,agent,incarnation,native_team,native_user,purpose_alias,profile_hash,maximum_liability,state)
      VALUES($1,$2,$3,$4,$5,0,$6,$7,$8,'team','user','lares-brain',$5,1,'active')`,[bindingId,accounts.installation_account_id,accounts.id,owner,'c'.repeat(64),fingerprint,agent,incarnation]);
  }finally{await connection.query("SET session_replication_role=DEFAULT");connection.release();}
  expect((await status()).binding).toEqual({id:bindingId,credentialGeneration:'0'});
  expect((await status()).bindings).toEqual([{id:bindingId,credentialGeneration:'0',alias:'lares-brain',active:null}]);
  // More keys on the same agent: all are listed, the agent's own model name first, and "binding" stays that one.
  const writerId=randomUUID(),gateId=randomUUID(),second=await selected.connect();
  try{
    await second.query("SET session_replication_role=replica");
    for(const [id,alias,print] of [[writerId,'lares-writer','d'.repeat(64)],[gateId,'lares-gate','e'.repeat(64)]])
      await second.query(`INSERT INTO budget_gateway_bindings(id,installation_account_id,member_account_id,live_member_id,endpoint_hash,credential_generation,key_fingerprint,agent,incarnation,native_team,native_user,purpose_alias,profile_hash,maximum_liability,state)
        VALUES($1,$2,$3,$4,$5,0,$6,$7,$8,'team','user',$9,$5,1,'active')`,[id,accounts.installation_account_id,accounts.id,owner,'c'.repeat(64),print,agent,incarnation,alias]);
  }finally{await second.query("SET session_replication_role=DEFAULT");second.release();}
  const several=await status();
  expect(several.binding).toEqual({id:bindingId,credentialGeneration:'0'});
  expect(several.bindings.map(row=>row.alias)).toEqual(['lares-brain','lares-gate','lares-writer']);
  expect(several.owner).toBe(true);
  expect((await status(person)).owner).toBe(false);
  // With the keeper's own records, each key says whether it has been opened for spending.
  const read=(phases:Map<string,string>|undefined)=>readAgentStartStatus(financial,{agent},owner,async()=>phases);
  expect((await read(new Map([[bindingId,'active'],[writerId,'bound-closed']]))).bindings.map(row=>[row.alias,row.active]))
    .toEqual([['lares-brain',true],['lares-gate',null],['lares-writer',false]]);
  expect((await read(undefined)).bindings.map(row=>row.active)).toEqual([null,null,null]);
  expect((await readAgentStartStatus(financial,{agent},owner,async()=>{throw new Error('custody unavailable');})).bindings.map(row=>row.active)).toEqual([null,null,null]);
  // A busy store is told apart from a fault: only the busy one sets the flag.
  const busy=await readAgentStartStatus(financial,{agent},owner,async()=>{throw new NativeCustodyBusy();});
  expect(busy.bindings.map(row=>row.active)).toEqual([null,null,null]);
  expect(busy.keyStoreBusy).toBe(true);
  expect((await read(undefined)).keyStoreBusy).toBeUndefined();
  expect((await readAgentStartStatus(financial,{agent},owner,async()=>{throw new Error('custody unavailable');})).keyStoreBusy).toBeUndefined();
  // A limit is part of the account once it exists: the default must not touch it.
  await expect(runAction('budget.apply-default-member-limit',{memberId:owner,monthlyLimit:'99'},context(),{host:true})).resolves.toEqual({saved:false});
  expect(await limitOf(owner)).toBe('15');
});

it('tells the host which agents pay with their own key and the model names each uses, on the financial login only',async()=>{
  const ask=()=>runAction('budget.agents-with-own-key',{},context(),{host:true});
  expect(await ask()).toEqual({agents:[]});
  const other=randomUUID();
  for(const [name,state] of [['own-key','valid'],['own-key-two','valid'],['shared-key','valid'],['gone-agent','retired']])
    await selected.query("INSERT INTO agent_definitions(name,definition,hash,status) VALUES($1,$2::jsonb,'h',$3)",[name,JSON.stringify({model:'lares-brain'}),state]);
  for(const [name,state] of [['own-key','active'],['own-key-two','active'],['gone-agent','active'],['shared-key','candidate']])
    await selected.query("INSERT INTO agent_provider_keys(agent,revision,state,set_by) VALUES($1,$2,$3,'host')",[name,randomUUID(),state]);
  // Only the columns the question reads matter here, so the ledger's own links are left out.
  const db=await selected.connect();
  try{
    await db.query('BEGIN');await db.query("SET LOCAL session_replication_role='replica'");
    for(const [name,alias,state] of [['own-key','lares-utility','active'],['own-key','lares-gate','revoked'],['shared-key','lares-writer','active']])
      await db.query(`INSERT INTO budget_gateway_bindings(id,installation_account_id,member_account_id,live_member_id,endpoint_hash,credential_generation,
        key_fingerprint,agent,incarnation,purpose_alias,profile_hash,maximum_liability,state) VALUES($1,$2,$2,$3,$4,0,$4,$5,$2,$6,$4,1,$7)`,
        [randomUUID(),other,owner,'a'.repeat(64),name,alias,state]);
    await db.query('COMMIT');
    expect(await ask()).toEqual({agents:[{name:'own-key',aliases:['lares-brain','lares-utility']},{name:'own-key-two',aliases:['lares-brain']}]});
  }finally{
    await db.query('ROLLBACK');await db.query("SET session_replication_role='replica'");
    await db.query('DELETE FROM budget_gateway_bindings WHERE installation_account_id=$1',[other]);
    await db.query("SET session_replication_role='origin'");db.release();
    await selected.query("DELETE FROM agent_provider_keys");
    await selected.query("DELETE FROM agent_definitions WHERE name IN('own-key','own-key-two','shared-key','gone-agent')");
  }
  await expect(runAction('budget.agents-with-own-key',{},{actor:'owner@example.test',audit:auditor(selected)},{host:false})).rejects.toThrow(/host command/);
  // The keeper's ordinary login may not read the spending keys, which is why the question runs on the financial one.
  await expect(readAgentsWithOwnKey(poolFor('lares_app',passwords.application))).rejects.toThrow(/permission denied/);
});
