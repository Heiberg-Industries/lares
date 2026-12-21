import { existsSync,mkdtempSync,mkdirSync,readdirSync,readFileSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { PostgreSqlContainer,type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { quiet } from './helpers/quiet-pool.js';
import { beforeAll,afterAll,beforeEach,it,expect,vi } from 'vitest';
import { AgentLifecycle, NATIVE_KEY_STORE_BUSY } from '../lib/lifecycle.js';
import { CONNECTORS, connectorById } from '../lib/connectors.js';
import { ConnectorSettings } from '../lib/connector-settings.js';
import { withDefinitionNamespace } from '../lib/definition-namespace.js';
import { WorkflowStorage } from '../lib/workflow-storage.js';
import type { WorkflowDatabaseConnections, WorkflowPrivilegeContract } from '../lib/workflow-storage.js';
import type { LifecycleConfig } from '../lib/lifecycle-config.js';
import { AgentNotHealthyError, NoOwnedContainerError, type DockerBoundary } from '../lib/docker.js';
import { parse } from 'yaml';
import { credentialRecordSchema, initialCredentialRecord } from '../lib/credential-state.js';
import { definitionSchema, hashOf, loadDefinition } from '@lares/agent-kit/definition';
import { PgGrantStore } from '@lares/agent-kit/grant-store';
import { deployedToolsFor } from '@lares/agent-kit/persona';
import { registerDefinitionActions } from '../lib/definitions.js';
import { resetActions, runAction } from '../lib/actions.js';
import { createHash } from 'node:crypto';
const repo=resolve('../..'), image='example/image@sha256:'+'a'.repeat(64);
let pg:StartedPostgreSqlContainer,pool:Pool,adminPool:Pool,root:string,config:LifecycleConfig,events:string[],started:string[],fail:string|undefined;
const definition:any={...JSON.parse(readFileSync(join(repo,'packages/agent-kit/templates/creative/agent.json'),'utf8')),name:'bookkeeper',role:'creative',doors:[],grants:[]};
const step=async(s:string)=>{events.push(s);if(fail===s)throw new Error('injected '+s);};
const docker:DockerBoundary={inventory:async()=>['172.18.0.1','172.18.0.20','172.18.0.21'],config:()=>step('config'),start:(n,address)=>{started.push(address);return step('start:'+n);},stop:n=>step('stop:'+n),remove:n=>step('remove:'+n),validateSquid:()=>step('parse-squid'),reloadSquid:()=>step('reload-squid'),firewall:(_s,check)=>step(check?'parse-nft':'apply-nft')};
const testWorkflowConnections:WorkflowDatabaseConnections={
 provisioner:database=>{const url=new URL(pg.getConnectionUri());url.username='lares_workflow_provisioner';url.password='test-only-provisioner';url.pathname=`/${database}`;return quiet(new Pool({connectionString:url.toString()}));},
 runtime:database=>{const url=new URL(pg.getConnectionUri());url.username='lares_workflow';url.password='test-only-workflow';url.pathname=`/${database}`;return quiet(new Pool({connectionString:url.toString()}));},
};
const testWorkflowPrivileges:WorkflowPrivilegeContract={
 apply:async()=>{},verify:async()=>{},
 assertProvisioner:async(client,database,owner)=>{const r=await client.query('SELECT current_user,session_user,current_database(),rolcreatedb,rolcreaterole,rolsuper,pg_has_role(current_user,$1,\'MEMBER\') AS member FROM pg_roles WHERE rolname=current_user',[owner]);const x=r.rows[0];if(x?.current_user!=='lares_workflow_provisioner'||x.session_user!=='lares_workflow_provisioner'||x.current_database!==database||!x.rolcreatedb||x.rolcreaterole||x.rolsuper||!x.member)throw new Error(`test workflow provisioner identity mismatch ${JSON.stringify(x)}`);},
 assertRuntime:async(client,database,owner)=>{const r=await client.query('SELECT current_user,session_user,current_database(),rolcreatedb,rolcreaterole,rolsuper,rolbypassrls,pg_has_role(current_user,$1,\'MEMBER\') AS member FROM pg_roles WHERE rolname=current_user',[owner]);const x=r.rows[0];if(x?.current_user!=='lares_workflow'||x.session_user!=='lares_workflow'||x.current_database!==database||x.rolcreatedb||x.rolcreaterole||x.rolsuper||x.rolbypassrls||x.member)throw new Error('test workflow runtime identity mismatch');},
};
const lifecycle=()=>new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets')},docker,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
it('credential reconciliation preserves applied definitions, grants, unrelated bindings and durable disconnect', async () => {
 const l=lifecycle(); await l.create('bookkeeper',definition);
 const notion=join(root,'secrets/notion-token'), other=join(root,'secrets/other-key');
 writeFileSync(notion,'synthetic-notion');writeFileSync(other,'unrelated');
 writeFileSync(config.runtime.passwordFile,'synthetic-db');writeFileSync(config.runtime.gatewayKeys.bookkeeper!,'synthetic-gateway');
 config.bindings={bookkeeper:{role:'creative',environment:{},mounts:[],secrets:{NOTION_TOKEN_FILE:notion,EVE_ROUTE_PASSWORD_FILE:other}}};
 const revision='11111111-1111-4111-8111-111111111111';
 let state:any={...initialCredentialRecord(),activeRevision:revision,effectiveRevision:revision,activationIntent:{targetRevision:revision}};
 l.setCredentialState(async()=>state); const before=await l.storage.row('bookkeeper');
 const start=vi.spyOn(docker,'start'); events=[];
 await l.credentialPreflight(['bookkeeper']); await l.reconcileCredential('bookkeeper',revision);
 expect(start).toHaveBeenLastCalledWith('bookkeeper',before.address,true);
 let service=parse(readFileSync(config.composeFile,'utf8')).services['lares-bookkeeper'];
 expect(service.labels['lares.notion-revision']).toBe(revision);
 expect(service.environment.NOTION_TOKEN_FILE).toBe('/run/secrets/notion-token');
 state={...state,effectiveRevision:null,activationIntent:{targetRevision:null}};
 await l.reconcileCredential('bookkeeper',null); rmSync(notion);
 state={...initialCredentialRecord(),phase:'disconnected',effectiveRevision:null};
 await l.prepare('bookkeeper',definition,false); await l.reconcile('bookkeeper',definition);
 service=parse(readFileSync(config.composeFile,'utf8')).services['lares-bookkeeper'];
 expect(service.labels['lares.notion-revision']).toBe('disconnected'); expect(service.environment.NOTION_TOKEN_FILE).toBeUndefined();
 expect(service.environment.EVE_ROUTE_PASSWORD_FILE).toBe('/run/secrets/eve-route-password');
 expect((await l.storage.row('bookkeeper')).applied_definition).toEqual(before.applied_definition);
 expect(readFileSync(other,'utf8')).toBe('unrelated');
 state={...state,effectiveRevision:null,activationIntent:{targetRevision:null}};
 start.mockRejectedValueOnce(new AgentNotHealthyError());
 await expect(l.reconcileCredential('bookkeeper',null)).rejects.toBeInstanceOf(AgentNotHealthyError);
 start.mockRestore();
});
it('applies a save at once when nothing in it needs a restart, and never while a change waits for Apply',async()=>{
 const l=lifecycle(); await l.create('bookkeeper',definition);
 const applied=async()=>(await l.storage.row('bookkeeper')).applied_definition;
 // Without a budget key the model name is read again for each conversation too, so it is live like the rest.
 const edited={...definition,description:'Edited without a restart',model:'another-model'};
 events=[];expect(await l.saved('bookkeeper',edited)).toEqual({pending:false,reason:null});
 expect(events).not.toContain('stop:bookkeeper');expect(await applied()).toEqual(edited);
 // A change waiting for Apply (here: a recovery that failed) keeps the applied definition, and so does every
 // save after it until Apply runs: a waiting change never takes effect early.
 await pool.query("UPDATE agent_resources SET pending=true,pending_reason='Apply connection changes (restarts agent)' WHERE name='bookkeeper'");
 const later={...edited,description:'Saved while a change waits'};
 expect(await l.saved('bookkeeper',later)).toEqual({pending:true,reason:'Apply connection changes (restarts agent)'});
 expect(await applied()).toEqual(edited);
 await l.reconcile('bookkeeper',later);expect(await applied()).toEqual(later);
});
it('mounts the managed key only into a granted chief of staff, only when a key revision exists, and never invents a binding',async()=>{
 const chief:any={...JSON.parse(readFileSync(join(repo,'packages/agent-kit/templates/chief-of-staff/agent.json'),'utf8')),name:'bookkeeper',role:'chief-of-staff',doors:[],grants:[]};
 const notion=join(root,'secrets/notion-token'); writeFileSync(notion,'synthetic-notion');
 writeFileSync(config.runtime.passwordFile,'synthetic-db');writeFileSync(config.runtime.gatewayKeys.bookkeeper!,'synthetic-gateway');
 const revision='22222222-2222-4222-8222-222222222222';
 const record=(over:any)=>({...initialCredentialRecord(),phase:'applied',activeRevision:revision,...over});
 const grants=[{agent:'bookkeeper',purposes:['clipping']}];
 const compose=()=>parse(readFileSync(config.composeFile,'utf8')).services['lares-bookkeeper'];
 // No base binding at all: refuse rather than invent one.
 let l=lifecycle(); l.setCredentialState(async()=>record({grants}));
 await expect(l.create('bookkeeper',chief)).rejects.toThrow('runtime binding');
 await pool.query('UPDATE agent_definitions SET definition=$1::jsonb WHERE name=$2',[JSON.stringify(chief),'bookkeeper']);
 config.bindings={bookkeeper:{role:'chief-of-staff',environment:{},mounts:[],secrets:{}}};
 // Not granted: no key.
 l=lifecycle(); l.setCredentialState(async()=>record({})); await l.create('bookkeeper',chief);
 expect(compose().environment.NOTION_TOKEN_FILE).toBeUndefined();
 // Granted with a revision: the managed active file is mounted.
 l=lifecycle(); l.setCredentialState(async()=>record({grants,effectiveRevision:revision}));
 await l.reconcile('bookkeeper',chief);
 expect(compose().environment.NOTION_TOKEN_FILE).toBe('/run/secrets/notion-token'); expect(compose().labels['lares.notion-revision']).toBe(revision);
 // The effective view wins during a change: effectiveGrants empty means no key even though grants say yes.
 l=lifecycle(); l.setCredentialState(async()=>record({grants,effectiveGrants:[],activationIntent:{previousRevision:revision,targetRevision:revision,inventoryRevision:'a'.repeat(64),prepared:true,finishing:false,grantChange:{agent:'bookkeeper',purpose:'clipping',to:false},grantsBefore:grants,grantsAfter:[]}}));
 await l.reconcile('bookkeeper',chief); expect(compose().environment.NOTION_TOKEN_FILE).toBeUndefined();
 // Granted but no key revision (disconnected): nothing to mount.
 l=lifecycle(); l.setCredentialState(async()=>record({grants,phase:'disconnected',activeRevision:null,effectiveRevision:null}));
 await l.reconcile('bookkeeper',chief); expect(compose().environment.NOTION_TOKEN_FILE).toBeUndefined();
 // Installation configuration wins and is never removed by a missing grant.
 config.bindings={bookkeeper:{role:'chief-of-staff',environment:{},mounts:[],secrets:{NOTION_TOKEN_FILE:notion}}};
 l=lifecycle(); l.setCredentialState(async()=>record({effectiveRevision:revision}));
 await l.reconcile('bookkeeper',chief); expect(compose().environment.NOTION_TOKEN_FILE).toBe('/run/secrets/notion-token');
 expect(l.installationBindsNotion('bookkeeper')).toBe(true);
});
it('stages rendered native runtimes without a legacy key and checks current authority around each start',async()=>{
 const chief:any={...JSON.parse(readFileSync(join(repo,'packages/agent-kit/templates/chief-of-staff/agent.json'),'utf8')),name:'bookkeeper',role:'chief-of-staff',doors:[],grants:[]};
 const modelPurposeRuntimeDir=join(root,'model-purpose');
 config.bindings={bookkeeper:{role:'chief-of-staff',environment:{},mounts:[],secrets:{}}};
 const duties='Native lifecycle duties',voice='Native lifecycle voice';
 const digest=hashOf({definition:definitionSchema.parse(chief),dutiesMd:duties,voiceMd:voice});
 await pool.query('UPDATE agent_definitions SET definition=$1::jsonb,duties=$2,voice=$3,hash=$4,status=$5 WHERE name=$6',[JSON.stringify(chief),duties,voice,digest,'valid','bookkeeper']);
 const keyPath=config.runtime.gatewayKeys.bookkeeper!;writeFileSync(keyPath,'synthetic-legacy-key');
 const provisioned:string[]=[];let allow=false,reads=0;
 // The key belongs to the agent, its incarnation and its model name: the identity carries no definition hash to accept.
 const keyed=new Set([chief.model,'lares-keyed-model']);
 const authority={current:async(identity:any)=>{reads++;expect(identity).toEqual({agent:'bookkeeper',incarnation:expect.any(String),purposeAlias:expect.any(String)});return allow&&keyed.has(identity.purposeAlias)?{state:'active' as const}:{state:'held' as const,reason:'Native budget activation required' as const};}};
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'rendered',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets'),modelPurposeRuntimeDir},docker,path=>{provisioned.push(path);},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges,authority);
 await l.create('bookkeeper',chief);
 const staged=await l.storage.row('bookkeeper');
 expect(staged).toMatchObject({state:'ready',pending:false,applied_definition:chief});
 expect(events).not.toContain('start:bookkeeper');
 expect((await l.status('bookkeeper'))).toEqual({pending:false,reason:'Native budget activation required'});
 const service=parse(readFileSync(config.composeFile,'utf8')).services['lares-bookkeeper'];
 expect(service.environment.GATEWAY_KEY_FILE).toBeUndefined();
 expect(service.secrets).not.toContainEqual(expect.objectContaining({source:'bookkeeper-gateway-key'}));
 expect(l.ownedSecrets('bookkeeper')).toEqual([]);
 expect(provisioned).not.toContain(keyPath);
 const noReader=new AgentLifecycle(pool,adminPool,config,{mode:'rendered',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets'),modelPurposeRuntimeDir},docker);
 expect(await noReader.status('bookkeeper')).toEqual({pending:false,reason:'Native budget activation required'});
 await pool.query("UPDATE agent_resources SET pending=true,pending_reason='Apply failed; previous definition restored but runtime recovery failed' WHERE name='bookkeeper'");
 expect(await l.status('bookkeeper')).toEqual({pending:true,reason:'Apply failed; previous definition restored but runtime recovery failed'});
 expect(await noReader.status('bookkeeper')).toEqual({pending:true,reason:'Apply failed; previous definition restored but runtime recovery failed'});
 await pool.query("UPDATE agent_resources SET pending=false,pending_reason=NULL WHERE name='bookkeeper'");
 await expect(l.credentialPreflight(['bookkeeper'])).rejects.toThrow('Native budget activation required');
 await expect(l.reconcileCredential('bookkeeper',null)).rejects.toThrow('Native budget activation required');
 expect(events).not.toContain('start:bookkeeper');
 allow=true;events=[];await l.reconcile('bookkeeper',chief);
 expect(events).toContain('start:bookkeeper');expect(reads).toBeGreaterThanOrEqual(3);
 const unhealthyActiveDocker:DockerBoundary={...docker,start:async n=>{events.push('start:'+n);throw new AgentNotHealthyError();}};
 const unhealthyActive=new AgentLifecycle(pool,adminPool,config,{mode:'rendered',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets'),modelPurposeRuntimeDir},unhealthyActiveDocker,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges,authority);
 events=[];expect(await unhealthyActive.reconcile('bookkeeper',chief)).toEqual({pending:false,reason:null,running:true,healthy:false});
 expect(events.at(-1)).toBe('start:bookkeeper');expect(events.filter(event=>event==='stop:bookkeeper')).toHaveLength(1);
 const changedHash=hashOf({definition:definitionSchema.parse(chief),dutiesMd:'Changed duties',voiceMd:voice});
 await pool.query('UPDATE agent_definitions SET duties=$1,hash=$2 WHERE name=$3',['Changed duties',changedHash,'bookkeeper']);
 const heldSave=vi.spyOn(console,'error').mockImplementation(()=>{});
 try{
  // A change to a started agent applies from the console alone (Lares ADR-0027), with the
  // monthly limits, the model name and its prices as the protection. So this save no longer stops the agent:
  // the instructions are read again for each conversation, and the budget key still covers it.
  const described={...chief,description:'Edited after the start'};
  await pool.query('UPDATE agent_definitions SET definition=$1::jsonb,hash=$2 WHERE name=$3',[JSON.stringify(described),hashOf({definition:definitionSchema.parse(described),dutiesMd:'Changed duties',voiceMd:voice}),'bookkeeper']);
  events=[];await l.saved('bookkeeper',described);
  expect(heldSave.mock.calls).toEqual([]);
  expect(events).not.toContain('stop:bookkeeper');
  expect(await l.status('bookkeeper')).toEqual({pending:false,reason:null});
  // Nothing in it needs a restart, so it is applied as it is saved.
  expect((await l.storage.row('bookkeeper')).applied_definition).toEqual(described);
  // A change to the model name is different: a key pays per model name, so it waits for Apply, and until then the
  // agent is stopped and says why.
  const otherModel={...chief,model:'lares-other-model'};
  await pool.query('UPDATE agent_definitions SET definition=$1::jsonb,hash=$2 WHERE name=$3',[JSON.stringify(otherModel),hashOf({definition:definitionSchema.parse(otherModel),dutiesMd:'Changed duties',voiceMd:voice}),'bookkeeper']);
  events=[];await l.saved('bookkeeper',otherModel);
  expect(heldSave.mock.calls.map(call=>String(call[0]))).toEqual(['keeper: agent bookkeeper was stopped after a save: the saved change (doors, role, personal accounts or model) takes effect when Apply restarts it']);
  expect(events).toContain('stop:bookkeeper');
  expect(await l.status('bookkeeper')).toEqual({pending:true,reason:'Apply connection changes (restarts agent)'});
  // The model change waits for Apply, so the applied definition is still the one that runs.
  expect((await l.storage.row('bookkeeper')).applied_definition).toEqual(described);
 }finally{heldSave.mockRestore();}
 // Put the saved model back and apply it, so the checks below start from a running agent.
 await pool.query('UPDATE agent_definitions SET definition=$1::jsonb,hash=$2 WHERE name=$3',[JSON.stringify(chief),changedHash,'bookkeeper']);
 events=[];await l.reconcile('bookkeeper',chief);expect(events).toContain('start:bookkeeper');
 expect(await l.status('bookkeeper')).toEqual({pending:false,reason:null});
 // Before a model change is stored, a started agent must already hold a working key for the new name.
 await expect(l.prepare('bookkeeper',{...chief,model:'lares-no-key'},false)).rejects.toThrow('This agent has no working spending key for the model name lares-no-key, so its model was not changed. A key exists only for a model name the gateway serves and budget setup priced. While the agent is still on the model name budget setup was made for, sudo lares agent start bookkeeper on the server makes the keys for the other priced names.');
 await expect(l.prepare('bookkeeper',{...chief,model:'lares-keyed-model'},false)).resolves.toBeUndefined();
 // A save on an agent held for another reason still stops it, and the keeper's line names the cause.
 const stopLines=vi.spyOn(console,'error').mockImplementation(()=>{});
 try{
  const rendered=(current:()=>Promise<any>)=>new AgentLifecycle(pool,adminPool,config,{mode:'rendered',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets'),modelPurposeRuntimeDir},docker,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges,{current});
  await rendered(async()=>({state:'held',reason:'Native budget activation required',detail:'no-matching-key'})).saved('bookkeeper',chief);
  await rendered(async()=>({state:'held',reason:'Native budget activation required'})).saved('bookkeeper',chief);
  expect(stopLines.mock.calls.map(call=>String(call[0]))).toEqual([
   'keeper: agent bookkeeper was stopped after a save: no spending key matches this agent, its incarnation and its model name (it has not been started with its key yet)',
   'keeper: agent bookkeeper was stopped after a save: the budget check refused it; the keeper line saying why it is held names the step']);
 }finally{stopLines.mockRestore();}
 const observedDocker:DockerBoundary={...docker,inspect:async()=>({id:'container',running:true,incarnation:'11111111-1111-4111-8111-111111111111',notionRevision:null,image,mounts:[],addresses:[]}),healthy:async()=>true};
 const heldAuthority={current:async()=>({state:'held' as const,reason:'Native budget activation required' as const})};
 const observed=new AgentLifecycle(pool,adminPool,config,{mode:'rendered',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets'),modelPurposeRuntimeDir},observedDocker,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges,heldAuthority);
 expect(await observed.liveStatus('bookkeeper')).toEqual({pending:false,reason:'Native budget activation required',running:true,healthy:true});

 let credentialBecameStale=false;const credentialDocker:DockerBoundary={...docker,
  start:async n=>{events.push('start:'+n);credentialBecameStale=true;},
  stop:async n=>{events.push('stop:'+n);}};
 const credentialAuthority={current:async()=>credentialBecameStale
  ?{state:'held' as const,reason:'Native budget activation required' as const}:{state:'active' as const}};
 const credentialRestart=new AgentLifecycle(pool,adminPool,config,{mode:'rendered',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets'),modelPurposeRuntimeDir},credentialDocker,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges,credentialAuthority);
 credentialRestart.setCredentialState(async()=>({...initialCredentialRecord(),effectiveRevision:null,activationIntent:{targetRevision:null}} as any));
 events=[];await expect(credentialRestart.reconcileCredential('bookkeeper',null)).rejects.toThrow('Native budget activation required');
 expect(events.slice(-2)).toEqual(['start:bookkeeper','stop:bookkeeper']);

 let postStartHeld=false;const start=async(n:string)=>{events.push('start:'+n);postStartHeld=true;};
 const stop=async(n:string)=>{events.push('stop:'+n);};
 const raceDocker:DockerBoundary={...docker,start,stop};
 const raceAuthority={current:async()=>postStartHeld?{state:'held' as const,reason:'Native budget activation required' as const}:{state:'active' as const}};
 const raced=new AgentLifecycle(pool,adminPool,config,{mode:'rendered',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets'),modelPurposeRuntimeDir},raceDocker,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges,raceAuthority);
 events=[];const result=await raced.reconcile('bookkeeper',chief);
 expect(result).toEqual({pending:false,reason:'Native budget activation required',running:false,healthy:null});
 expect(events.slice(-2)).toEqual(['start:bookkeeper','stop:bookkeeper']);
 // A settings restart that comes back held by the budget guard is reported as stopped, never as restarted,
 // and is not marked pending: status() reports the hold, as it does for any held agent.
 postStartHeld=false;events=[];
 expect(await raced.applyInstallationSettings('bookkeeper')).toBe('stopped');
 expect(events.slice(-2)).toEqual(['start:bookkeeper','stop:bookkeeper']);
 expect(await raced.status('bookkeeper')).toEqual({pending:false,reason:'Native budget activation required'});
 postStartHeld=false;events=[];
 const failedStartDocker:DockerBoundary={...docker,start:async n=>{events.push('start:'+n);postStartHeld=true;throw new Error('docker start failed');},stop:async n=>{events.push('stop:'+n);}};
 const failedStart=new AgentLifecycle(pool,adminPool,config,{mode:'rendered',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets'),modelPurposeRuntimeDir},failedStartDocker,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges,raceAuthority);
 expect(await failedStart.reconcile('bookkeeper',chief)).toEqual({pending:false,reason:'Native budget activation required',running:false,healthy:null});
 expect(events.slice(-2)).toEqual(['start:bookkeeper','stop:bookkeeper']);
 postStartHeld=false;events=[];
 let unhealthyStops=0;
 const unhealthyDocker:DockerBoundary={...docker,start:async n=>{events.push('start:'+n);postStartHeld=true;throw new AgentNotHealthyError();},stop:async n=>{events.push('stop:'+n);if(++unhealthyStops>1)throw new Error('stop refused');}};
 const unhealthy=new AgentLifecycle(pool,adminPool,config,{mode:'rendered',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets'),modelPurposeRuntimeDir},unhealthyDocker,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges,raceAuthority);
 await expect(unhealthy.reconcile('bookkeeper',chief)).rejects.toThrow('could not be stopped');
 expect(events.slice(-2)).toEqual(['start:bookkeeper','stop:bookkeeper']);
});
it('keeps an edit that already took effect when a later Apply fails, and rolls back only the waiting change',async()=>{
 const chief:any={...JSON.parse(readFileSync(join(repo,'packages/agent-kit/templates/chief-of-staff/agent.json'),'utf8')),name:'bookkeeper',role:'chief-of-staff',doors:[],grants:[],skills:[],autonomy:{}};
 const agentsDir=join(root,'agents'),secretsDir=join(root,'secrets'),retiredDir=join(root,'retired'),agentDir=join(agentsDir,'bookkeeper'),modelPurposeRuntimeDir=join(root,'model-purpose');
 mkdirSync(agentDir,{recursive:true});mkdirSync(retiredDir);config.bindings={bookkeeper:{role:'chief-of-staff',environment:{},mounts:[],secrets:{}}};
 const duties='Started duties.\n',voice='Started voice.\n';writeFileSync(join(agentDir,'agent.json'),JSON.stringify(chief));writeFileSync(join(agentDir,'duties.md'),duties);writeFileSync(join(agentDir,'voice.md'),voice);
 await pool.query('UPDATE agent_definitions SET definition=$1::jsonb,duties=$2,voice=$3,hash=$4,status=$5 WHERE name=$6',[JSON.stringify(chief),duties,voice,hashOf({definition:definitionSchema.parse(chief),dutiesMd:duties,voiceMd:voice}),'valid','bookkeeper']);
 writeFileSync(config.runtime.gatewayKeys.bookkeeper!,'synthetic-legacy-key');
 for(const file of ['telegram-token','telegram-webhook-secret'])writeFileSync(join(secretsDir,`bookkeeper-${file}`),'synthetic-door-secret');
 const authority={current:async()=>({state:'active' as const})};
 let failNextStart=false;
 const flaky:DockerBoundary={...docker,start:async(n,address)=>{started.push(address);await step('start:'+n);if(failNextStart){failNextStart=false;throw new AgentNotHealthyError();}}};
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'rendered',agentsDir,secretsDir,modelPurposeRuntimeDir},flaky,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges,authority);
 // Started healthy on A.
 await l.create('bookkeeper',chief);
 resetActions();registerDefinitionActions({pool,agentsDir,retiredDir,secretsDir,ceiling:async()=>4,compose:l,storage:l,backup:{commit:async()=>{}},roleInfo:r=>({roleMd:readFileSync(join(repo,'packages/agent-kit/templates',r,'role.md'),'utf8'),deployedTools:deployedToolsFor(join(repo,'services',r))})});
 const ctx={actor:'owner@example.test',audit:async()=>{}};
 // An instruction edit is saved and takes effect at once.
 const live:any=await runAction('definition.save',{name:'bookkeeper',definition:chief,duties:'Edited duties that took effect.\n',voice},ctx);
 expect(live.runtime).toEqual({pending:false,reason:null});
 // A door change is saved; it waits for Apply.
 const door={...chief,doors:[{kind:'telegram',enabled:true,settings:{}}],channels:['telegram']};
 const waiting:any=await runAction('definition.save',{name:'bookkeeper',definition:door,duties:'Edited duties that took effect.\n',voice},ctx);
 expect(waiting.runtime).toMatchObject({pending:true});
 // Apply fails: the restart with the door does not come up healthy.
 failNextStart=true;events=[];
 await expect(runAction('definition.reconcile',{name:'bookkeeper',hash:waiting.hash},ctx)).rejects.toMatchObject({name:'KeeperFailedError',state:'previous-running',message:'Apply failed. The agent is back on the last definition that had taken effect; the changes that were waiting for Apply were undone. Save them again before retrying.'});
 // The instruction edit is kept, the door change is rolled back, and the agent runs.
 const kept=await loadDefinition({serviceDir:'unused',env:{LARES_DEFINITION_DIR:agentDir}});
 expect(kept.dutiesMd).toBe('Edited duties that took effect.\n');
 expect(kept.definition.doors?.some((d:any)=>d.enabled)??false).toBe(false);
 const row=await l.storage.row('bookkeeper');
 expect(row).toMatchObject({pending:false});expect(row.applied_definition.doors?.some((d:any)=>d.enabled)??false).toBe(false);
 expect((await pool.query("SELECT duties FROM agent_definitions WHERE name='bookkeeper'")).rows[0].duties).toBe('Edited duties that took effect.\n');
 expect(events.at(-1)).toBe('start:bookkeeper');
 resetActions();
},20000);
it('never reads a busy spending-key store as a lost spending permission: Apply keeps the change, a save keeps the agent, the page keeps its state',async()=>{
 const chief:any={...JSON.parse(readFileSync(join(repo,'packages/agent-kit/templates/chief-of-staff/agent.json'),'utf8')),name:'bookkeeper',role:'chief-of-staff',doors:[],grants:[],skills:[],autonomy:{}};
 const agentsDir=join(root,'agents'),secretsDir=join(root,'secrets'),retiredDir=join(root,'retired'),agentDir=join(agentsDir,'bookkeeper'),modelPurposeRuntimeDir=join(root,'model-purpose');
 mkdirSync(agentDir,{recursive:true});mkdirSync(retiredDir);config.bindings={bookkeeper:{role:'chief-of-staff',environment:{},mounts:[],secrets:{}}};
 const duties='Busy store duties.\n',voice='Busy store voice.\n';writeFileSync(join(agentDir,'agent.json'),JSON.stringify(chief));writeFileSync(join(agentDir,'duties.md'),duties);writeFileSync(join(agentDir,'voice.md'),voice);
 await pool.query('UPDATE agent_definitions SET definition=$1::jsonb,duties=$2,voice=$3,hash=$4,status=$5 WHERE name=$6',[JSON.stringify(chief),duties,voice,hashOf({definition:definitionSchema.parse(chief),dutiesMd:duties,voiceMd:voice}),'valid','bookkeeper']);
 writeFileSync(config.runtime.gatewayKeys.bookkeeper!,'synthetic-legacy-key');
 for(const file of ['telegram-token','telegram-webhook-secret'])writeFileSync(join(secretsDir,`bookkeeper-${file}`),'synthetic-door-secret');
 // The reader's real busy outcome (native-runtime-reader.ts): held, with the key-store-busy detail. `busyNext` answers busy
 // that many times first; `answer` is the answer after that.
 let answer:'active'|'busy'|'held'='active',busyNext=0,busyAfterStart=false,containerRunning=true;const waits:(number|undefined)[]=[];
 const busy={state:'held' as const,reason:'Native budget activation required' as const,detail:'key-store-busy' as const};
 const authority={current:async(_identity:unknown,_check?:unknown,wait?:{waitMs?:number})=>{
  waits.push(wait?.waitMs);
  if(busyNext>0){busyNext--;return busy;}
  return answer==='active'?{state:'active' as const}:answer==='busy'?busy:{state:'held' as const,reason:'Native budget activation required' as const};
 }};
 const watched:DockerBoundary={...docker,start:async(n,address)=>{started.push(address);await step('start:'+n);if(busyAfterStart)answer='busy';},
  inspect:async()=>({id:'a'.repeat(12),running:containerRunning,incarnation:null,notionRevision:null,image,mounts:[],addresses:[]})};
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'rendered',agentsDir,secretsDir,modelPurposeRuntimeDir},watched,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges,authority);
 await l.create('bookkeeper',chief);
 resetActions();registerDefinitionActions({pool,agentsDir,retiredDir,secretsDir,ceiling:async()=>4,compose:l,storage:l,backup:{commit:async()=>{}},roleInfo:r=>({roleMd:readFileSync(join(repo,'packages/agent-kit/templates',r,'role.md'),'utf8'),deployedTools:deployedToolsFor(join(repo,'services',r))})});
 const ctx={actor:'owner@example.test',audit:async()=>{}};
 const errors=vi.spyOn(console,'error').mockImplementation(()=>{}),logs=vi.spyOn(console,'log').mockImplementation(()=>{});
 try{
  // The page: a busy read waits two seconds, then shows the last known state, never "activation required".
  answer='busy';
  expect(await l.status('bookkeeper')).toEqual({pending:false,reason:null});expect(waits.at(-1)).toBe(2_000);
  // A save while the agent answers: it keeps running, and the save says nothing about activation.
  events=[];
  const live:any=await runAction('definition.save',{name:'bookkeeper',definition:{...chief,description:'Saved while the store was busy'},duties,voice},ctx);
  expect(live.runtime).toEqual({pending:false,reason:null});expect(events).not.toContain('stop:bookkeeper');expect(waits.at(-1)).toBe(10_000);
  // A model change cannot be checked, so it is refused as busy: never as a missing key, never let through unchecked.
  await expect(l.prepare('bookkeeper',{...chief,model:'lares-other-model'},false)).rejects.toThrow('The spending-key store was busy, so nothing was saved; try again.');
  // Credential checks refuse as busy, not as "activation required".
  await expect(l.credentialPreflight(['bookkeeper'])).rejects.toThrow('The spending-key store was busy, so the credential change was not finished; try again.');
  await expect(l.reconcileCredential('bookkeeper',null)).rejects.toThrow('The spending-key store was busy, so the credential change was not finished; try again.');

  // A door change waits for Apply.
  answer='active';
  const door={...chief,doors:[{kind:'telegram',enabled:true,settings:{}}],channels:['telegram']};
  const waiting:any=await runAction('definition.save',{name:'bookkeeper',definition:door,duties,voice},ctx);
  expect(waiting.runtime).toMatchObject({pending:true});
  const doorOn=(value:any)=>value?.doors?.some((d:any)=>d.kind==='telegram'&&d.enabled)===true;
  // Apply while the store stays busy: stopped as Apply always does, not started, and nothing is rolled back.
  answer='busy';events=[];
  await expect(runAction('definition.reconcile',{name:'bookkeeper',hash:waiting.hash},ctx)).rejects.toMatchObject({name:'KeeperRefusedError',message:NATIVE_KEY_STORE_BUSY});
  expect(events).toContain('stop:bookkeeper');expect(events).not.toContain('start:bookkeeper');
  expect(doorOn((await loadDefinition({serviceDir:'unused',env:{LARES_DEFINITION_DIR:agentDir}})).definition)).toBe(true);
  const row=await l.storage.row('bookkeeper');
  expect(row).toMatchObject({pending:true,pending_reason:NATIVE_KEY_STORE_BUSY});expect(doorOn(row.applied_definition)).toBe(true);
  expect(await l.status('bookkeeper')).toEqual({pending:true,reason:NATIVE_KEY_STORE_BUSY});
  // One press of Apply once the store is free starts it on the kept change; nothing is entered again.
  answer='active';events=[];
  await expect(runAction('definition.reconcile',{name:'bookkeeper',hash:waiting.hash},ctx)).resolves.toMatchObject({running:true});
  expect(events.at(-1)).toBe('start:bookkeeper');expect(await l.status('bookkeeper')).toEqual({pending:false,reason:null});
  // A busy check right after the start stops the agent first: a runtime the check did not confirm never stays up.
  busyAfterStart=true;events=[];
  await expect(runAction('definition.reconcile',{name:'bookkeeper',hash:waiting.hash},ctx)).rejects.toMatchObject({name:'KeeperRefusedError',message:NATIVE_KEY_STORE_BUSY});
  expect(events.slice(-2)).toEqual(['start:bookkeeper','stop:bookkeeper']);
  expect(await l.storage.row('bookkeeper')).toMatchObject({pending:true,pending_reason:NATIVE_KEY_STORE_BUSY});
  expect(doorOn((await loadDefinition({serviceDir:'unused',env:{LARES_DEFINITION_DIR:agentDir}})).definition)).toBe(true);
  busyAfterStart=false;answer='active';
  await runAction('definition.reconcile',{name:'bookkeeper',hash:waiting.hash},ctx);

  // A settings change: busy before the restart touches nothing; busy after it leaves the agent stopped and waiting for Apply.
  answer='busy';events=[];
  expect(await l.applyInstallationSettings('bookkeeper')).toBe('waiting');expect(events).toEqual([]);
  answer='active';busyAfterStart=true;events=[];
  expect(await l.applyInstallationSettings('bookkeeper')).toBe('stopped');
  expect(events.slice(-2)).toEqual(['start:bookkeeper','stop:bookkeeper']);
  expect(await l.storage.row('bookkeeper')).toMatchObject({pending:true,pending_reason:NATIVE_KEY_STORE_BUSY});
  busyAfterStart=false;answer='active';
  await runAction('definition.reconcile',{name:'bookkeeper',hash:waiting.hash},ctx);

  // Startup tries a busy agent again instead of leaving it held, and says so if it never gets through.
  l.bootBusyRetry={attempts:3,delayMs:10};containerRunning=false;
  busyNext=1;events=[];await l.startAgentsAtBoot();
  expect(events).toEqual(['start:bookkeeper']);expect(logs).toHaveBeenCalledWith('keeper: started agent bookkeeper after the server came up');
  answer='busy';events=[];errors.mockClear();const before=waits.length;
  await l.startAgentsAtBoot();
  expect(events).toEqual([]);expect(waits.length-before).toBe(3);
  expect(errors.mock.calls.map(call=>String(call[0]))).toEqual(['keeper: agent bookkeeper was not started at startup yet (the spending-key store was busy); start it with: sudo lares agent start bookkeeper']);

  // A real hold is still a hold, and a busy read after it keeps showing it.
  answer='held';expect(await l.status('bookkeeper')).toEqual({pending:false,reason:'Native budget activation required'});
  answer='busy';expect(await l.status('bookkeeper')).toEqual({pending:false,reason:'Native budget activation required'});
  answer='active';expect(await l.status('bookkeeper')).toEqual({pending:false,reason:null});
 }finally{errors.mockRestore();logs.mockRestore();resetActions();}
},30000);
it('uses real native lifecycle outcomes during Apply fallback and refuses a restart after authority is revoked',async()=>{
 const chief:any={...JSON.parse(readFileSync(join(repo,'packages/agent-kit/templates/chief-of-staff/agent.json'),'utf8')),name:'bookkeeper',role:'chief-of-staff',doors:[],grants:[],skills:[],autonomy:{}};
 const agentsDir=join(root,'agents'),secretsDir=join(root,'secrets'),retiredDir=join(root,'retired'),agentDir=join(agentsDir,'bookkeeper'),modelPurposeRuntimeDir=join(root,'model-purpose');
 mkdirSync(agentDir,{recursive:true});mkdirSync(retiredDir);config.bindings={bookkeeper:{role:'chief-of-staff',environment:{},mounts:[],secrets:{}}};
 const duties='Known native duties.\n',voice='Known native voice.\n';writeFileSync(join(agentDir,'agent.json'),JSON.stringify(chief));writeFileSync(join(agentDir,'duties.md'),duties);writeFileSync(join(agentDir,'voice.md'),voice);
 const digest=hashOf({definition:definitionSchema.parse(chief),dutiesMd:duties,voiceMd:voice});
 await pool.query('UPDATE agent_definitions SET definition=$1::jsonb,duties=$2,voice=$3,hash=$4,status=$5 WHERE name=$6',[JSON.stringify(chief),duties,voice,digest,'valid','bookkeeper']);
 writeFileSync(config.runtime.gatewayKeys.bookkeeper!,'synthetic-legacy-key');
 let allow=true,starts=0;
 const authority={current:async()=>allow?{state:'active' as const}:{state:'held' as const,reason:'Native budget activation required' as const}};
 const base=new AgentLifecycle(pool,adminPool,config,{mode:'rendered',agentsDir,secretsDir,modelPurposeRuntimeDir},docker,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges,authority);
 await base.create('bookkeeper',chief);
 const candidateLifecycleDocker:DockerBoundary={...docker,start:async(n,address)=>{starts++;started.push(address);await step('start:'+n);allow=false;}};
 const attempt=new AgentLifecycle(pool,adminPool,config,{mode:'rendered',agentsDir,secretsDir,modelPurposeRuntimeDir},candidateLifecycleDocker,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges,authority);
 resetActions();registerDefinitionActions({pool,agentsDir,retiredDir,secretsDir,ceiling:async()=>4,compose:attempt,storage:attempt,backup:{commit:async()=>{}},roleInfo:r=>({roleMd:readFileSync(join(repo,'packages/agent-kit/templates',r,'role.md'),'utf8'),deployedTools:deployedToolsFor(join(repo,'services',r))})});
 const candidate={...chief,description:'Candidate startup must be rolled back'};
 const saved:any=await runAction('definition.save',{name:'bookkeeper',definition:candidate,duties,voice},{actor:'owner@example.test',audit:async()=>{}});
 allow=true;events=[];
 await expect(runAction('definition.reconcile',{name:'bookkeeper',hash:saved.hash},{actor:'owner@example.test',audit:async()=>{}})).rejects.toMatchObject({name:'KeeperFailedError',state:'restored-stopped',message:'Apply failed. The previous saved definition was restored, but runtime recovery failed; explicit recovery is required.'});
 expect(starts).toBe(1);expect(events.filter(x=>x==='start:bookkeeper')).toHaveLength(1);
 const restored=await loadDefinition({serviceDir:'unused',env:{LARES_DEFINITION_DIR:agentDir}});
 expect(restored).toMatchObject({definition:chief,dutiesMd:duties,voiceMd:voice});
 expect((await pool.query("SELECT pending,pending_reason FROM agent_resources WHERE name='bookkeeper'")).rows[0]).toMatchObject({pending:true,pending_reason:'Apply failed; previous definition restored but runtime recovery failed'});
 resetActions();
},20000);
it('refuses registered Chief create and save before publication while a retained Creative runtime remains inspectable',async()=>{
 const {registerDefinitionActions}=await import('../lib/definitions.js');
 const {resetActions,runAction}=await import('../lib/actions.js');
 const {deployedToolsFor}=await import('@lares/agent-kit/persona');
 const modelPurposeRuntimeDir=join(root,'model-purpose');mkdirSync(modelPurposeRuntimeDir);
 const agentsDir=join(root,'agents'),retiredDir=join(root,'retired');mkdirSync(retiredDir);
 // This fixture definition has no runtime. It is retired so it is absent from the active registry
 // while the Chief is created; the test then gives it a real retained resource row.
 await pool.query("UPDATE agent_definitions SET status='retired' WHERE name='bookkeeper'");
 const chief:any={...JSON.parse(readFileSync(join(repo,'packages/agent-kit/templates/chief-of-staff/agent.json'),'utf8')),name:'chief-one',role:'chief-of-staff',doors:[]};
 const provisioned:string[]=[],backups=vi.fn(async()=>{});
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'rendered',agentsDir,secretsDir:join(root,'secrets'),modelPurposeRuntimeDir},docker,path=>{provisioned.push(path);},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 resetActions();registerDefinitionActions({pool,agentsDir,retiredDir,secretsDir:join(root,'secrets'),ceiling:async()=>8,compose:l,storage:l,backup:{commit:backups},roleInfo:r=>({roleMd:readFileSync(join(repo,'packages/agent-kit/templates',r,'role.md'),'utf8'),deployedTools:deployedToolsFor(join(repo,'services',r))})});
 const ctx={actor:'owner@example.test',audit:async()=>{}};
 await runAction('definition.create',{name:'chief-one',startingPoint:'chief-of-staff',definition:chief,duties:'Chief duties',voice:'Chief voice'},ctx);
 await l.storage.provision('bookkeeper','172.18.0.30');
 await pool.query("UPDATE agent_resources SET state='retired' WHERE name='bookkeeper'");
 // Keep both the definition and resource as retired. publishCompose includes this retained row
 // and its runtime-control token would make its Creative container reach the guarded renderer.
 await pool.query("UPDATE agent_definitions SET status='retired' WHERE name='bookkeeper'");
 expect(await l.storage.row('bookkeeper')).toMatchObject({state:'retired',ownership:'owned'});
 const composeBefore=readFileSync(config.composeFile,'utf8');
 const sealFiles=()=>readdirSync(config.egressDir).sort().map(name=>[name,readFileSync(join(config.egressDir,name),'utf8')]);
 const sealBefore=sealFiles(),resourceCount=Number((await pool.query('SELECT count(*)::int AS count FROM agent_resources')).rows[0].count);
 const backupCalls=backups.mock.calls.length,provisionCalls=provisioned.length,eventsBefore=[...events];
 const keyFile=join(root,'secrets/second-chief-runtime-control');
 const create=()=>runAction('definition.create',{name:'second-chief',startingPoint:'chief-of-staff',definition:{...chief,name:'second-chief'},duties:'New duties',voice:'New voice'},ctx);
 const save=()=>runAction('definition.save',{name:'chief-one',definition:chief,duties:'Changed duties',voice:'Changed voice'},ctx);
 await expect(create()).rejects.toThrow('separate migration');
 await expect(save()).rejects.toThrow('separate migration');
 expect(existsSync(join(agentsDir,'second-chief'))).toBe(false);
 expect((await pool.query("SELECT name FROM agent_definitions WHERE name='second-chief'")).rows).toEqual([]);
 expect(readFileSync(join(agentsDir,'chief-one','duties.md'),'utf8')).toBe('Chief duties');
 expect(readFileSync(config.composeFile,'utf8')).toBe(composeBefore);
 expect(sealFiles()).toEqual(sealBefore);
 expect(Number((await pool.query('SELECT count(*)::int AS count FROM agent_resources')).rows[0].count)).toBe(resourceCount);
 expect(backups).toHaveBeenCalledTimes(backupCalls);
 expect(provisioned).toHaveLength(provisionCalls);
 expect(existsSync(keyFile)).toBe(false);
 expect(events).toEqual(eventsBefore);

 // An active owned Creative is refused by the same prepublication check.
 await pool.query("UPDATE agent_resources SET state='ready' WHERE name='bookkeeper'");
 await pool.query("UPDATE agent_definitions SET status='valid' WHERE name='bookkeeper'");
 await expect(save()).rejects.toThrow('separate migration');
 expect(readFileSync(config.composeFile,'utf8')).toBe(composeBefore);
 expect(sealFiles()).toEqual(sealBefore);
 expect(backups).toHaveBeenCalledTimes(backupCalls);
 expect(events).toEqual(eventsBefore);
});
beforeAll(async()=>{
 pg=await new PostgreSqlContainer('pgvector/pgvector:pg16').start();pool=quiet(new Pool({connectionString:pg.getConnectionUri()}));
 await pool.query("CREATE ROLE lares_workflow_owner NOLOGIN NOINHERIT");
 await pool.query("CREATE ROLE lares_workflow_provisioner LOGIN NOINHERIT CREATEDB PASSWORD 'test-only-provisioner'");
 await pool.query("GRANT lares_workflow_owner TO lares_workflow_provisioner");
 await pool.query("CREATE ROLE lares_workflow LOGIN NOINHERIT PASSWORD 'test-only-workflow'");
 for(const name of ['001_baseline.sql','007_member_identity_sessions.sql','008_connected_accounts.sql','012_connected_account_credentials.sql',
   '013_console_turn_authority.sql','014_agent_access_grants.sql','035_agent_provider_keys.sql','039_outside_connectors.sql','046_outside_rooms.sql']) await pool.query(readFileSync(join(repo,'services/box/sql',name),'utf8'));
 await pool.query('ALTER TABLE agent_definitions ADD COLUMN IF NOT EXISTS access_hash text');
 await pool.query('CREATE DATABASE empty_workflow OWNER lares_workflow_owner');
 const template=quiet(new Pool({connectionString:pg.getConnectionUri().replace(/\/[^/]+$/,'/empty_workflow')}));
 await template.query('CREATE SCHEMA workflow AUTHORIZATION lares_workflow_owner; CREATE TABLE workflow.memory(value text)');await template.query('ALTER TABLE workflow.memory OWNER TO lares_workflow_owner');await template.end();
 await pool.query('ALTER DATABASE empty_workflow IS_TEMPLATE true');
 {const url=new URL(pg.getConnectionUri());url.username='lares_workflow_provisioner';url.password='test-only-provisioner';url.pathname='/postgres';adminPool=quiet(new Pool({connectionString:url.toString()}));}
 await pool.query("CREATE TABLE standing_facts(value text); INSERT INTO standing_facts VALUES ('shared-owner')");
});
afterAll(async()=>{await adminPool?.end();await pool?.end();await pg?.stop();if(root)rmSync(root,{recursive:true,force:true});});
beforeEach(async()=>{
 const rows=(await pool.query("SELECT datname FROM pg_database WHERE datname LIKE 'lares_%'")).rows;
 for(const row of rows)await pool.query(`DROP DATABASE "${row.datname}" WITH (FORCE)`);
 await pool.query('TRUNCATE agent_resources,agent_avatars,agent_definitions,agent_doors,agent_door_connections,agent_door_claim_audit,ratchet,ratchet_audit,agent_registry,proactivity_settings,heartbeat,sessions,confirmations,reminders,trigger_schedules,workflow_jobs,digest_requests,digest_skips CASCADE');
 await pool.query('TRUNCATE member_sessions,org_member_policy,users,orgs CASCADE');
 await pool.query("INSERT INTO settings(key,value,updated_by) VALUES('models.alias_prefix','\"lares\"','test') ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value");
 if(root)rmSync(root,{recursive:true,force:true});root=mkdtempSync(join(tmpdir(),'lares-owned-'));
 for(const d of ['agents','secrets','egress'])mkdirSync(join(root,d));
 config={network:'test_default',subnet:'172.18.0.0/24',reservedAddresses:['172.18.0.22'],maintenanceAdmission:{hostDirectory:'/var/lib/lares-maintenance/admission',installationId:'11111111-1111-4111-8111-111111111111',epoch:7},composeFile:join(root,'compose.lares-agents.yaml'),egressDir:join(root,'egress'),imageByRole:{creative:image,'chief-of-staff':image},proxyContainer:'lares-egress-proxy',squidImage:image,firewallImage:image,adminDb:{host:'db',port:5432,user:'lares_workflow_provisioner',database:'postgres',passwordFile:'/secret'},workflowTemplate:'empty_workflow',workflowOwner:'lares_workflow_owner',runtime:{schedulesLive:false,databaseUrl:'postgres://lares_app@db/domain',workflowServer:'postgres://lares_workflow@db/',gatewayUrl:'https://brain.example.com',proxyUrl:'http://proxy:8888',passwordFile:join(root,'secrets','db'),workflowPasswordFile:join(root,'secrets','workflow-db'),gatewayKeys:{bookkeeper:join(root,'secrets','key')}},egress:{endpoints:{},legacyConsumers:[{name:'sync',address:'172.18.0.23',hosts:['api.notion.com']}],internalNetworks:['172.18.0.0/24'],directDestinations:[],infrastructureHosts:['brain.example.com']},installationPrepared:true};
 writeFileSync(config.runtime.workflowPasswordFile,'synthetic-workflow-db');
 await pool.query("INSERT INTO agent_definitions(name,hash,definition,valid_at,status) VALUES($1,'test',$2::jsonb,now(),'valid')",['bookkeeper',JSON.stringify(definition)]);
 events=[];started=[];fail=undefined;
});
it('holds member edit authority through the real lifecycle reconciliation on separate pool connections',async()=>{
 const {registerDefinitionActions}=await import('../lib/definitions.js');
 const {resetActions,runAction}=await import('../lib/actions.js');
 const {deployedToolsFor}=await import('@lares/agent-kit/persona');
 const {agentsDir,retiredDir,secretsDir}={agentsDir:join(root,'agents'),retiredDir:join(root,'retired'),secretsDir:join(root,'secrets')};mkdirSync(retiredDir);
 const agentDir=join(agentsDir,'bookkeeper');mkdirSync(agentDir);
 const duties='Apply test duties.\n',voice='Apply test voice.\n',applyDefinition={...definition,autonomy:{}};
 writeFileSync(join(agentDir,'agent.json'),JSON.stringify(applyDefinition));writeFileSync(join(agentDir,'duties.md'),duties);writeFileSync(join(agentDir,'voice.md'),voice);
 const loaded=await loadDefinition({serviceDir:'unused',env:{LARES_DEFINITION_DIR:agentDir}});
 await pool.query('UPDATE agent_definitions SET definition=$2::jsonb,hash=$3,duties=$4,voice=$5 WHERE name=$1',
   ['bookkeeper',JSON.stringify(loaded.definition),loaded.hash,duties,voice]);
 const l=lifecycle();await l.create('bookkeeper',loaded.definition);
 await pool.query(`INSERT INTO orgs(id,display_name) VALUES('apply-org','Apply test');
   INSERT INTO users(id,display_name,primary_email,org_id,org_role) VALUES
     ('apply-owner','Owner','apply-owner@example.test','apply-org','owner'),('apply-editor','Editor','apply-editor@example.test','apply-org','member');
   INSERT INTO org_member_policy(user_id,allowed_capabilities) VALUES('apply-owner',NULL),('apply-editor',NULL)`);
 const grantStore=new PgGrantStore(pool),adopted=await grantStore.adoptAgent('apply-owner',
   {agentName:'bookkeeper',expectedDefinitionHash:loaded.hash},{designatedOwnerMemberId:'apply-owner'});
 await grantStore.updateAgentAccess('apply-owner',{agentName:'bookkeeper',expectedRevision:adopted.accessRevision,
   grants:[{principal:{kind:'member',id:'apply-editor'},permission:'edit',expiresAt:null}]});
 const token=Buffer.alloc(32,61).toString('base64url');
 await pool.query('INSERT INTO member_sessions(id,member_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval \'1 hour\')',
   ['apply-editor-session','apply-editor',createHash('sha256').update(token).digest('hex')]);
 resetActions();registerDefinitionActions({pool,agentsDir,retiredDir,secretsDir,ceiling:async()=>4,compose:l,storage:l,
   backup:{commit:async()=>{}},roleInfo:r=>({roleMd:readFileSync(join(repo,'packages/agent-kit/templates',r,'role.md'),'utf8'),
     deployedTools:deployedToolsFor(join(repo,'services',r))})});
 const access=await pool.query<{revision:string}>('SELECT revision::text FROM agent_access WHERE agent_name=$1',['bookkeeper']);
 events=[];
 const result=await runAction('outside.connections.apply',{name:'bookkeeper',sessionToken:token,expectedDefinitionHash:loaded.hash,
   expectedAccessRevision:Number(access.rows[0]!.revision)},{actor:'apply-editor@example.test',audit:async()=>{}}) as any;
 expect(result).toMatchObject({applicationStatus:'applied',connections:[],appliedConnections:[]});
 expect(events).toEqual(['config','stop:bookkeeper','parse-squid','parse-nft','apply-nft','reload-squid','start:bookkeeper']);
 expect((await l.storage.row('bookkeeper')).applied_definition).toEqual(loaded.definition);
 resetActions();
},20000);
it('clones an owned workflow database, seals before starting and reserves the whole network inventory',async()=>{
 const l=lifecycle();await l.create('bookkeeper',definition);
 const row=await l.storage.row('bookkeeper');expect(row.address).toBe('172.18.0.24');expect(row.workflow_database).toMatch(/^lares_[a-f0-9]{32}$/);
 const own=quiet(new Pool({connectionString:pg.getConnectionUri().replace(/\/[^/]+$/,`/${row.workflow_database}`)}));
 await own.query("INSERT INTO workflow.memory VALUES ('owned')");expect((await own.query('SELECT * FROM workflow.memory')).rows).toEqual([{value:'owned'}]);await own.end();
 expect(events).toEqual(['config','stop:bookkeeper','parse-squid','parse-nft','apply-nft','reload-squid','start:bookkeeper']);
 expect(started).toEqual(['172.18.0.24']);
 const doc=parse(readFileSync(config.composeFile,'utf8'));expect(doc.services['lares-bookkeeper'].environment.WORKFLOW_POSTGRES_URL).toContain(row.workflow_database);
 expect(doc.services['lares-bookkeeper'].environment.LARES_AGENT_INCARNATION).toBe(row.ownership_token);
 expect(doc.services['lares-bookkeeper'].labels['lares.incarnation']).toBe(row.ownership_token);
 expect(doc.services['lares-bookkeeper'].secrets).toContainEqual({source:'bookkeeper-runtime-control',target:'runtime-control'});
 expect(readFileSync(join(root,'secrets/bookkeeper-runtime-control'),'utf8')).toMatch(/^[a-f0-9]{64}$/);
 expect(readFileSync(join(config.egressDir,'squid.conf'),'utf8')).toContain('src_sync');
 expect(await l.status('bookkeeper')).toEqual({pending:false,reason:null});
 await l.stop('bookkeeper');expect((await pool.query('SELECT * FROM standing_facts')).rows).toEqual([{value:'shared-owner'}]);
 const retained=quiet(new Pool({connectionString:pg.getConnectionUri().replace(/\/[^/]+$/,`/${row.workflow_database}`)}));expect((await retained.query('SELECT * FROM workflow.memory')).rows).toEqual([{value:'owned'}]);await retained.end();
 await pool.query(`INSERT INTO agent_door_connections(agent,kind,incarnation,revision,owner_email,principal)VALUES('bookkeeper','slack',$1,$1,'owner@example.test','U_OWNER')`,[row.ownership_token]);
 await pool.query(`INSERT INTO agent_door_claim_audit(agent,kind,incarnation,principal)VALUES('bookkeeper','slack',$1,'U_OWNER')`,[row.ownership_token]);
 const plan=await l.prepareDelete('bookkeeper');await plan.delete();await plan.delete();
 expect((await pool.query("SELECT * FROM agent_door_connections WHERE agent='bookkeeper'")).rows).toEqual([]);
 expect((await pool.query("SELECT principal FROM agent_door_claim_audit WHERE agent='bookkeeper'")).rows).toEqual([{principal:'U_OWNER'}]);
 expect((await pool.query('SELECT datname FROM pg_database WHERE datname=$1',[row.workflow_database])).rows).toEqual([]);
 expect((await pool.query('SELECT * FROM standing_facts')).rows).toEqual([{value:'shared-owner'}]);
});
it('puts a managed service in the same firewall rules and never hands its address to a new agent',async()=>{
 const l=lifecycle();
 l.setManagedServices({egress:async()=>[{name:'notion-sync',address:'172.18.0.60',hosts:['api.notion.com'],endpoints:[]}],reservedAddresses:async()=>['172.18.0.24']});
 await l.create('bookkeeper',definition);
 expect((await l.storage.row('bookkeeper')).address).not.toBe('172.18.0.24');
 const squid=readFileSync(join(config.egressDir,'squid.conf'),'utf8');
 expect(squid).toContain('acl src_notion-sync src 172.18.0.60');
 expect(squid).toContain('api.notion.com');
});
it('preserves installation bindings on repeated reconciles and refuses missing data before stopping a runtime',async()=>{
 const atlas=join(root,'atlas');mkdirSync(atlas);writeFileSync(join(atlas,'note.md'),'existing data');
 const integrationKey=join(root,'secrets','notion');writeFileSync(integrationKey,'test-only');
 config.bindings={bookkeeper:{role:'creative',ownerId:'prior-owner',environment:{ATLAS_PATH:'/srv/atlas'},mounts:[{source:atlas,target:'/srv/atlas',readOnly:false}],secrets:{NOTION_TOKEN_FILE:integrationKey},workflowVolume:'preserved-workflow-files'}};
 const provisioned:string[]=[];
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets')},docker,p=>{provisioned.push(p);},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 await l.create('bookkeeper',definition);const first=readFileSync(config.composeFile,'utf8');
 await l.reconcile('bookkeeper',definition);
 expect(readFileSync(config.composeFile,'utf8')).toBe(first);expect(provisioned).toContain(integrationKey);
 const s=parse(first).services['lares-bookkeeper'];expect(s.environment.ATLAS_PATH).toBe('/srv/atlas');expect(s.environment.AGENT_OWNER_USER_ID).toBe('prior-owner');
 expect(readFileSync(join(atlas,'note.md'),'utf8')).toBe('existing data');
 rmSync(atlas,{recursive:true});events=[];
 await expect(l.reconcile('bookkeeper',definition)).rejects.toThrow();
 expect(events).toEqual([]);expect(readFileSync(config.composeFile,'utf8')).toBe(first);
});
it('uses a role default for an arbitrary agent name and lets an exact name binding win',async()=>{
 const routePassword=join(root,'installer-route-password');writeFileSync(routePassword,'test-only');
 config.defaultBindings={creative:{role:'creative',ownerId:'fresh-owner',environment:{},mounts:[],secrets:{EVE_ROUTE_PASSWORD_FILE:routePassword}}};
 const l=lifecycle();await l.create('bookkeeper',definition);
 let service=parse(readFileSync(config.composeFile,'utf8')).services['lares-bookkeeper'];
 expect(service.environment.AGENT_OWNER_USER_ID).toBe('fresh-owner');
 expect(service.environment.EVE_ROUTE_PASSWORD_FILE).toBe('/run/secrets/eve-route-password');
 expect(service.secrets).toContainEqual({source:'bookkeeper-integration-eve-route-password',target:'eve-route-password'});
 expect(parse(readFileSync(config.composeFile,'utf8')).secrets['bookkeeper-integration-eve-route-password']).toEqual({file:routePassword});

 config.bindings={bookkeeper:{role:'creative',ownerId:'exact-owner',environment:{},mounts:[],secrets:{EVE_ROUTE_PASSWORD_FILE:routePassword}}};
 await l.reconcile('bookkeeper',definition);
 service=parse(readFileSync(config.composeFile,'utf8')).services['lares-bookkeeper'];
 expect(service.environment.AGENT_OWNER_USER_ID).toBe('exact-owner');
});
it('refuses to publish agents until models.alias_prefix is set, and hands agents the prefix',async()=>{
 const l=lifecycle();
 await pool.query("DELETE FROM settings WHERE key='models.alias_prefix'");
 await expect(l.create('bookkeeper',definition)).rejects.toThrow('Set models.alias_prefix');
 await pool.query("INSERT INTO settings(key,value,updated_by) VALUES('models.alias_prefix','\"home\"','test')");
 await l.create('bookkeeper',definition);
 expect(parse(readFileSync(config.composeFile,'utf8')).services['lares-bookkeeper'].environment.LARES_MODEL_PREFIX).toBe('home');
});
it('provisions an arbitrary agent key after durable storage and before its runtime starts',async()=>{
 const masterKeyFile=join(root,'installer-gateway-master');writeFileSync(masterKeyFile,'sk-test-master-key-only');
 config.runtime.gatewayKeys={};config.runtime.gatewayMasterKeyFile=masterKeyFile;
 await pool.query("INSERT INTO settings(key,value,updated_by) VALUES('models.alias_prefix','\"lares\"','test') ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value");
 const provisioned:string[]=[];
 const ensure=vi.fn(async(options:{secretFile:string})=>{
  // The network mutation is not allowed until WorkflowStorage has durably reserved ownership.
  expect(await lifecycleRow()).toMatchObject({name:'bookkeeper',ownership:'owned'});
  writeFileSync(options.secretFile,'sk-test-agent-key-only');
 });
 const remove=vi.fn(async()=>{});
 const lifecycleRow=async()=>new WorkflowStorage(pool,pool,config.workflowTemplate,config.workflowOwner).row('bookkeeper');
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets')},docker,p=>{provisioned.push(p);},()=>{}, {ensure,remove},testWorkflowConnections,testWorkflowPrivileges);
 await l.create('bookkeeper',definition);
 expect(ensure).toHaveBeenCalledWith({gatewayUrl:'https://brain.example.com',masterKeyFile,secretFile:join(root,'secrets','bookkeeper-gateway-key'),name:'bookkeeper',aliasPrefix:'lares'});
 const service=parse(readFileSync(config.composeFile,'utf8')).services['lares-bookkeeper'];
 expect(service.environment.GATEWAY_KEY_FILE).toBe('/run/secrets/gateway-key');
 expect(parse(readFileSync(config.composeFile,'utf8')).secrets['bookkeeper-gateway-key']).toEqual({file:join(root,'secrets','bookkeeper-gateway-key')});
 expect(provisioned).toContain(masterKeyFile);expect(provisioned).toContain(join(root,'secrets','bookkeeper-gateway-key'));
 expect(l.ownedSecrets('bookkeeper')).toEqual(['bookkeeper-gateway-key']);
 expect(events.at(-1)).toBe('start:bookkeeper');
 await l.stop('bookkeeper');await (await l.prepareDelete('bookkeeper')).delete();
 expect(remove).toHaveBeenCalledWith({gatewayUrl:'https://brain.example.com',masterKeyFile,secretFile:join(root,'secrets','bookkeeper-gateway-key'),name:'bookkeeper'});
});
it('does not start an unsealed agent, persists pending failure, and permits explicit idempotent reconcile',async()=>{
 const l=lifecycle();fail='parse-nft';await expect(l.create('bookkeeper',definition)).rejects.toThrow('injected');
 expect(events).not.toContain('apply-nft');expect(events).not.toContain('start:bookkeeper');expect((await l.status('bookkeeper')).pending).toBe(true);
 fail=undefined;await l.reconcile('bookkeeper',definition);expect((await l.status('bookkeeper')).pending).toBe(false);
});
const lifecycleWith=(d:DockerBoundary)=>new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets')},d,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
it('treats a health wait that runs out as a running agent, not an error',async()=>{
 const slow:DockerBoundary={...docker,start:async n=>{events.push('start:'+n);throw new AgentNotHealthyError();}};
 const l=lifecycleWith(slow);
 await l.create('bookkeeper',definition);
 const row=await l.storage.row('bookkeeper');
 await pool.query(`INSERT INTO agent_door_connections(agent,kind,incarnation,revision,owner_email,principal)VALUES('bookkeeper','slack',$1,$1,'owner@example.test','U_OWNER')`,[row.ownership_token]);
 events=[];
 await expect(l.reconcile('bookkeeper',definition)).resolves.toEqual({pending:false,reason:null,running:true,healthy:false});
 expect(await l.status('bookkeeper')).toEqual({pending:false,reason:null});
 const after=await l.storage.row('bookkeeper');
 expect(after.applied_definition).toEqual(definition);
 expect((await pool.query("SELECT applied_revision,revision FROM agent_door_connections WHERE agent='bookkeeper'")).rows[0]).toMatchObject({applied_revision:row.ownership_token});
});
it('records applied only after stop and the egress seal succeeded, and before start',async()=>{
 const l=lifecycle();await l.create('bookkeeper',definition);
 const changed={...definition,description:'Changed text'};
 for(const step of ['stop:bookkeeper','apply-nft']){
  fail=step;events=[];
  await expect(l.reconcile('bookkeeper',changed)).rejects.toThrow('injected');
  expect(events).not.toContain('start:bookkeeper');
  expect((await l.storage.row('bookkeeper')).applied_definition).toEqual(definition);
  expect(await l.status('bookkeeper')).toMatchObject({pending:true,reason:'Runtime reconciliation in progress'});
 }
 fail=undefined;
 const seen:any[]=[];
 const probe:DockerBoundary={...docker,start:async n=>{seen.push((await l.storage.row('bookkeeper')).applied_definition);events.push('start:'+n);}};
 await lifecycleWith(probe).reconcile('bookkeeper',changed);
 expect(seen).toEqual([changed]);
});
it('keeps reading live status: running but not answering, then answering, with no new reconcile',async()=>{
 let answering=false;
 const live:DockerBoundary={...docker,start:async n=>{events.push('start:'+n);throw new AgentNotHealthyError();},inspect:async()=>({id:'abc',running:true,incarnation:null,notionRevision:null,image,mounts:[],addresses:[]}),healthy:async()=>answering};
 const l=lifecycleWith(live);await l.create('bookkeeper',definition);events=[];
 expect(await l.liveStatus('bookkeeper')).toEqual({pending:false,reason:null,running:true,healthy:false});
 answering=true;
 expect(await l.liveStatus('bookkeeper')).toEqual({pending:false,reason:null,running:true,healthy:true});
 expect(events).toEqual([]);
});
it('reports stopped when the container is down and null when Docker cannot be asked; never throws',async()=>{
 const l=lifecycle();await l.create('bookkeeper',definition);
 const stopped:DockerBoundary={...docker,inspect:async()=>({id:'abc',running:false,incarnation:null,notionRevision:null,image,mounts:[],addresses:[]}),healthy:async()=>{throw new Error('must not be asked');}};
 expect(await lifecycleWith(stopped).liveStatus('bookkeeper')).toEqual({pending:false,reason:null,running:false,healthy:null});
 const broken:DockerBoundary={...docker,inspect:async()=>{throw new Error('docker unreachable');},inventory:async()=>{throw new Error('docker unreachable');}};
 expect(await lifecycleWith(broken).liveStatus('bookkeeper')).toEqual({pending:false,reason:null,running:null,healthy:null});
 const absent:DockerBoundary={...docker,inspect:async()=>{throw new NoOwnedContainerError();}};
 const ambiguous:DockerBoundary={...docker,inspect:async()=>{throw new Error('Owned runtime inventory unavailable');}};
 expect(await lifecycleWith(ambiguous).liveStatus('bookkeeper')).toMatchObject({running:null,healthy:null});
 expect(await lifecycleWith(absent).liveStatus('bookkeeper')).toEqual({pending:false,reason:null,running:false,healthy:null});
 expect(await lifecycle().liveStatus('bookkeeper')).toEqual({pending:false,reason:null,running:null,healthy:null});
});
it('tells a running agent on an older image from one on the image this keeper renders',async()=>{
 const l=lifecycle();await l.create('bookkeeper',definition);
 const older='example/image@sha256:'+'b'.repeat(64);
 const on=(found:string,running=true)=>lifecycleWith({...docker,inspect:async()=>({id:'abc',running,incarnation:null,notionRevision:null,image:found,mounts:[],addresses:[]})});
 expect(await on(image).imageState('bookkeeper')).toBe('current');
 expect(await on(older).imageState('bookkeeper')).toBe('older');
 expect(await on(older,false).imageState('bookkeeper')).toBe('stopped');
 expect(await lifecycleWith({...docker,inspect:async()=>{throw new NoOwnedContainerError();}}).imageState('bookkeeper')).toBe('stopped');
 expect(await lifecycleWith({...docker,inspect:async()=>{throw new Error('docker unreachable');}}).imageState('bookkeeper')).toBe('unknown');
 expect(await lifecycle().imageState('nobody')).toBe('unknown');
 await pool.query("UPDATE agent_resources SET pending=true,pending_reason='Apply connection changes (restarts agent)' WHERE name='bookkeeper'");
 expect(await on(older).imageState('bookkeeper')).toBe('pending');
});
it('leaves a failed compose start applied (the console shows it as stopped) and keeps the error',async()=>{
 const l=lifecycle();fail='start:bookkeeper';await expect(l.create('bookkeeper',definition)).rejects.toThrow('injected');
 expect(events).toContain('apply-nft');expect(events.at(-1)).toBe('start:bookkeeper');
 expect(await l.status('bookkeeper')).toEqual({pending:false,reason:null});
 fail=undefined;events=[];await l.reconcile('bookkeeper',definition);
 expect(events.at(-1)).toBe('start:bookkeeper');expect(await l.status('bookkeeper')).toEqual({pending:false,reason:null});
});
it('opens the https host of an outside tool without mounting its token; plain-http service names add nothing',async()=>{
 const l=lifecycle();await l.create('bookkeeper',definition);
 const outside=(url:string,token:boolean)=>({...definition,grants:[{capability:'outside',scope:'write-with-confirm'}],autonomy:{outside:'gated'},outsideTools:[{name:'registry',url,description:'Looks up companies.',token,tools:{allow:['lookup'],read:['lookup']}}]});
 await l.saved('bookkeeper',outside('https://tools.example.org/mcp',true));
 expect(readFileSync(join(config.egressDir,'squid.conf'),'utf8')).toContain('tools.example.org');
 await l.reconcile('bookkeeper',outside('https://tools.example.org/mcp',true));
 const s=parse(readFileSync(config.composeFile,'utf8'));
 expect(s.services['lares-bookkeeper'].secrets).not.toContainEqual(expect.objectContaining({target:'outside-registry'}));
 expect(s.secrets).not.toHaveProperty('bookkeeper-outside-registry-token');
 await l.saved('bookkeeper',outside('http://registry-svc:3000/mcp',false));
 expect(readFileSync(join(config.egressDir,'squid.conf'),'utf8')).not.toContain('registry-svc');
});
it('derives the outside route hosts from saved outside tools and nothing else',async()=>{
 config.egress.legacyConsumers.push({name:'outside-route',address:'172.18.0.24',hosts:['static.example.org']});
 const acks:string[]=[];
 const withRoute:DockerBoundary={...docker,acknowledgeOutsideStage:async(_stage,source)=>{acks.push(source);}};
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets'),
  outsideCustody:{routeConsumerName:'outside-route'} as never},withRoute,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 const squid=()=>readFileSync(join(config.egressDir,'squid.conf'),'utf8');
 const routeAcl=()=>squid().split('\n').find(line=>line.startsWith('acl dst_outside-route '));
 const tool=(url:string)=>({name:'registry',url,description:'Looks up companies.',token:true,tools:{allow:['lookup'],read:['lookup']}});
 const outside=(url:string)=>({...definition,grants:[{capability:'outside',scope:'write-with-confirm'}],autonomy:{outside:'gated'},outsideTools:[tool(url)]});
 await l.create('bookkeeper',definition);
 await l.saved('bookkeeper',definition);
 expect(routeAcl()).toBe('acl dst_outside-route dstdomain static.example.org');
 // A declared tool joins the list as soon as the definition is saved.
 await l.saved('bookkeeper',outside('https://tools.example.org/mcp'));
 expect(routeAcl()).toBe('acl dst_outside-route dstdomain static.example.org tools.example.org');
 expect(squid()).toContain('http_access allow CONNECT src_outside-route dst_outside-route SSL_ports');
 expect(acks.at(-1)).toBe('172.18.0.24');
 // The agent's own list and the route list are separate: the agent never gets the static host.
 expect(squid()).toContain('acl dst_bookkeeper dstdomain');
 expect(squid().split('\n').find(line=>line.startsWith('acl dst_bookkeeper '))).not.toContain('static.example.org');
 // An entry that takes no effect (no outside grant) adds no host; neither does an internal http name.
 await l.saved('bookkeeper',{...definition,outsideTools:[tool('https://ungranted.example.org/mcp')]});
 expect(routeAcl()).toBe('acl dst_outside-route dstdomain static.example.org');
 await l.saved('bookkeeper',outside('http://registry-svc:3000/mcp'));
 expect(routeAcl()).toBe('acl dst_outside-route dstdomain static.example.org');
 // Removing the tool removes its host again.
 await l.saved('bookkeeper',outside('https://tools.example.org/mcp'));
 await l.saved('bookkeeper',definition);
 expect(routeAcl()).toBe('acl dst_outside-route dstdomain static.example.org');
 expect(squid()).not.toContain('tools.example.org');
});
it('a reseal that waits behind a definition change plans after it, so the new agent is in the firewall and the proxy',async()=>{
 const l=lifecycle();
 const squid=()=>readFileSync(join(config.egressDir,'squid.conf'),'utf8');
 let release!:()=>void,locked!:()=>void;
 const held=new Promise<void>(r=>{release=r;}),isLocked=new Promise<void>(r=>{locked=r;});
 const holder=withDefinitionNamespace(pool,async()=>{locked();await held;await l.create('bookkeeper',definition);});
 await isLocked;
 const reseal=l.resealNow();
 await new Promise(r=>setTimeout(r,200));
 release();
 await holder;await reseal;
 const address=String((await l.storage.row('bookkeeper')).address).split('/')[0];
 expect(squid()).toContain('dst_bookkeeper');
 expect(readFileSync(join(config.egressDir,readFileSync(join(config.egressDir,'installed-stage'),'utf8').trim()+'.nft'),'utf8')).toContain(address);
});
it('opens the route to a saved directory connector with no agent yet, exactly its host, and closes it when the connector is retired',async()=>{
 config.egress.legacyConsumers.push({name:'outside-route',address:'172.18.0.24',hosts:['static.example.org']});
 const withRoute:DockerBoundary={...docker,acknowledgeOutsideStage:async()=>{}};
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets'),
  outsideCustody:{routeConsumerName:'outside-route'} as never},withRoute,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 const squid=()=>readFileSync(join(config.egressDir,'squid.conf'),'utf8');
 const routeAcl=()=>squid().split('\n').find(line=>line.startsWith('acl dst_outside-route '));
 const add=(slug:string,url:string,state='setup')=>pool.query("INSERT INTO outside_connectors(slug,display_name,url,auth_kind,created_by,state) VALUES($1,$1,$2,'none','owner',$3)",[slug,url,state]);
 await pool.query('DELETE FROM outside_connectors');
 try{
  await l.create('bookkeeper',definition);
  await l.saved('bookkeeper',definition);
  expect(routeAcl()).toBe('acl dst_outside-route dstdomain static.example.org');
  await expect(l.reviewOutsideRoute('https://newcomer.example.org/mcp',Date.now()+5000)).rejects.toThrow('Outside destination is unavailable');
  // Setup and connected records each add their host, once, in the fixed order; nothing else changes the list.
  await add('newcomer','https://newcomer.example.org/mcp');
  await add('settled','https://settled.example.org/mcp','connected');
  await l.resealNow();
  expect(routeAcl()).toBe('acl dst_outside-route dstdomain newcomer.example.org settled.example.org static.example.org');
  const first=await l.reviewOutsideRoute('https://newcomer.example.org/mcp',Date.now()+5000);
  expect(first.sourceAddress).toBe('172.18.0.24');
  // The agent's own list never gets a directory host: the route is the only place it opens.
  expect(squid().split('\n').find(line=>line.startsWith('acl dst_bookkeeper '))??'').not.toContain('newcomer.example.org');
  // An agent that also names the host adds nothing twice.
  const withAgent={...definition,grants:[{capability:'outside',scope:'write-with-confirm'}],autonomy:{outside:'gated'},
   outsideTools:[{name:'registry',url:'https://settled.example.org/mcp',description:'Looks up.',token:false,tools:{allow:['lookup'],read:['lookup']}}]};
  await l.saved('bookkeeper',withAgent);
  expect(routeAcl()).toBe('acl dst_outside-route dstdomain newcomer.example.org settled.example.org static.example.org');
  // Retiring a connector removes its host, and a review taken before no longer matches. The agent's own host stays.
  await pool.query("UPDATE outside_connectors SET state='retired',retired_at=now() WHERE slug IN ('newcomer','settled')");
  await l.saved('bookkeeper',withAgent);
  expect(routeAcl()).toBe('acl dst_outside-route dstdomain settled.example.org static.example.org');
  await l.saved('bookkeeper',definition);
  expect(routeAcl()).toBe('acl dst_outside-route dstdomain static.example.org');
  expect(squid()).not.toContain('newcomer.example.org');
  await expect(l.withAppliedOutsideRoute('https://newcomer.example.org/mcp',first.policyHash,Date.now()+5000,async()=> 'ran')).rejects.toThrow('Outside destination is unavailable');
  // A plain-http record opens nothing: only https addresses are route hosts, and the table refuses the rest.
  await expect(add('plain','http://registry-svc:3000/mcp')).rejects.toThrow();
 }finally{await pool.query('DELETE FROM outside_connectors');}
});
for(const configured of ['http://proxy:8888','http://proxy:8888/'])
it(`returns the reviewed proxy address with a trailing slash when the config names it as ${configured}`,async()=>{
 config.runtime.proxyUrl=configured;
 config.egress.legacyConsumers.push({name:'outside-route',address:'172.18.0.24',hosts:[]});
 const withRoute:DockerBoundary={...docker,acknowledgeOutsideStage:async()=>{}};
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets'),
  outsideCustody:{routeConsumerName:'outside-route'} as never},withRoute,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 const withTool={...definition,grants:[{capability:'outside',scope:'write-with-confirm'}],autonomy:{outside:'gated'},
  outsideTools:[{name:'registry',url:'https://tools.example.org/mcp',description:'Looks up companies.',token:true,tools:{allow:['lookup'],read:['lookup']}}]};
 await l.create('bookkeeper',definition);
 await l.saved('bookkeeper',withTool);
 expect((await l.reviewOutsideRoute('https://tools.example.org/mcp',Date.now()+5000)).proxyUrl).toBe('http://proxy:8888/');
});
it('refuses an outside destination that is not in the applied route list and changes the policy hash when the list changes',async()=>{
 config.egress.legacyConsumers.push({name:'outside-route',address:'172.18.0.24',hosts:[]});
 const withRoute:DockerBoundary={...docker,acknowledgeOutsideStage:async()=>{}};
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets'),
  outsideCustody:{routeConsumerName:'outside-route'} as never},withRoute,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 const outside=(url:string)=>({...definition,grants:[{capability:'outside',scope:'write-with-confirm'}],autonomy:{outside:'gated'},outsideTools:[{name:'registry',url,description:'Looks up companies.',token:true,tools:{allow:['lookup'],read:['lookup']}}]});
 await l.create('bookkeeper',definition);
 await l.saved('bookkeeper',definition);
 await expect(l.reviewOutsideRoute('https://tools.example.org/mcp',Date.now()+5000)).rejects.toThrow('Outside destination is unavailable');
 await l.saved('bookkeeper',outside('https://tools.example.org/mcp'));
 const first=await l.reviewOutsideRoute('https://tools.example.org/mcp',Date.now()+5000);
 expect(first.sourceAddress).toBe('172.18.0.24');
 expect(first.proxyUrl).toBe('http://proxy:8888/');
 await expect(l.reviewOutsideRoute('https://other.example.org/mcp',Date.now()+5000)).rejects.toThrow('Outside destination is unavailable');
 // A second host changes the base policy, so a review taken before it is no longer current.
 await l.saved('bookkeeper',{...outside('https://tools.example.org/mcp'),outsideTools:[outside('https://tools.example.org/mcp').outsideTools[0]!,
  {name:'second',url:'https://second.example.org/mcp',description:'Another.',token:false,tools:{allow:['lookup'],read:['lookup']}}]});
 const second=await l.reviewOutsideRoute('https://tools.example.org/mcp',Date.now()+5000);
 expect(second.policyHash).not.toBe(first.policyHash);
 await expect(l.withAppliedOutsideRoute('https://tools.example.org/mcp',first.policyHash,Date.now()+5000,async()=> 'ran')).rejects.toThrow('Outside route changed');
});
it('has the new tool host in the route by the time discovery is previewed, for both the save and the apply the Connect screen presses',async()=>{
 config.egress.legacyConsumers.push({name:'outside-route',address:'172.18.0.24',hosts:[]});
 const withRoute:DockerBoundary={...docker,acknowledgeOutsideStage:async()=>{}};
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets'),
  outsideCustody:{routeConsumerName:'outside-route'} as never},withRoute,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 // The placeholder declaration the Connect screen saves first: one pending tool, nothing readable yet, a token to come.
 const placeholder=(url:string)=>({...definition,grants:[{capability:'outside',scope:'write-with-confirm'}],autonomy:{outside:'gated'},outsideTools:[{name:'registry',url,description:'Looks up companies.',token:true,tools:{allow:['connect-pending'],read:[]}}]});
 await l.create('bookkeeper',definition);await l.reconcile('bookkeeper',definition);
 await expect(l.reviewOutsideRoute('https://tools.example.org/mcp',Date.now()+5000)).rejects.toThrow('Outside destination is unavailable');
 // Save only: the saved definition already opens the route.
 await l.saved('bookkeeper',placeholder('https://tools.example.org/mcp'));
 await expect(l.reviewOutsideRoute('https://tools.example.org/mcp',Date.now()+5000)).resolves.toMatchObject({sourceAddress:'172.18.0.24'});
 // Apply (a reconcile with the same definition) re-seals with the host still in the route.
 await l.reconcile('bookkeeper',placeholder('https://tools.example.org/mcp'));
 await expect(l.reviewOutsideRoute('https://tools.example.org/mcp',Date.now()+5000)).resolves.toMatchObject({sourceAddress:'172.18.0.24'});
 // A second tool added through apply alone is in the route right after it.
 const two=placeholder('https://tools.example.org/mcp');
 two.outsideTools.push({name:'second',url:'https://second.example.org/mcp',description:'Another.',token:false,tools:{allow:['connect-pending'],read:[]}});
 await l.reconcile('bookkeeper',two);
 await expect(l.reviewOutsideRoute('https://second.example.org/mcp',Date.now()+5000)).resolves.toMatchObject({sourceAddress:'172.18.0.24'});
});
it('does not provision outside token files or restart an agent when only its outside declarations change',async()=>{
 const provisioned:string[]=[];
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets')},docker,(p:string)=>{provisioned.push(p);},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 await l.create('bookkeeper',definition);await l.reconcile('bookkeeper',definition);
 const withToken={...definition,grants:[{capability:'outside',scope:'write-with-confirm'}],autonomy:{outside:'gated'},outsideTools:[{name:'registry',url:'https://tools.example.org/mcp',description:'Looks up companies.',token:true,tools:{allow:['lookup'],read:['lookup']}}]};
 expect((await l.saved('bookkeeper',withToken)).pending).toBe(false);
 provisioned.length=0;await l.reconcile('bookkeeper',withToken);
 expect(provisioned).not.toContain(join(root,'secrets','bookkeeper-outside-registry-token'));
 expect(JSON.stringify(parse(readFileSync(config.composeFile,'utf8')))).not.toContain('outside-registry');
});
it('applies grant ACLs immediately without restart and defers changed mounts with a visible pending reason',async()=>{
 const l=lifecycle();await l.create('bookkeeper',definition);events=[];
 await l.saved('bookkeeper',{...definition,grants:[{capability:'notion',scope:'read'}]});
 expect(events).toEqual(['parse-squid','parse-nft','apply-nft','reload-squid']);expect(readFileSync(join(config.egressDir,'squid.conf'),'utf8')).toContain('api.notion.com');
 const changed={...definition,doors:[{kind:'slack',enabled:false,settings:{}}]};
 expect((await l.saved('bookkeeper',changed)).pending).toBe(true);expect(events).not.toContain('start:bookkeeper');
 events=[];fail='reload-squid';await expect(l.saved('bookkeeper',definition)).rejects.toThrow();expect(events.at(-1)).toBe('stop:bookkeeper');expect((await l.status('bookkeeper')).pending).toBe(true);
});
it('refuses legacy and mismatched ownership before any Docker or destructive database effect',async()=>{
 const l=lifecycle();await l.create('bookkeeper',definition);const row=await l.storage.row('bookkeeper');events=[];
 await pool.query("COMMENT ON DATABASE \""+row.workflow_database+"\" IS 'someone-else'");await expect(l.prepareDelete('bookkeeper')).rejects.toThrow('ownership');expect(events).toEqual([]);
 expect((await pool.query('SELECT datname FROM pg_database WHERE datname=$1',[row.workflow_database])).rows).toHaveLength(1);
 await pool.query("UPDATE agent_resources SET ownership='legacy',workflow_database=$1 WHERE name='bookkeeper'",[pg.getDatabase()]);
 await expect(l.prepareDelete('bookkeeper')).rejects.toThrow('ownership');expect(events).toEqual([]);
 expect((await pool.query('SELECT * FROM standing_facts')).rows).toEqual([{value:'shared-owner'}]);
});

it('deletion clears only owned current authority before slug reuse and retains attributed audit history',async()=>{
 const l=lifecycle();await l.create('bookkeeper',definition);
 await pool.query("INSERT INTO ratchet(agent,capability,level,updated_by) VALUES ('bookkeeper','notion','autonomous','owner'),('another','notion','autonomous','owner')");
 await pool.query("INSERT INTO agent_registry(name,display_name,grants,autonomy) VALUES ('bookkeeper','B','[]','{}'),('another','A','[]','{}')");
 await pool.query("INSERT INTO heartbeat(agent) VALUES ('bookkeeper/tick'),('bookkeeper-other/tick'),('another/tick')");
 await pool.query("INSERT INTO proactivity_settings(owner,agent) VALUES ('owner','bookkeeper'),('owner','*'),('owner','another')");
 await l.stop('bookkeeper');
 expect((await pool.query("SELECT level FROM ratchet WHERE agent='bookkeeper'")).rows).toEqual([{level:'autonomous'}]);
 await (await l.prepareDelete('bookkeeper','owner@example.com')).delete();
 expect((await pool.query('SELECT agent,level FROM ratchet')).rows).toEqual([{agent:'another',level:'autonomous'}]);
 expect((await pool.query('SELECT name FROM agent_registry')).rows).toEqual([{name:'another'}]);
 expect((await pool.query('SELECT agent FROM heartbeat ORDER BY agent')).rows).toEqual([{agent:'another/tick'},{agent:'bookkeeper-other/tick'}]);
 expect((await pool.query('SELECT agent FROM proactivity_settings ORDER BY agent')).rows).toEqual([{agent:'*'},{agent:'another'}]);
 expect((await pool.query("SELECT old_level,new_level,changed_by FROM ratchet_audit WHERE agent='bookkeeper' ORDER BY id DESC LIMIT 1")).rows).toEqual([{old_level:'autonomous',new_level:null,changed_by:'owner@example.com'}]);
 await l.deleted('bookkeeper');await l.create('bookkeeper',definition);
 expect((await pool.query("SELECT level FROM ratchet WHERE agent='bookkeeper'")).rows).toEqual([]);
 expect((await pool.query('SELECT * FROM standing_facts')).rows).toEqual([{value:'shared-owner'}]);
});

it.each(['parse-nft','reload-squid'])('retirement failure at %s stays visible and supports an explicit retry without save unsealing',async failure=>{
 const {registerDefinitionActions}=await import('../lib/definitions.js');
 const {resetActions,runAction}=await import('../lib/actions.js');
 const {deployedToolsFor}=await import('@lares/agent-kit/persona');
 const l=lifecycle();await l.create('bookkeeper',definition);
 const agentsDir=join(root,'agents'),retiredDir=join(root,'retired');mkdirSync(retiredDir);mkdirSync(join(agentsDir,'bookkeeper'));
 const valid={...definition,model:'test-writer',duties:'duties.md',autonomy:{}};
 writeFileSync(join(agentsDir,'bookkeeper','agent.json'),JSON.stringify(valid));writeFileSync(join(agentsDir,'bookkeeper','duties.md'),'Duties');writeFileSync(join(agentsDir,'bookkeeper','voice.md'),'Voice');
 resetActions();registerDefinitionActions({pool,agentsDir,retiredDir,secretsDir:join(root,'secrets'),ceiling:async()=>1,compose:l,storage:l,backup:{commit:async()=>{}},roleInfo:r=>({roleMd:readFileSync(join(repo,'packages/agent-kit/templates',r,'role.md'),'utf8'),deployedTools:deployedToolsFor(join(repo,'services',r))})});
 const ctx={actor:'owner@example.com',audit:async()=>{}};events=[];fail=failure;
 await expect(runAction('definition.retire',{name:'bookkeeper'},ctx)).rejects.toThrow();
 const pending={pending:true,reason:'Retirement pending; retry definition.retire'};
 expect((await runAction('definition.get',{name:'bookkeeper'},ctx) as any).runtime).toMatchObject(pending);
 expect((await runAction('definition.list',{},ctx) as any[])[0].runtime).toEqual(pending);
 expect((await l.storage.row('bookkeeper')).state).toBe('ready');
 expect((await pool.query("SELECT status FROM agent_definitions WHERE name='bookkeeper'")).rows[0].status).toBe('valid');
 fail=undefined;events=[];
 const token=join(root,'secrets','bookkeeper-slack-token');writeFileSync(token,'original-token');
 await pool.query("INSERT INTO agent_doors(agent,kind,secret_set_at) VALUES('bookkeeper','slack','2026-01-01T00:00:00Z')");
 const doorBefore=(await pool.query("SELECT * FROM agent_doors WHERE agent='bookkeeper' AND kind='slack'")).rows;
 await expect(runAction('door.connect',{name:'bookkeeper',kind:'slack',secret:'xoxb-replacement-token',signingSecret:'a'.repeat(32)},ctx)).rejects.toThrow('retirement');
 expect(readFileSync(token,'utf8')).toBe('original-token');
 expect((await pool.query("SELECT * FROM agent_doors WHERE agent='bookkeeper' AND kind='slack'")).rows).toEqual(doorBefore);
 const before=readFileSync(join(config.egressDir,'squid.conf'),'utf8');
 await expect(runAction('definition.save',{name:'bookkeeper',definition:valid,duties:'Duties',voice:'Voice'},ctx)).rejects.toThrow('retirement');
 await expect(l.saved('bookkeeper',valid)).rejects.toThrow('retirement');
 expect(events).toEqual([]);expect(readFileSync(join(config.egressDir,'squid.conf'),'utf8')).toBe(before);
 await expect(l.reconcile('bookkeeper',valid)).rejects.toThrow('retirement');
 await expect(l.secretChanged('bookkeeper')).rejects.toThrow('retirement');
 expect(await l.status('bookkeeper')).toEqual(pending);
 await expect(runAction('definition.retire',{name:'bookkeeper'},ctx)).resolves.toMatchObject({status:'retired'});
 expect((await l.storage.row('bookkeeper')).state).toBe('retired');
 expect(await l.status('bookkeeper')).toEqual({pending:false,reason:null});
 expect(events).toEqual(['stop:bookkeeper','parse-squid','parse-nft','apply-nft','reload-squid']);
});

it.each(['missing','invalid'])('refuses publication for a ready resource with %s definition before replacing any seal or compose',async corruption=>{
 const {readdirSync}=await import('node:fs');
 const l=lifecycle();await l.create('bookkeeper',definition);
 // The existing container's registry entry vanishes/corrupts while a separate valid agent reconciles.
 await pool.query("INSERT INTO agent_resources(name,address,workflow_database,ownership,ownership_token,state,applied_definition,pending) VALUES('orphan','172.18.0.30','legacy_orphan','legacy',gen_random_uuid(),'ready',$1::jsonb,false)",[JSON.stringify({...definition,name:'orphan'})]);
 config.runtime.gatewayKeys.orphan=join(root,'secrets','orphan-key');
 await pool.query("INSERT INTO agent_definitions(name,hash,definition) VALUES('orphan','previous-valid',$1::jsonb)",[JSON.stringify({...definition,name:'orphan'})]);
 await l.saved('bookkeeper',definition);
 expect(readFileSync(join(config.egressDir,'squid.conf'),'utf8')).toContain('src_orphan');
 if(corruption==='invalid')await pool.query("UPDATE agent_definitions SET definition='{}' WHERE name='orphan'");
 else await pool.query("DELETE FROM agent_definitions WHERE name='orphan'");
 const before=readdirSync(config.egressDir).sort().map(n=>[n,readFileSync(join(config.egressDir,n),'utf8')]);
 const compose=readFileSync(config.composeFile,'utf8');events=[];
 await expect(l.saved('bookkeeper',definition)).rejects.toThrow('definition');
 expect(events).toEqual([]);expect(await l.status('bookkeeper')).toMatchObject({pending:true});
 expect(readdirSync(config.egressDir).sort().map(n=>[n,readFileSync(join(config.egressDir,n),'utf8')])).toEqual(before);
 events=[];await expect(l.reconcile('bookkeeper',definition)).rejects.toThrow('definition');expect(events).toEqual([]);
 expect(readFileSync(config.composeFile,'utf8')).toBe(compose);
});

it('recovers an interrupted owned provisioning row before applying connections',async()=>{
 const l=lifecycle();
 // Crash after the durable resource reservation, before database creation/comment/ready.
 await pool.query("INSERT INTO agent_resources(name,address,workflow_database,ownership,ownership_token,runtime_control_token,state,pending) VALUES('bookkeeper','172.18.0.24','lares_11111111111141118111111111111111','owned','11111111-1111-4111-8111-111111111111','11111111-1111-4111-8111-111111111111','provisioning',true)");
 await l.reconcile('bookkeeper',definition);
 const row=await l.storage.row('bookkeeper');expect(row.state).toBe('ready');expect(row.pending).toBe(false);
 expect((await pool.query('SELECT datname FROM pg_database WHERE datname=$1',[row.workflow_database])).rows).toHaveLength(1);
 expect(events.at(-1)).toBe('start:bookkeeper');
});
it.each(['retired','deleting','legacy'])('refuses %s reconciliation before any runtime effect',async state=>{
 const l=lifecycle();await l.create('bookkeeper',definition);events=[];
 await pool.query("UPDATE agent_resources SET state=$1,ownership=$2,runtime_control_token=CASE WHEN $2='legacy' THEN NULL ELSE ownership_token END WHERE name='bookkeeper'",[state==='legacy'?'ready':state,state==='legacy'?'legacy':'owned']);
 await expect(l.reconcile('bookkeeper',definition)).rejects.toThrow();expect(events).toEqual([]);
});

it('defaults legacy runtime control to denied; exact manual adoption retains storage and failure remains pending',async()=>{
 const l=lifecycle(),token='22222222-2222-4222-8222-222222222222';
 await pool.query("INSERT INTO agent_resources(name,address,workflow_database,ownership,ownership_token,state)VALUES('bookkeeper','172.18.0.24',$1,'legacy',$2,'ready')",[pg.getDatabase(),token]);
 expect((await l.storage.row('bookkeeper')).runtime_control_token).toBeNull();
 await expect(l.reconcile('bookkeeper',definition)).rejects.toThrow();
 await expect(l.prepareSecretChange('bookkeeper')).rejects.toThrow();
 await expect(l.stop('bookkeeper')).rejects.toThrow();expect(events).toEqual([]);
 await expect(pool.query("UPDATE agent_resources SET runtime_control_token='33333333-3333-4333-8333-333333333333' WHERE name='bookkeeper'")).rejects.toThrow('runtime_control_current_incarnation');
 // The operator checks the entire retained mapping; a stale incarnation changes no row.
 const adopt=(inc:string)=>pool.query("UPDATE agent_resources SET runtime_control_token=ownership_token,pending=true,pending_reason='Manual runtime adoption requires reconcile' WHERE name='bookkeeper' AND ownership_token=$1 AND workflow_database=$2 AND address='172.18.0.24'::inet AND ownership='legacy' AND state='ready'",[inc,pg.getDatabase()]);
 expect((await adopt('33333333-3333-4333-8333-333333333333')).rowCount).toBe(0);
 expect((await adopt(token)).rowCount).toBe(1);
 await expect(l.storage.provision('bookkeeper','172.18.0.24')).rejects.toThrow('cannot be provisioned');
 fail='parse-nft';await expect(l.reconcile('bookkeeper',definition)).rejects.toThrow('injected');
 expect(events).not.toContain('start:bookkeeper');expect((await l.storage.row('bookkeeper')).pending).toBe(true);
 fail=undefined;events=[];await l.reconcile('bookkeeper',definition);
 const row=await l.storage.row('bookkeeper');expect(row).toMatchObject({ownership:'legacy',workflow_database:pg.getDatabase(),runtime_control_token:token,pending:false});
 const compose=parse(readFileSync(config.composeFile,'utf8'));expect(compose.services['lares-bookkeeper'].labels['lares.incarnation']).toBe(token);
 expect(compose.services['lares-bookkeeper'].environment.WORKFLOW_POSTGRES_URL).toContain(pg.getDatabase());
 expect(Object.keys(compose.services)).toEqual(['lares-bookkeeper']);
 await l.prepareSecretChange('bookkeeper');events=[];
 await expect(l.prepareDelete('bookkeeper')).rejects.toThrow('ownership');expect(events).toEqual([]);
 expect((await pool.query('SELECT * FROM standing_facts')).rows).toEqual([{value:'shared-owner'}]);
 await pool.query("UPDATE agent_resources SET runtime_control_token=NULL WHERE name='bookkeeper'");
 await expect(l.reconcile('bookkeeper',definition)).rejects.toThrow();await expect(l.prepareSecretChange('bookkeeper')).rejects.toThrow();expect(events).toEqual([]);
});

it('keeps unadopted legacy addresses sealed without publishing their containers',async()=>{
 const d={...definition,name:'legacy'};config.runtime.gatewayKeys.legacy=join(root,'secrets/legacy-key');
 await pool.query("INSERT INTO agent_definitions(name,hash,definition,status)VALUES('legacy','test',$1,'valid')",[JSON.stringify(d)]);
 await pool.query("INSERT INTO agent_resources(name,address,workflow_database,ownership,ownership_token,state,applied_definition,pending)VALUES('legacy','172.18.0.25','legacy_store','legacy',gen_random_uuid(),'ready',$1,false)",[JSON.stringify(d)]);
 await lifecycle().create('bookkeeper',definition);
 expect(Object.keys(parse(readFileSync(config.composeFile,'utf8')).services)).toEqual(['lares-bookkeeper']);
 expect(readFileSync(join(config.egressDir,'squid.conf'),'utf8')).toContain('172.18.0.25');
});

// The email door is gone: a definition that still declares one is refused, and an old email row of
// an earlier install is inert (it adds no claim, no mount and no console approver). Neutral fixture names.
it('refuses a definition with an email door, whatever the Google configuration says',async()=>{
 const l=lifecycle();await l.create('bookkeeper',definition);
 const secret=join(root,'secrets','google');writeFileSync(secret,'fixture',{mode:0o600});
 config.runtime.google={principal:'fixture-owner',tokenKeyFile:secret,clients:{tenant:{clientIdFile:secret,clientSecretFile:secret}}};
 const withMail={...definition,role:'chief-of-staff',doors:[{kind:'email',enabled:true}]};
 await expect(lifecycle().prepare('bookkeeper',withMail,false)).rejects.toThrow('This role does not support that door');
});

it.each([[undefined,true,false],[false,true,false],[true,false,false],[true,true,true]])('packages schedule master %s and definition %s as effective %s',async(master,on,expected)=>{
 const {lifecycleSchema}=await import('../lib/lifecycle-config.js');
 const {scheduleEnabled}=await import('@lares/agent-kit/schedule-switch');
 config=lifecycleSchema.parse({...config,runtime:{...config.runtime,schedulesLive:master}});
 expect(config.runtime.schedulesLive).toBe(master===true);
 await lifecycle().create('bookkeeper',definition);
 const env=parse(readFileSync(config.composeFile,'utf8')).services['lares-bookkeeper'].environment;
 expect(env.EVE_SCHEDULES_LIVE).toBe(master===true?'1':'0');
 expect(scheduleEnabled({...definition,schedules:{tick:{on}}},'tick',env)).toBe(expected);
 expect(()=>lifecycleSchema.parse({...config,runtime:{...config.runtime,schedulesLive:'true'}})).toThrow();
});
it('ignores an unsupported egress endpoint from an older config, with a log line',async()=>{
 const {lifecycleSchema}=await import('../lib/lifecycle-config.js');
 const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
 try{
  const parsed=lifecycleSchema.parse({...config,egress:{...config.egress,endpoints:{...config.egress.endpoints,RETIRED_URL:'https://old.example.org'}}});
  expect(parsed.egress.endpoints).toEqual(config.egress.endpoints);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('RETIRED_URL'));
 }finally{warn.mockRestore();}
});
it('owned retire/delete/recreate rotates runtime control while ordinary reconcile preserves it and legacy deletion refuses',async()=>{
 const {registerDefinitionActions}=await import('../lib/definitions.js');
 const {resetActions,runAction}=await import('../lib/actions.js');
 const {deployedToolsFor}=await import('@lares/agent-kit/persona');
 const {conversationResetRoute}=await import('@lares/agent-kit/conversation-route');
 const l=lifecycle(),agentsDir=join(root,'agents'),retiredDir=join(root,'retired');mkdirSync(retiredDir);
 await pool.query("DELETE FROM agent_definitions WHERE name='bookkeeper'");
 resetActions();registerDefinitionActions({pool,agentsDir,retiredDir,secretsDir:join(root,'secrets'),ceiling:async()=>1,compose:l,storage:l,backup:{commit:async()=>{}},roleInfo:r=>({roleMd:readFileSync(join(repo,'packages/agent-kit/templates',r,'role.md'),'utf8'),deployedTools:deployedToolsFor(join(repo,'services',r))})});
 const ctx={actor:'owner@example.test',audit:async()=>{}},valid={...definition,model:'test-writer',duties:'duties.md',autonomy:{}};
 const create=()=>runAction('definition.create',{name:'bookkeeper',startingPoint:'creative',definition:valid,duties:'Duties',voice:'Voice'},ctx);
 const secretFile=join(root,'secrets/bookkeeper-runtime-control');
 await create();const oldSecret=readFileSync(secretFile,'utf8'),oldRow=await l.storage.row('bookkeeper');
 await l.reconcile('bookkeeper',valid);expect(readFileSync(secretFile,'utf8')).toBe(oldSecret);
 await runAction('definition.retire',{name:'bookkeeper'},ctx);
 await pool.query("UPDATE agent_resources SET ownership='legacy' WHERE name='bookkeeper'");
 await expect(runAction('definition.delete',{name:'bookkeeper',confirm:true},ctx)).rejects.toThrow('ownership');
 expect(readFileSync(secretFile,'utf8')).toBe(oldSecret);
 await pool.query("UPDATE agent_resources SET ownership='owned' WHERE name='bookkeeper'");
 await runAction('definition.delete',{name:'bookkeeper',confirm:true},ctx);
 await create();const newSecret=readFileSync(secretFile,'utf8');
 expect((await l.storage.row('bookkeeper')).ownership_token).not.toBe(oldRow.ownership_token);
 expect(newSecret).not.toBe(oldSecret);
 vi.stubEnv('LARES_RUNTIME_CONTROL_SECRET_FILE',secretFile);
 try {
  const request=(secret:string)=>new Request('http://localhost/lares/runtime/conversations/reset',{method:'POST',headers:{authorization:'Basic '+Buffer.from('keeper:'+secret).toString('base64')},body:'{}'});
  const attachSession=vi.fn();
  expect((await conversationResetRoute(request(oldSecret),{attachSession})).status).toBe(401);
  expect((await conversationResetRoute(request(newSecret),{attachSession})).status).toBe(400);
  expect(attachSession).not.toHaveBeenCalled();
 }finally{vi.unstubAllEnvs();}
});
// : three agents on a server whose stored definitions still spell retired capability names.
async function oldStyleServer(){
 const names=['bookkeeper','ledger','scribe'];
 config.runtime.gatewayKeys={bookkeeper:join(root,'secrets','key'),ledger:join(root,'secrets','key-ledger'),scribe:join(root,'secrets','key-scribe')};
 const make=(name:string,grants:any[])=>({...definition,name,grants});
 const l=lifecycle();
 for(const n of names){
  await pool.query("INSERT INTO agent_definitions(name,hash,definition,valid_at,status) VALUES($1,'test',$2::jsonb,now(),'valid') ON CONFLICT(name) DO NOTHING",[n,JSON.stringify(make(n,[]))]);
  await l.create(n,make(n,[]));
 }
 for(const [n,cap] of [['bookkeeper','brain'],['ledger','atlas'],['scribe','memory']])
  await pool.query("UPDATE agent_definitions SET definition=$2::jsonb WHERE name=$1",[n,JSON.stringify(make(n,[{capability:cap,scope:'read'}]))]);
 events=[];
 return {l,make};
}
it(': converting one of three old-style agents succeeds without stopping anyone and opens nothing for the old names',async()=>{
 const {l,make}=await oldStyleServer();const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
 try{
  const converted=make('bookkeeper',[{capability:'vault',scope:'read',areas:['shared']}]);
  await l.saved('bookkeeper',converted);
  expect(events).toEqual(['parse-squid','parse-nft','apply-nft','reload-squid']);
  expect(warn.mock.calls.map(c=>String(c[0]))).toEqual([expect.stringContaining('ledger still grants atlas'),expect.stringContaining('scribe still grants memory')]);
  const squid=readFileSync(join(config.egressDir,'squid.conf'),'utf8');
  for(const n of ['bookkeeper','ledger','scribe'])expect(squid).toContain(`src_${n}`);
  for(const n of ['ledger','scribe'])expect(squid).toContain(`acl dst_${n} dstdomain brain.example.com\n`); // the infrastructure host only; nothing from the old names
 }finally{warn.mockRestore();}
});
it(': an agent that grants a retired name itself is refused before anything is marked or stopped, on save and on apply',async()=>{
 const {l,make}=await oldStyleServer();const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
 try{
  const before=await l.status('ledger');
  await expect(l.saved('ledger',make('ledger',[{capability:'atlas',scope:'read'}]))).rejects.toThrow('Agent ledger grants atlas');
  await expect(l.reconcile('ledger',make('ledger',[{capability:'atlas',scope:'read'}]))).rejects.toThrow('Agent ledger grants atlas');
  await expect(l.prepare('ledger',make('ledger',[{capability:'atlas',scope:'read'}]),false)).rejects.toThrow('Agent ledger grants atlas');
  config.runtime.gatewayKeys.newcomer=join(root,'secrets','key-newcomer');
  await expect(l.prepare('newcomer',make('newcomer',[{capability:'memory',scope:'read'}]),true)).rejects.toThrow('Agent newcomer grants memory');
  expect(events).toEqual([]);expect(await l.status('ledger')).toEqual(before);
 }finally{warn.mockRestore();}
});
it(': a real reload failure after a good plan still stops the agent',async()=>{
 const {l,make}=await oldStyleServer();const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
 try{
  const converted=make('bookkeeper',[{capability:'vault',scope:'read',areas:['shared']}]);
  fail='reload-squid';await expect(l.saved('bookkeeper',converted)).rejects.toThrow('injected');
  expect(events.at(-1)).toBe('stop:bookkeeper');expect((await l.status('bookkeeper')).pending).toBe(true);
  // The reason says what happened and what to press, not that a reconciliation is still in progress.
  expect(await l.status('bookkeeper')).toEqual({pending:true,reason:'The firewall could not be updated, so the agent was stopped; press Apply connection changes to try again.'});
 }finally{warn.mockRestore();}
});
it('skips a stored agent of the removed travel role with a message, and the other agents still publish',async()=>{
 const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
 try{
  const old={...definition,name:'wanderer',role:'travel'};
  await pool.query("INSERT INTO agent_definitions(name,hash,definition,valid_at,status) VALUES('wanderer','test',$1::jsonb,now(),'valid')",[JSON.stringify(old)]);
  await pool.query("INSERT INTO agent_resources(name,address,workflow_database,ownership,ownership_token,runtime_control_token,state,applied_definition,pending) VALUES('wanderer','172.18.0.30','legacy_travel','owned','22222222-2222-4222-8222-222222222222','22222222-2222-4222-8222-222222222222','ready',$1::jsonb,false)",[JSON.stringify(old)]);
  const l=lifecycle();await l.create('bookkeeper',definition);
  expect(warn.mock.calls.map(c=>String(c[0])).some(m=>m.includes('skipping agent wanderer')&&m.includes('no longer part of the engine'))).toBe(true);
  const doc=parse(readFileSync(config.composeFile,'utf8'));
  expect(doc.services['lares-bookkeeper']).toBeDefined();
  expect(doc.services['lares-wanderer']).toBeUndefined();
 }finally{warn.mockRestore();}
});
it('re-applies the last installed firewall at startup, unchanged, and a restart re-applies the same one',async()=>{
 const {readdirSync}=await import('node:fs');
 const firewall=vi.spyOn(docker,'firewall'),log=vi.spyOn(console,'log').mockImplementation(()=>{});
 try{
  const l=lifecycle();await l.create('bookkeeper',definition);
  await l.saved('bookkeeper',{...definition,grants:[{capability:'notion',scope:'read'}]});
  const installed=firewall.mock.calls.at(-1)![0];expect(firewall.mock.calls.at(-1)![1]).toBe(false);
  // A later seal that nft refused is never what startup applies.
  fail='apply-nft';await expect(l.saved('bookkeeper',definition)).rejects.toThrow('injected');fail=undefined;
  const files=readdirSync(config.egressDir).sort();firewall.mockClear();events=[];
  await lifecycle().resealAtStart();
  expect(events).toEqual(['parse-nft','apply-nft']);
  expect(firewall.mock.calls).toEqual([[installed,true],[installed,false]]);
  expect(readFileSync(join(config.egressDir,`${installed}.nft`),'utf8')).toContain('counter drop');
  expect(readdirSync(config.egressDir).sort()).toEqual(files);
  expect(log).toHaveBeenCalledWith('keeper: re-applied the installed outbound firewall at startup');
  // nft replaces its one table (add, delete, define), so a second start changes nothing.
  firewall.mockClear();await lifecycle().resealAtStart();
  expect(firewall.mock.calls).toEqual([[installed,true],[installed,false]]);
 }finally{firewall.mockRestore();log.mockRestore();}
});
it('changes nothing and says so in one line when no usable firewall is on record',async()=>{
 const {readdirSync}=await import('node:fs');
 const {generateEgress}=await import('../lib/egress.js');
 const error=vi.spyOn(console,'error').mockImplementation(()=>{});
 try{
  await lifecycle().resealAtStart();
  expect(events).toEqual([]);expect(readdirSync(config.egressDir)).toEqual([]);
  expect(error).toHaveBeenCalledTimes(1);expect(String(error.mock.calls[0]![0])).toContain('no firewall is on record yet');
  // A record whose firewall seals no source is never applied: that would be an empty seal.
  const stage='00000000-0000-4000-8000-000000000000';
  writeFileSync(join(config.egressDir,'installed-stage'),`${stage}\n`);writeFileSync(join(config.egressDir,`${stage}.nft`),generateEgress([]).nft);
  error.mockClear();await lifecycle().resealAtStart();
  expect(events).toEqual([]);expect(error).toHaveBeenCalledTimes(1);expect(String(error.mock.calls[0]![0])).toContain('seals no agent');
  writeFileSync(join(config.egressDir,'installed-stage'),'../elsewhere\n');
  error.mockClear();await lifecycle().resealAtStart();
  expect(events).toEqual([]);expect(error).toHaveBeenCalledTimes(1);expect(String(error.mock.calls[0]![0])).toContain('does not name a stage');
 }finally{error.mockRestore();}
});
it('logs one line when the startup re-apply fails, never throws, and the next agent change seals afresh',async()=>{
 const error=vi.spyOn(console,'error').mockImplementation(()=>{});
 try{
  await lifecycle().create('bookkeeper',definition);
  const record=readFileSync(join(config.egressDir,'installed-stage'),'utf8');
  const l=lifecycle();events=[];fail='apply-nft';
  await expect(l.resealAtStart()).resolves.toBeUndefined();
  expect(events).toEqual(['parse-nft','apply-nft']);expect(error).toHaveBeenCalledTimes(1);
  expect(String(error.mock.calls[0]![0])).toContain('could not re-apply the outbound firewall at startup (injected apply-nft)');
  expect(readFileSync(join(config.egressDir,'installed-stage'),'utf8')).toBe(record);
  fail=undefined;events=[];await l.saved('bookkeeper',definition);
  expect(events).toEqual(['parse-squid','parse-nft','apply-nft','reload-squid']);
  expect(readFileSync(join(config.egressDir,'installed-stage'),'utf8')).not.toBe(record);
 }finally{error.mockRestore();}
});
it('holds an agent change\'s seal until the startup re-apply is done, so an older firewall never replaces a newer one',async()=>{
 const log=vi.spyOn(console,'log').mockImplementation(()=>{});
 const firewall=vi.spyOn(docker,'firewall');
 try{
  await lifecycle().create('bookkeeper',definition);
  let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
  firewall.mockImplementationOnce(async()=>{events.push('startup-check');await gate;});
  const l=lifecycle();events=[];
  const startup=l.resealAtStart(),change=l.saved('bookkeeper',definition);
  await new Promise(r=>setTimeout(r,300));
  expect(events).toEqual(['startup-check']);
  release();await startup;await change;
  expect(events).toEqual(['startup-check','apply-nft','parse-squid','parse-nft','apply-nft','reload-squid']);
 }finally{firewall.mockRestore();log.mockRestore();}
});

it('opens the keeper\'s own Notion key check in the proxy on a fresh install, before any agent exists',async()=>{
 // A fresh install: the install-time deny-all proxy file, no agent, outside custody on with its route on the keeper's address.
 config.egress.legacyConsumers=[{name:'outside-route',address:'172.18.0.24',hosts:[]}];
 const stored=(await pool.query("SELECT * FROM agent_definitions WHERE name='bookkeeper'")).rows[0];
 await pool.query('DELETE FROM agent_definitions');
 writeFileSync(join(config.egressDir,'squid.conf'),'http_port 8888\nhttp_access deny all\n');
 const withRoute:DockerBoundary={...docker,acknowledgeOutsideStage:async()=>{}};
 const fresh=()=>new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets'),
  outsideCustody:{routeConsumerName:'outside-route'} as never},withRoute,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 const squid=()=>readFileSync(join(config.egressDir,'squid.conf'),'utf8');
 const allow='http_access allow CONNECT keeper_check_src keeper_check_dst SSL_ports';
 const log=vi.spyOn(console,'log').mockImplementation(()=>{}),error=vi.spyOn(console,'error').mockImplementation(()=>{});
 try{
  // Startup seals (outside custody is on) and that seal already carries the rule; the test step then changes nothing.
  let l=fresh();await l.resealAtStart();
  expect(events).toEqual(['parse-squid','parse-nft','apply-nft','reload-squid']);
  expect(squid()).toContain('acl keeper_check_src src 172.18.0.24');
  expect(squid()).toContain('acl keeper_check_dst dstdomain api.notion.com');
  expect(squid()).toContain(allow);
  expect(squid()).not.toContain('http_access allow CONNECT src_');
  events=[];await l.prepareKeeperChecks();expect(events).toEqual([]);
  // A startup seal that never reloaded the proxy: the first key test seals once, then not again.
  writeFileSync(join(config.egressDir,'squid.conf'),'http_port 8888\nhttp_access deny all\n');
  l=fresh();events=[];fail='reload-squid';await l.resealAtStart();fail=undefined;
  expect(events.at(-1)).toBe('reload-squid');
  events=[];await l.prepareKeeperChecks();
  expect(events).toEqual(['parse-squid','parse-nft','apply-nft','reload-squid']);
  expect(squid()).toContain(allow);
  events=[];await l.prepareKeeperChecks();expect(events).toEqual([]);
  // A seal that fails then is logged, never thrown: the test goes ahead and reports what it meets.
  l=fresh();fail='parse-squid';events=[];await l.prepareKeeperChecks();fail=undefined;
  expect(String(error.mock.calls.at(-1)![0])).toContain("could not open the keeper's own key checks");
  // An agent's own rules are unchanged by it: the agent never gets the keeper's host.
  await pool.query("INSERT INTO agent_definitions(name,hash,definition,valid_at,status) VALUES($1,$2,$3::jsonb,now(),'valid')",[stored.name,stored.hash,JSON.stringify(stored.definition)]);
  l=fresh();await l.create('bookkeeper',definition);
  expect(squid()).toContain(allow);
  expect(squid().split('\n').find(line=>line.startsWith('acl dst_bookkeeper '))).not.toContain('api.notion.com');
 }finally{log.mockRestore();error.mockRestore();}
});
it.each([
 ['without outside custody',false],
 ['with outside custody',true],
])('lets the keeper check a public address from its own address, %s',async(_name,withOutside)=>{
 // The keeper's own address comes from its configuration; the outside route, when there is one, is the same address.
 if(withOutside)config.egress.legacyConsumers=[{name:'outside-route',address:'172.18.0.24',hosts:[]}];
 // A fresh install, so the seal needs no registered agent.
 await pool.query('DELETE FROM agent_definitions');
 const withRoute:DockerBoundary={...docker,acknowledgeOutsideStage:async()=>{}};
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets'),keeperAddress:'172.18.0.24',
  ...(withOutside?{outsideCustody:{routeConsumerName:'outside-route'} as never}:{})},withRoute,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 const squid=()=>readFileSync(join(config.egressDir,'squid.conf'),'utf8');
 const log=vi.spyOn(console,'log').mockImplementation(()=>{});
 try{
  let during='',directDuring='';
  const out=await l.withCheckRoute({kind:'public',address:'https://reader.example.org',host:'reader.example.org',port:443},async()=>{during=squid();return 'checked';});
  expect(out).toBe('checked');
  expect(during).toContain('acl keeper_check_src src 172.18.0.24');
  expect(during).toMatch(/acl keeper_check_dst dstdomain api\.notion\.com api\.openai\.com api\.mistral\.ai reader\.example\.org/);
  // Closed again afterwards: the host is gone, the keeper's standing rule stays.
  expect(squid()).not.toContain('reader.example.org');
  expect(squid()).toContain('acl keeper_check_dst dstdomain api.notion.com');
  // A private address still takes the direct route and never the proxy.
  await l.withCheckRoute({kind:'private',address:'http://10.0.0.5:8080',host:'10.0.0.5',port:8080,ip:'10.0.0.5'},async()=>{
   directDuring=readFileSync(join(config.egressDir,readFileSync(join(config.egressDir,'installed-stage'),'utf8').trim()+'.nft'),'utf8');
   expect(squid()).not.toContain('10.0.0.5');return 'checked';});
  expect(directDuring).toContain('ip daddr 10.0.0.5 tcp dport 8080 accept');
 }finally{log.mockRestore();}
});
it('plans the key-check fallback seal only once a running definition change is done, so it never installs a stale seal',async()=>{
 const {withDefinitionNamespace}=await import('../lib/definition-namespace.js');
 config.egress.legacyConsumers=[{name:'outside-route',address:'172.18.0.24',hosts:[]}];
 const stored=(await pool.query("SELECT * FROM agent_definitions WHERE name='bookkeeper'")).rows[0];
 await pool.query('DELETE FROM agent_definitions');
 const withRoute:DockerBoundary={...docker,acknowledgeOutsideStage:async()=>{}};
 const fresh=()=>new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets'),
  outsideCustody:{routeConsumerName:'outside-route'} as never},withRoute,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 const log=vi.spyOn(console,'log').mockImplementation(()=>{});
 try{
  let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
  // A definition change holds the namespace and creates an agent once released.
  const change=withDefinitionNamespace(pool,async()=>{
   await gate;
   await pool.query("INSERT INTO agent_definitions(name,hash,definition,valid_at,status) VALUES($1,$2,$3::jsonb,now(),'valid')",[stored.name,stored.hash,JSON.stringify(stored.definition)]);
   await fresh().create('bookkeeper',definition);
  });
  const fallback=fresh().prepareKeeperChecks();
  await new Promise(r=>setTimeout(r,200));
  release();await change;await fallback;
  const squid=readFileSync(join(config.egressDir,'squid.conf'),'utf8');
  expect(squid).toContain('acl src_bookkeeper src');
  expect(squid).toContain('http_access allow CONNECT keeper_check_src keeper_check_dst SSL_ports');
 }finally{log.mockRestore();}
});
it('opens nothing for the keeper without outside custody, which is what names its address',async()=>{
 const l=lifecycle();await l.prepareKeeperChecks();
 expect(events).toEqual([]);
 await l.create('bookkeeper',definition);
 expect(readFileSync(join(config.egressDir,'squid.conf'),'utf8')).not.toContain('keeper_check');
});

it('lets the startup clean-up of a stranded check route wait for a Check already running, never removing its route or marker',async()=>{
 const marker=join(config.egressDir,'connector-check.pending');
 // A fresh install, so the seal needs no registered agent.
 await pool.query('DELETE FROM agent_definitions');
 mkdirSync(config.egressDir,{recursive:true});writeFileSync(marker,'1\n');
 const l=lifecycle();
 const log=vi.spyOn(console,'log').mockImplementation(()=>{});
 try{
  let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
  let checking=false;
  const check=l.withCheckRoute({kind:'private',address:'http://10.0.0.5:8080',host:'10.0.0.5',port:8080,ip:'10.0.0.5'},async()=>{checking=true;await gate;return 'checked';});
  let cleared:boolean|undefined;
  const clear=l.clearStrandedCheckRoute().then(ok=>{cleared=ok;return ok;});
  await new Promise(r=>setTimeout(r,200));
  // The Check holds its route: the clean-up has not run, so the marker of the running Check is still there.
  expect(checking).toBe(true);
  expect(cleared).toBeUndefined();
  expect(existsSync(marker)).toBe(true);
  release();
  expect(await check).toBe('checked');
  expect(await clear).toBe(true);
  expect(existsSync(marker)).toBe(false);
  expect(readFileSync(join(config.egressDir,'squid.conf'),'utf8')).not.toContain('10.0.0.5');
  // And the other way round: a Check that arrives during the clean-up waits for it.
  writeFileSync(marker,'1\n');
  const order:string[]=[];
  const clean=l.clearStrandedCheckRoute().then(ok=>{order.push('cleared');return ok;});
  const next=l.withCheckRoute({kind:'private',address:'http://10.0.0.5:8080',host:'10.0.0.5',port:8080,ip:'10.0.0.5'},async()=>{order.push('check');return 'checked';});
  expect(await clean).toBe(true);expect(await next).toBe('checked');
  expect(order).toEqual(['cleared','check']);
  expect(existsSync(marker)).toBe(false);
 }finally{log.mockRestore();}
});

it('seals afresh at startup after a Check was cut short, never replaying its temporary private route',async()=>{
 const marker=join(config.egressDir,'connector-check.pending');
 const installedNft=()=>readFileSync(join(config.egressDir,readFileSync(join(config.egressDir,'installed-stage'),'utf8').trim()+'.nft'),'utf8');
 const log=vi.spyOn(console,'log').mockImplementation(()=>{}),error=vi.spyOn(console,'error').mockImplementation(()=>{});
 try{
  await lifecycle().create('bookkeeper',definition);
  // A Check whose route could not be closed: the installed firewall still carries it, and the marker stays.
  const l=lifecycle();
  await expect(l.withCheckRoute({kind:'private',address:'http://10.0.0.5:8080',host:'10.0.0.5',port:8080,ip:'10.0.0.5'},async()=>{fail='parse-squid';return 'checked';})).rejects.toThrow('could not be closed');
  fail=undefined;
  const widened=readFileSync(join(config.egressDir,'installed-stage'),'utf8').trim();
  expect(installedNft()).toContain('10.0.0.5');expect(existsSync(marker)).toBe(true);
  // The next start seals from the settings alone: the recorded stage with the route is never applied again.
  events=[];const firewall=vi.spyOn(docker,'firewall');
  try{
   await lifecycle().resealAtStart();
   expect(firewall.mock.calls.some(([stage])=>stage===widened)).toBe(false);
  }finally{firewall.mockRestore();}
  expect(installedNft()).not.toContain('10.0.0.5');
  expect(existsSync(marker)).toBe(false);
  expect(await lifecycle().clearStrandedCheckRoute()).toBe(true);
  // If that fresh seal fails, the recorded firewall is replayed (better than none) and the marker stays for the clean-up.
  writeFileSync(marker,'1\n');
  const recorded=readFileSync(join(config.egressDir,'installed-stage'),'utf8').trim();
  const again=vi.spyOn(docker,'firewall');
  try{
   events=[];fail='parse-squid';await lifecycle().resealAtStart();fail=undefined;
   expect(again.mock.calls).toEqual([[recorded,true],[recorded,false]]);
  }finally{again.mockRestore();}
  expect(existsSync(marker)).toBe(true);
  expect(error.mock.calls.map(c=>String(c[0])).join('\n')).toContain('could not seal the outbound firewall afresh at startup');
 }finally{log.mockRestore();error.mockRestore();}
});
it('counts an agent as a connector consumer by the definition it runs on, also while a pending one drops the grant',async()=>{
 const l=lifecycle();await l.create('bookkeeper',definition);
 const withGrant={...definition,grants:[{capability:'read_url',scope:'read'}]};
 expect(await l.agentsHolding('read_url')).toEqual([]);
 // It runs on a definition that reads URLs; the definition waiting to be applied no longer does.
 await pool.query('UPDATE agent_resources SET applied_definition=$1::jsonb WHERE name=$2',[JSON.stringify(withGrant),'bookkeeper']);
 expect(await l.agentsHolding('read_url')).toEqual(['bookkeeper']);
 // And the other way round: a definition waiting to be applied that adds the grant counts too.
 await pool.query('UPDATE agent_resources SET applied_definition=$1::jsonb WHERE name=$2',[JSON.stringify(definition),'bookkeeper']);
 await pool.query('UPDATE agent_definitions SET definition=$1::jsonb WHERE name=$2',[JSON.stringify(withGrant),'bookkeeper']);
 expect(await l.agentsHolding('read_url')).toEqual(['bookkeeper']);
});
it('keeps each connector consumer from starting by itself again right after its restart, and counts a failure there as failed',async()=>{
 const order:string[]=[];
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets')},
  {...docker,setAutoRestart:async(name:string,on:boolean)=>{order.push(`policy ${name}:${on}`);if(name==='beta')throw new Error('docker down');}},()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 vi.spyOn(l,'agentsHolding').mockResolvedValue(['alpha','beta','gamma']);
 vi.spyOn(l,'applyInstallationSettings').mockImplementation(async(name:string)=>{order.push(`restart ${name}`);return 'restarted';});
 expect(await l.restartConnectorConsumers(CONNECTORS[0]!)).toEqual({failed:['beta']});
 expect(order).toEqual(['restart alpha','policy alpha:false','restart beta','policy beta:false','restart gamma','policy gamma:false']);
});
it('clears the pending mark its own failed settings restart left, so putting the previous settings back can start the agent again',async()=>{
 const l=lifecycle();await l.create('bookkeeper',definition);
 vi.spyOn(l,'agentsHolding').mockResolvedValue(['bookkeeper']);
 // Stands in for the real restart: an agent still marked pending is left waiting, as applyInstallationSettings does.
 vi.spyOn(l,'applyInstallationSettings').mockImplementation(async(name:string)=>(await pool.query('SELECT pending FROM agent_resources WHERE name=$1',[name])).rows[0].pending?'waiting':'restarted');
 const restartFailed='A settings change stopped this agent and it could not start again; press Apply connection changes to start it.';
 await pool.query('UPDATE agent_resources SET pending=true,pending_reason=$2 WHERE name=$1',['bookkeeper',restartFailed]);
 expect(await l.restartConnectorConsumers(CONNECTORS[0]!)).toEqual({failed:[]});
 expect((await pool.query('SELECT pending FROM agent_resources WHERE name=$1',['bookkeeper'])).rows[0].pending).toBe(false);
 // Any other pending reason, such as a definition waiting to be applied, is left as it is: the agent is waiting.
 await pool.query('UPDATE agent_resources SET pending=true,pending_reason=$2 WHERE name=$1',['bookkeeper','A definition change is waiting to be applied.']);
 expect(await l.restartConnectorConsumers(CONNECTORS[0]!)).toEqual({failed:['bookkeeper']});
 expect((await pool.query('SELECT pending_reason FROM agent_resources WHERE name=$1',['bookkeeper'])).rows[0].pending_reason).toBe('A definition change is waiting to be applied.');
});
it('keeps each connector consumer\'s log in the keeper\'s data folder, owner-only, and fails when one cannot be read',async()=>{
 const {statSync}=await import('node:fs');
 let broken=false;
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets')},
  {...docker,logs:async(name:string)=>{if(broken)throw new Error('docker down');return `log of ${name}\n`;}},()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 vi.spyOn(l,'agentsHolding').mockResolvedValue(['alpha','beta']);
 await l.saveConnectorConsumerLogs(CONNECTORS[0]!);
 const dir=join(l.stateDir,'consumer-logs');
 const files=readdirSync(dir).sort();
 expect(files).toHaveLength(2);
 expect(files[0]).toMatch(/^alpha-before-readability-change-.*\.log$/);
 expect(readFileSync(join(dir,files[0]!),'utf8')).toBe('log of alpha\n');
 expect(statSync(join(dir,files[1]!)).mode&0o777).toBe(0o600);
 broken=true;
 await expect(l.saveConnectorConsumerLogs(CONNECTORS[0]!)).rejects.toThrow('docker down');
});
it('stops every connector consumer it can and names those it could not',async()=>{
 const tried:string[]=[];
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets')},
  {...docker,stop:async(name:string)=>{tried.push(name);if(name==='alpha')throw new Error('docker down');}},()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 vi.spyOn(l,'agentsHolding').mockResolvedValue(['alpha','beta']);
 expect(await l.stopConnectorConsumers(CONNECTORS[0]!)).toEqual({failed:['alpha']});
 expect(tried).toEqual(['alpha','beta']);
});
it('fails a consumer hold when Docker cannot change any one consumer, after still trying the others',async()=>{
 const tried:string[]=[];
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets')},
  {...docker,setAutoRestart:async(name:string,on:boolean)=>{tried.push(`${name}:${on}`);if(name==='alpha')throw new Error('docker down');}},()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 vi.spyOn(l,'agentsHolding').mockResolvedValue(['alpha','beta']);
 await expect(l.holdConnectorConsumers(CONNECTORS[0]!,true)).rejects.toThrow('docker down');
 expect(tried).toEqual(['alpha:false','beta:false']);
 tried.length=0;
 await expect(l.holdConnectorConsumers(CONNECTORS[0]!,false)).rejects.toThrow('docker down');
 expect(tried).toEqual(['alpha:true','beta:true']);
});

// After a reboot Docker leaves agents whose runtime folder was missing at that moment off for good.
async function bootServer(names:string[]){
 config.runtime.gatewayKeys=Object.fromEntries(names.map(n=>[n,join(root,'secrets','key-'+n)]));
 const l=lifecycle();
 // The suite's setup already stored bookkeeper, so it is registered first; the rest join one by one.
 for(const n of ['bookkeeper',...names.filter(x=>x!=='bookkeeper')]){
  await pool.query("INSERT INTO agent_definitions(name,hash,definition,valid_at,status) VALUES($1,'test',$2::jsonb,now(),'valid') ON CONFLICT(name) DO NOTHING",[n,JSON.stringify({...definition,name:n})]);
  await l.create(n,{...definition,name:n});
 }
 events=[];started=[];
 return l;
}
const withInspect=async(states:Record<string,'running'|'stopped'|'absent'>,body:()=>Promise<void>)=>{
 (docker as any).inspect=async(n:string)=>{
  if(states[n]==='absent')throw new NoOwnedContainerError();
  return {id:'a'.repeat(12),running:states[n]==='running',incarnation:null,notionRevision:null,image,mounts:[],addresses:[]};
 };
 try{await body();}finally{delete (docker as any).inspect;}
};
it('starts every agent that has a stopped container after a reboot, leaves running ones alone, and one failure blocks no one',async()=>{
 const l=await bootServer(['archive','bookkeeper','ledger','scribe']);
 const log=vi.spyOn(console,'log').mockImplementation(()=>{}),error=vi.spyOn(console,'error').mockImplementation(()=>{});
 try{
  await withInspect({archive:'running',bookkeeper:'stopped',ledger:'stopped',scribe:'stopped'},async()=>{
   fail='start:ledger';
   await expect(l.startAgentsAtBoot()).resolves.toBeUndefined();
  });
  expect(events).toEqual(['start:bookkeeper','start:ledger','start:scribe']);
  expect(log).toHaveBeenCalledWith('keeper: started agent bookkeeper after the server came up');
  expect(log).toHaveBeenCalledWith('keeper: started agent scribe after the server came up');
  expect(error).toHaveBeenCalledTimes(1);
  expect(String(error.mock.calls[0]![0])).toContain('could not start agent ledger after the server came up (injected start:ledger)');
  expect(String(error.mock.calls[0]![0])).toContain('sudo lares agent start ledger');
  // Nothing else changed: no stop, no firewall, no compose rewrite.
  expect(events).not.toContain('stop:ledger');expect(events).not.toContain('apply-nft');
 }finally{log.mockRestore();error.mockRestore();fail=undefined;}
});
it('does not start a retired agent, one never started, or one with changes waiting, and says why for the last',async()=>{
 const l=await bootServer(['archive','bookkeeper','ledger','scribe']);
 const error=vi.spyOn(console,'error').mockImplementation(()=>{});
 try{
  await pool.query("UPDATE agent_resources SET state='retired' WHERE name='archive'");
  await pool.query("UPDATE agent_resources SET pending=true WHERE name='ledger'");
  await withInspect({archive:'stopped',bookkeeper:'absent',ledger:'stopped',scribe:'stopped'},()=>l.startAgentsAtBoot());
  expect(events).toEqual(['start:scribe']);
  expect(error).toHaveBeenCalledTimes(1);
  expect(String(error.mock.calls[0]![0])).toContain('agent ledger was not started at startup because it has changes waiting');
 }finally{error.mockRestore();}
});
it('leaves off the consumers of a connector startup recovery left not working, and starts every other agent',async()=>{
 const l=await bootServer(['bookkeeper','ledger']);
 const error=vi.spyOn(console,'error').mockImplementation(()=>{});
 try{
  l.attachConnectors({saved:()=>undefined,notWorkingAtStart:()=>[CONNECTORS[0]!]} as never);
  vi.spyOn(l,'agentsHolding').mockResolvedValue(['ledger']);
  await withInspect({bookkeeper:'stopped',ledger:'stopped'},()=>l.startAgentsAtBoot());
  expect(events).toEqual(['start:bookkeeper']);
  expect(error).toHaveBeenCalledTimes(1);
  expect(String(error.mock.calls[0]![0])).toContain(`agent ledger was not started at startup because the ${CONNECTORS[0]!.label} connection is not working`);
 }finally{error.mockRestore();}
});
it('starts nothing at startup while a credential change is waiting to be finished, and says so once',async()=>{
 const l=await bootServer(['bookkeeper']);
 const error=vi.spyOn(console,'error').mockImplementation(()=>{});
 try{
  l.setCredentialState(async()=>({...initialCredentialRecord(),activationIntent:{targetRevision:null}}) as any);
  await withInspect({bookkeeper:'stopped'},()=>l.startAgentsAtBoot());
  expect(events).toEqual([]);expect(error).toHaveBeenCalledTimes(1);
  expect(String(error.mock.calls[0]![0])).toContain('credential change is waiting');
 }finally{error.mockRestore();}
});
it('leaves an agent held for budget activation off at startup and starts nothing when Docker cannot be asked',async()=>{
 const l=await bootServer(['bookkeeper']);
 const error=vi.spyOn(console,'error').mockImplementation(()=>{});
 try{
  const held=new AgentLifecycle(pool,adminPool,config,{mode:'rendered',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets')},docker,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges,{current:async()=>({state:'held' as const,reason:'Native budget activation required' as const})});
  await withInspect({bookkeeper:'stopped'},()=>held.startAgentsAtBoot());
  expect(events).toEqual([]);expect(String(error.mock.calls[0]![0])).toContain('Native budget activation required');
  error.mockClear();
  await l.startAgentsAtBoot();   // no inspect on the boundary
  expect(events).toEqual([]);expect(error).not.toHaveBeenCalled();
 }finally{error.mockRestore();}
});

function personalGoogleFixture() {
 const tokenKeyFile=join(root,'secrets/personal-google-key');writeFileSync(tokenKeyFile,'fixture-key');
 const clients=Object.fromEntries(['acme','second'].map(org=>{
  const clientIdFile=join(root,`secrets/${org}-id`),clientSecretFile=join(root,`secrets/${org}-secret`);
  writeFileSync(clientIdFile,`${org}-id-value`);writeFileSync(clientSecretFile,`${org}-secret-value`);
  return [org,{clientIdFile,clientSecretFile}];
 }));
 config.runtime.google={tokenKeyFile,clients};
 return config.runtime.google;
}
const personalChief=()=>({...definition,role:'chief-of-staff',grants:[{capability:'gmail',scope:'read'}],autonomy:{}});
it('mounts personal clients without any email door, claim, legacy principal or OAuth token selection',async()=>{
 const google=personalGoogleFixture(),chief=personalChief(),provisioned:string[]=[];
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets')},docker,path=>{provisioned.push(path);},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 await l.create('bookkeeper',chief);
 const doc=parse(readFileSync(config.composeFile,'utf8')),env=doc.services['lares-bookkeeper'].environment;
 expect(Object.keys(JSON.parse(env.LARES_PERSONAL_GOOGLE_CLIENTS))).toEqual(['acme','second']);
 expect(env.TOKEN_ENC_KEY_FILE).toBe('/run/secrets/google-token-key');
 for(const name of ['GOOGLE_PRINCIPAL_ID','LARES_EMAIL_ORG','LARES_EMAIL_MAILBOX','GMAIL_PRIMARY_EMAIL','CALENDAR_PRIMARY_EMAIL'])expect(env[name]).toBeUndefined();
 for(const file of [google.tokenKeyFile,...Object.values(google.clients).flatMap(c=>[c.clientIdFile,c.clientSecretFile])])expect(provisioned).toContain(file);
 expect(JSON.stringify(env)).not.toMatch(/value|personal-google-key/);
});
it('applies Gmail mount additions/removals only on explicit reconciliation and preserves other pending agents applied setup',async()=>{
 personalGoogleFixture();
 const base={...definition,role:'chief-of-staff',grants:[],autonomy:{}},chief=personalChief();
 const l=lifecycle();await l.create('bookkeeper',base);
 const current=()=>parse(readFileSync(config.composeFile,'utf8')).services['lares-bookkeeper'].environment.LARES_PERSONAL_GOOGLE_CLIENTS;
 expect(current()).toBeUndefined();
 await pool.query("UPDATE agent_definitions SET definition=$1 WHERE name='bookkeeper'",[JSON.stringify(chief)]);
 expect((await l.saved('bookkeeper',chief)).pending).toBe(true);
 const other={...definition,name:'other'};config.runtime.gatewayKeys.other=config.runtime.gatewayKeys.bookkeeper!;
 await pool.query("INSERT INTO agent_definitions(name,definition,hash,status) VALUES('other',$1,'fixture','valid')",[JSON.stringify(other)]);
 await l.create('other',other);expect(current()).toBeUndefined();
 await l.reconcile('bookkeeper',chief);expect(current()).toBeDefined();
 await pool.query("UPDATE agent_definitions SET definition=$1 WHERE name='bookkeeper'",[JSON.stringify(base)]);
 expect((await l.saved('bookkeeper',base)).pending).toBe(true);
 await l.reconcile('other',other);expect(current()).toBeDefined();
 await l.reconcile('bookkeeper',base);expect(current()).toBeUndefined();
});
it('preflights all personal files before a definition save without affecting unrelated agents',async()=>{
 const google=personalGoogleFixture(),l=lifecycle();
 rmSync(google.clients.acme!.clientSecretFile);
 await expect(l.create('bookkeeper',definition)).resolves.toMatchObject({healthy:true});
 const before=readFileSync(config.composeFile,'utf8');events=[];
 await expect(l.prepare('bookkeeper',personalChief(),false)).rejects.toThrow('The keeper cannot see the configured personal-read file');
 expect(events).toEqual([]);expect(readFileSync(config.composeFile,'utf8')).toBe(before);
 const noGmail={...personalChief(),autonomy:{gmail:'never'}};
 await expect(l.prepare('bookkeeper',noGmail,false)).resolves.toBeUndefined();
});
it('credential preflight and rollback reconciliation preserve the applied personal client files',async()=>{
 const google=personalGoogleFixture(),chief=personalChief(),l=lifecycle();
 writeFileSync(config.runtime.passwordFile,'fixture-db');writeFileSync(config.runtime.gatewayKeys.bookkeeper!,'fixture-gateway');
 await l.create('bookkeeper',chief);
 const before=parse(readFileSync(config.composeFile,'utf8')).services['lares-bookkeeper'];
 // This is the same path used for managed credential rollback, using applied definitions.
 const state:any={...initialCredentialRecord(),effectiveRevision:null,activationIntent:{targetRevision:null}};
 l.setCredentialState(async()=>state);
 await l.credentialPreflight(['bookkeeper']);await l.reconcileCredential('bookkeeper',null);
 const after=parse(readFileSync(config.composeFile,'utf8')).services['lares-bookkeeper'];
 expect(after.environment.LARES_PERSONAL_GOOGLE_CLIENTS).toBe(before.environment.LARES_PERSONAL_GOOGLE_CLIENTS);
 expect(after.secrets).toEqual(before.secrets);
 for(const file of [google.tokenKeyFile,...Object.values(google.clients).flatMap(c=>[c.clientIdFile,c.clientSecretFile])]) {
  const content=readFileSync(file,'utf8');rmSync(file);events=[];
  await expect(l.credentialPreflight(['bookkeeper'])).rejects.toThrow();expect(events).toEqual([]);
  writeFileSync(file,content);
 }
});
it('keeps an all-legacy native client out of the personal mounts, adds only canonical personal clients, and ignores an old email row',async()=>{
 const fixture=personalGoogleFixture(),legacy=fixture.clients.acme!,chief=personalChief(),l=lifecycle();
 config.runtime.google={principal:'legacy-member',tokenKeyFile:fixture.tokenKeyFile,clients:{old_tenant:legacy}};
 await l.create('bookkeeper',chief);
 const row=await l.storage.row('bookkeeper');
 const service=()=>parse(readFileSync(config.composeFile,'utf8')).services['lares-bookkeeper'];
 expect(service().environment.LARES_PERSONAL_GOOGLE_CLIENTS).toBeUndefined();
 try {
  await pool.query("INSERT INTO users(id,display_name) VALUES('legacy-member','Fixture')");
  await pool.query("INSERT INTO oauth_tokens(principal,provider,org_id,email_address,refresh_token_enc) VALUES('legacy-member','google','old_tenant','legacy@example.invalid','fixture')");
  await pool.query(`INSERT INTO agent_door_connections(agent,kind,incarnation,revision,owner_email,principal,org,mailbox)
    VALUES('bookkeeper','email',$1,$1,'owner@example.invalid','legacy-member','old_tenant','legacy@example.invalid')`,[row.ownership_token]);
  await l.reconcile('bookkeeper',chief);
  expect(service().environment.LARES_EMAIL_ORG).toBeUndefined();
  expect(service().environment.LARES_CONSOLE_PRINCIPAL).not.toBe('owner@example.invalid');
  expect(service().environment.LARES_PERSONAL_GOOGLE_CLIENTS).toBeUndefined();
  config.runtime.google.clients.acme=fixture.clients.acme!;
  await l.reconcile('bookkeeper',chief);
  expect(service().environment.LARES_EMAIL_ORG).toBeUndefined();
  expect(Object.keys(JSON.parse(service().environment.LARES_PERSONAL_GOOGLE_CLIENTS))).toEqual(['acme']);
  expect(service().secrets.filter((s:any)=>s.target==='google-token-key')).toHaveLength(1);
 } finally {
  await pool.query("DELETE FROM agent_door_connections WHERE agent='bookkeeper'; DELETE FROM oauth_tokens WHERE principal='legacy-member'; DELETE FROM users WHERE id='legacy-member'");
 }
});

function personalMicrosoftFixture(tokenKeyFile=join(root,'secrets/personal-ms-key')) {
 const configFiles={tenantIdFile:join(root,'secrets/ms-tenant'),clientIdFile:join(root,'secrets/ms-id'),clientSecretFile:join(root,'secrets/ms-secret'),tokenKeyFile};
 for(const file of Object.values(configFiles))writeFileSync(file,'fixture');
 config.runtime.microsoft=configFiles;return configFiles;
}
it('reconciles explicit neutral grants, retains applied mounts during pending changes and preserves rollback sources',async()=>{
 const ms=personalMicrosoftFixture(),google=personalGoogleFixture();config.runtime.microsoft!.tokenKeyFile=google.tokenKeyFile;
 const base={...definition,role:'chief-of-staff',grants:[],autonomy:{}},chief={...base,grants:[{capability:'personal_mailbox',scope:'read'},{capability:'personal_calendar',scope:'read'}]};
 const l=lifecycle();writeFileSync(config.runtime.passwordFile,'fixture');writeFileSync(config.runtime.gatewayKeys.bookkeeper!,'fixture');
 await l.create('bookkeeper',base);
 const current=()=>parse(readFileSync(config.composeFile,'utf8')).services['lares-bookkeeper'];
 expect(current().environment.LARES_PERSONAL_MICROSOFT_CLIENT_ID_FILE).toBeUndefined();
 await pool.query("UPDATE agent_definitions SET definition=$1 WHERE name='bookkeeper'",[JSON.stringify(chief)]);
 expect((await l.saved('bookkeeper',chief)).pending).toBe(true);expect(current().environment.LARES_PERSONAL_MICROSOFT_CLIENT_ID_FILE).toBeUndefined();
 await l.reconcile('bookkeeper',chief);
 expect(current().environment.LARES_PERSONAL_MICROSOFT_CLIENT_ID_FILE).toBe('/run/secrets/personal-microsoft-client-id');
 expect(current().environment.LARES_PERSONAL_GOOGLE_CLIENTS).toBeDefined();
 const before=current();
 const disconnecting=credentialRecordSchema.parse({...initialCredentialRecord(),phase:'disconnecting',
  operation:{id:'11111111-1111-4111-8111-111111111111',kind:'disconnect'},effectiveRevision:null,
  activationIntent:{previousRevision:null,targetRevision:null,inventoryRevision:'a'.repeat(64),prepared:true,finishing:false}});
 l.setCredentialState(async()=>disconnecting);
 await l.credentialPreflight(['bookkeeper']);await l.reconcileCredential('bookkeeper',null);
 expect(current().secrets).toEqual(before.secrets);
 for(const file of Object.values(ms).filter(file=>file!==ms.tokenKeyFile)) {
  const content=readFileSync(file);rmSync(file);events=[];
  await expect(l.credentialPreflight(['bookkeeper'])).rejects.toThrow();expect(events).toEqual([]);writeFileSync(file,content);
 }
 await pool.query("UPDATE agent_definitions SET definition=$1 WHERE name='bookkeeper'",[JSON.stringify(base)]);await l.saved('bookkeeper',base);await l.reconcile('bookkeeper',base);
 expect(current().environment.LARES_PERSONAL_MICROSOFT_CLIENT_ID_FILE).toBeUndefined();expect(current().environment.LARES_PERSONAL_GOOGLE_CLIENTS).toBeUndefined();
});
it('preflights Microsoft-only sources before save and ignores unavailable ungranted sources',async()=>{
 const ms=personalMicrosoftFixture(),l=lifecycle();await l.create('bookkeeper',definition);
 const chief={...definition,role:'chief-of-staff',grants:[{capability:'personal_calendar',scope:'read'}],autonomy:{}};
 await expect(l.prepare('bookkeeper',chief,false)).resolves.toBeUndefined();
 rmSync(ms.clientSecretFile);const before=readFileSync(config.composeFile,'utf8');events=[];
 await expect(l.prepare('bookkeeper',chief,false)).rejects.toThrow('The keeper cannot see the configured personal-read file');expect(events).toEqual([]);expect(readFileSync(config.composeFile,'utf8')).toBe(before);
 await expect(l.prepare('bookkeeper',{...chief,autonomy:{personal_calendar:'never'}},false)).resolves.toBeUndefined();
});
const SOURCE_A='11111111-2222-4333-8444-555555555555',SOURCE_B='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
async function chiefFixture(env:Record<string,string>={}){
 const chief:any={...JSON.parse(readFileSync(join(repo,'packages/agent-kit/templates/chief-of-staff/agent.json'),'utf8')),name:'bookkeeper',role:'chief-of-staff',doors:[],grants:[]};
 writeFileSync(config.runtime.passwordFile,'synthetic-db');writeFileSync(config.runtime.gatewayKeys.bookkeeper!,'synthetic-gateway');
 config.bindings={bookkeeper:{role:'chief-of-staff',environment:env,mounts:[],secrets:{}}};
 await pool.query('UPDATE agent_definitions SET definition=$1::jsonb WHERE name=$2',[JSON.stringify(chief),'bookkeeper']);
 await pool.query("DELETE FROM settings WHERE key='notion.meetings_data_source'");
 return chief;
}
const composeEnv=()=>parse(readFileSync(config.composeFile,'utf8')).services['lares-bookkeeper'].environment;
it('hands a chief of staff the meetings source set in the console, which wins over the installation file; a cleared one removes it',async()=>{
 const chief=await chiefFixture({NOTION_MEETINGS_DATA_SOURCE_ID:SOURCE_A});
 const l=lifecycle();await l.create('bookkeeper',chief);
 expect(composeEnv().NOTION_MEETINGS_DATA_SOURCE_ID).toBe(SOURCE_A); // fallback: no console value yet
 expect(l.meetingsSourceFallback('bookkeeper')).toBe(SOURCE_A);
 await pool.query("INSERT INTO settings(key,value,updated_by) VALUES('notion.meetings_data_source',$1::jsonb,'test')",[JSON.stringify(SOURCE_B)]);
 await l.reconcile('bookkeeper',chief);
 expect(composeEnv().NOTION_MEETINGS_DATA_SOURCE_ID).toBe(SOURCE_B);
 await pool.query("UPDATE settings SET value='\"\"' WHERE key='notion.meetings_data_source'");
 await l.reconcile('bookkeeper',chief);
 expect(composeEnv().NOTION_MEETINGS_DATA_SOURCE_ID).toBeUndefined();
 await pool.query("DELETE FROM settings WHERE key='notion.meetings_data_source'");
});
it('gives a chief with no installation binding the console meetings source, and never gives it to another role',async()=>{
 const chief=await chiefFixture();config.bindings={};
 config.defaultBindings={};
 await pool.query("INSERT INTO settings(key,value,updated_by) VALUES('notion.meetings_data_source',$1::jsonb,'test')",[JSON.stringify(SOURCE_B)]);
 const l=lifecycle();await l.create('bookkeeper',chief);
 expect(composeEnv().NOTION_MEETINGS_DATA_SOURCE_ID).toBe(SOURCE_B);
 await pool.query("DELETE FROM settings WHERE key='notion.meetings_data_source'");
});
it('restarts a ready chief for a changed installation setting, and leaves one with changes waiting alone',async()=>{
 const chief=await chiefFixture();
 const l=lifecycle();await l.create('bookkeeper',chief);
 await pool.query("INSERT INTO settings(key,value,updated_by) VALUES('notion.meetings_data_source',$1::jsonb,'test')",[JSON.stringify(SOURCE_B)]);
 events=[];
 expect(await l.applyInstallationSettings('bookkeeper')).toBe('restarted');
 expect(events).toEqual(expect.arrayContaining(['stop:bookkeeper','start:bookkeeper']));
 expect(composeEnv().NOTION_MEETINGS_DATA_SOURCE_ID).toBe(SOURCE_B);
 await pool.query("UPDATE agent_resources SET pending=true,pending_reason='changes' WHERE name='bookkeeper'");
 events=[];
 expect(await l.applyInstallationSettings('bookkeeper')).toBe('waiting');
 expect(events).toEqual([]);
 await pool.query("DELETE FROM settings WHERE key='notion.meetings_data_source'");
});

it('hands a chief of staff the agent settings chosen in the console, which win over the installation file; an empty one removes it',async()=>{
 const chief=await chiefFixture({TWENTY_ORG_NUMBER_FIELD:'orgOslo',LARES_ARTICLE_AREA:'shared',DIGEST_SLACK_TARGET:'U0123ABCD'});
 await pool.query("DELETE FROM settings WHERE key LIKE 'agent_env.%'");
 const l=lifecycle();await l.create('bookkeeper',chief);
 expect(composeEnv().TWENTY_ORG_NUMBER_FIELD).toBe('orgOslo'); // no console value yet: the file's value stays
 expect(l.environmentFallback('bookkeeper','TWENTY_ORG_NUMBER_FIELD')).toBe('orgOslo');
 await pool.query("INSERT INTO settings(key,value,updated_by) VALUES('agent_env.twenty_org_number_field','\"orgBerlin\"'::jsonb,'test'),('agent_env.article_area','\"\"'::jsonb,'test'),('agent_env.console_url','\"https://console.example.com\"'::jsonb,'test')");
 await l.reconcile('bookkeeper',chief);
 const env=composeEnv();
 expect(env.TWENTY_ORG_NUMBER_FIELD).toBe('orgBerlin');
 expect(env.LARES_ARTICLE_AREA).toBeUndefined();
 expect(env.LARES_CONSOLE_URL).toBe('https://console.example.com');
 expect(env.DIGEST_SLACK_TARGET).toBe('U0123ABCD'); // untouched keys keep the file's value
 await pool.query("DELETE FROM settings WHERE key LIKE 'agent_env.%'");
});
it('gives a chief of staff the install address as the console address when none is saved; one saved by hand wins',async()=>{
 const chief=await chiefFixture();
 await pool.query("DELETE FROM settings WHERE key LIKE 'agent_env.%'");
 const withOrigin=(origin?:string)=>new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets'),
  ...(origin?{publicDoorOrigin:origin}:{})},docker,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 let l=withOrigin('https://lares.example.org');await l.create('bookkeeper',chief);
 expect(composeEnv().LARES_CONSOLE_URL).toBe('https://lares.example.org');
 expect(l.environmentDefault('LARES_CONSOLE_URL')).toBe('https://lares.example.org');
 expect(l.environmentDefault('TELEGRAM_BOT_USERNAME')).toBeUndefined();
 // Saved by hand: that address. Saved empty: the install address again.
 await pool.query("INSERT INTO settings(key,value,updated_by) VALUES('agent_env.console_url','\"https://console.example.com\"'::jsonb,'test')");
 await l.reconcile('bookkeeper',chief);expect(composeEnv().LARES_CONSOLE_URL).toBe('https://console.example.com');
 await pool.query("UPDATE settings SET value='\"\"'::jsonb WHERE key='agent_env.console_url'");
 await l.reconcile('bookkeeper',chief);expect(composeEnv().LARES_CONSOLE_URL).toBe('https://lares.example.org');
 // No install domain known (an older keeper.json): nothing is invented.
 l=withOrigin();await l.reconcile('bookkeeper',chief);expect(composeEnv().LARES_CONSOLE_URL).toBeUndefined();
 l=withOrigin('http://lares.example.org');await l.reconcile('bookkeeper',chief);expect(composeEnv().LARES_CONSOLE_URL).toBeUndefined();
 await pool.query("DELETE FROM settings WHERE key LIKE 'agent_env.%'");
});
it('reads an installation-file fallback from the agent\'s own role defaults',async()=>{
 const binding=(url:string)=>({role:'creative',environment:{LARES_CONSOLE_URL:url},mounts:[],secrets:{}});
 config.defaultBindings={'chief-of-staff':{...binding('https://chief.example.org'),role:'chief-of-staff'},creative:binding('https://creative.example.org')} as any;
 const l=lifecycle();
 expect(l.environmentFallback('writer','LARES_CONSOLE_URL','creative')).toBe('https://creative.example.org');
 expect(l.environmentFallback('chief','LARES_CONSOLE_URL','chief-of-staff')).toBe('https://chief.example.org');
 expect(l.environmentFallback('chief','LARES_CONSOLE_URL')).toBe('https://chief.example.org');
 config.bindings={writer:binding('https://own.example.org')} as any;
 expect(l.environmentFallback('writer','LARES_CONSOLE_URL','creative')).toBe('https://own.example.org');
});
it('gives a creative agent the console address too, since its Slack cards link to the console',async()=>{
 await pool.query("DELETE FROM settings WHERE key LIKE 'agent_env.%'");
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets'),publicDoorOrigin:'https://lares.example.org'},
  docker,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 await l.create('bookkeeper',definition); // the creative template
 expect(composeEnv().LARES_CONSOLE_URL).toBe('https://lares.example.org');
 // The chief-only settings stay off a creative agent.
 await pool.query("INSERT INTO settings(key,value,updated_by) VALUES('agent_env.telegram_bot_username','\"example_bot\"'::jsonb,'test'),('agent_env.console_url','\"https://console.example.com\"'::jsonb,'test')");
 await l.reconcile('bookkeeper',definition);
 expect(composeEnv().LARES_CONSOLE_URL).toBe('https://console.example.com');
 expect(composeEnv().TELEGRAM_BOT_USERNAME).toBeUndefined();
 await pool.query("DELETE FROM settings WHERE key LIKE 'agent_env.%'");
});
it('restarts a ready chief once for a changed console agent setting',async()=>{
 const chief=await chiefFixture();
 const l=lifecycle();await l.create('bookkeeper',chief);
 await pool.query("INSERT INTO settings(key,value,updated_by) VALUES('agent_env.telegram_bot_username','\"example_bot\"'::jsonb,'test')");
 events=[];
 expect(await l.applyInstallationSettings('bookkeeper')).toBe('restarted');
 expect(composeEnv().TELEGRAM_BOT_USERNAME).toBe('example_bot');
 await pool.query("DELETE FROM settings WHERE key LIKE 'agent_env.%'");
});
const SETTINGS_RESTART_FAILED='A settings change stopped this agent and it could not start again; press Apply connection changes to start it.';
it('leaves an agent that a settings restart could not start again pending with a plain reason, reports the failure, and Apply brings it back',async()=>{
 const chief=await chiefFixture();
 const l=lifecycle();await l.create('bookkeeper',chief);
 await pool.query("INSERT INTO settings(key,value,updated_by) VALUES('agent_env.telegram_bot_username','\"example_bot\"'::jsonb,'test')");
 try{
  events=[];fail='start:bookkeeper';
  // A plain start failure, not a health wait that ran out: the agent is left stopped.
  await expect(l.applyInstallationSettings('bookkeeper')).rejects.toThrow('injected start:bookkeeper');
  expect(events.filter(event=>event==='stop:bookkeeper'||event==='start:bookkeeper')).toEqual(['stop:bookkeeper','start:bookkeeper']);
  expect((await pool.query("SELECT pending,pending_reason FROM agent_resources WHERE name='bookkeeper'")).rows[0]).toEqual({pending:true,pending_reason:SETTINGS_RESTART_FAILED});
  // This is what the console reads to show the Apply button and the reason next to it.
  expect(await l.status('bookkeeper')).toEqual({pending:true,reason:SETTINGS_RESTART_FAILED});
  // A second settings change leaves it alone: it has a change waiting.
  fail=undefined;events=[];
  expect(await l.applyInstallationSettings('bookkeeper')).toBe('waiting');expect(events).toEqual([]);
  // Apply: the agent starts again on its last valid definition, with the changed setting.
  expect(await l.reconcile('bookkeeper',chief)).toEqual({pending:false,reason:null,running:true,healthy:true});
  expect(events).toContain('start:bookkeeper');
  expect(await l.status('bookkeeper')).toEqual({pending:false,reason:null});
  expect(composeEnv().TELEGRAM_BOT_USERNAME).toBe('example_bot');
 }finally{fail=undefined;await pool.query("DELETE FROM settings WHERE key LIKE 'agent_env.%'");}
});
it('marks the agent pending when the firewall step of a settings restart fails, too',async()=>{
 const chief=await chiefFixture();
 const l=lifecycle();await l.create('bookkeeper',chief);
 try{
  events=[];fail='apply-nft';
  await expect(l.applyInstallationSettings('bookkeeper')).rejects.toThrow('injected apply-nft');
  expect(events).toContain('stop:bookkeeper');expect(events).not.toContain('start:bookkeeper');
  expect(await l.status('bookkeeper')).toEqual({pending:true,reason:SETTINGS_RESTART_FAILED});
 }finally{fail=undefined;}
});
it('does not mark a running agent pending when a step after a healthy settings restart fails, and still reports that failure',async()=>{
 const chief=await chiefFixture();
 const agentDir=join(root,'agents','bookkeeper');mkdirSync(agentDir);
 writeFileSync(join(agentDir,'agent.json'),JSON.stringify(chief));writeFileSync(join(agentDir,'duties.md'),'Restart duties.\n');writeFileSync(join(agentDir,'voice.md'),'Restart voice.\n');
 await lifecycle().create('bookkeeper',chief);
 // The start succeeds and the agent is running; someone saves the definition while it starts, so the
 // keeper refuses to record which definition is applied.
 const editedWhileStarting:DockerBoundary={...docker,start:async(n,address)=>{started.push(address);await step('start:'+n);writeFileSync(join(agentDir,'duties.md'),'Edited while the agent was starting.\n');}};
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets')},editedWhileStarting,()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 events=[];
 await expect(l.applyInstallationSettings('bookkeeper')).rejects.toThrow('Definition files changed while the runtime was starting');
 expect(events.filter(event=>event==='stop:bookkeeper'||event==='start:bookkeeper')).toEqual(['stop:bookkeeper','start:bookkeeper']);
 expect((await pool.query("SELECT pending,pending_reason FROM agent_resources WHERE name='bookkeeper'")).rows[0]).toEqual({pending:false,pending_reason:null});
 expect(await l.status('bookkeeper')).toEqual({pending:false,reason:null});
});
it('still reports the restart failure itself when the stopped agent cannot be marked pending either',async()=>{
 const chief=await chiefFixture();
 const l=lifecycle();await l.create('bookkeeper',chief);
 const query=pool.query.bind(pool) as (...args:any[])=>Promise<any>;
 const marking=vi.spyOn(pool,'query').mockImplementation(((...args:any[])=>
  Array.isArray(args[1])&&args[1][1]===SETTINGS_RESTART_FAILED?Promise.reject(new Error('injected update failure')):query(...args)) as any);
 try{
  fail='start:bookkeeper';
  const error:any=await l.applyInstallationSettings('bookkeeper').then(()=>undefined,(e:unknown)=>e);
  expect(error).toBeInstanceOf(Error);expect(error.message).toBe('injected start:bookkeeper');
  expect(error.cause).toBeInstanceOf(AggregateError);
  expect(error.cause.errors.map((e:Error)=>e.message)).toEqual(['injected update failure']);
 }finally{marking.mockRestore();fail=undefined;}
 expect((await l.status('bookkeeper')).pending).toBe(false);
});
it('lets a reply in progress finish before a settings restart, and restarts anyway after the limit',async()=>{
 const chief=await chiefFixture();
 let busyFor=2,always=false;
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets')},
  {...docker,busy:async()=>always||busyFor-->0},()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 l.replyDrain={limitMs:60_000,pollMs:1};
 await l.create('bookkeeper',chief);
 events=[];
 expect(await l.applyInstallationSettings('bookkeeper')).toBe('restarted');
 expect(busyFor).toBe(-2); // polled again right before the stop
 // Always busy: it gives up at the limit and restarts anyway, saying so.
 const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
 try{
  always=true;l.replyDrain={limitMs:5,pollMs:1};events=[];
  expect(await l.applyInstallationSettings('bookkeeper')).toBe('restarted');
  expect(events).toEqual(expect.arrayContaining(['stop:bookkeeper']));
  expect(warn.mock.calls.map(c=>String(c[0])).join('\n')).toContain('restarting it anyway');
 }finally{warn.mockRestore();}
});
it('looks again right before the stop, so a reply that began while the log was being saved is not cut off',async()=>{
 const chief=await chiefFixture();
 let busy=false;
 const order:string[]=[];
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets')},
  {...docker,
   // A delivery arrives while the log is being saved; the reply ends a few polls later.
   logs:async(name:string)=>{busy=true;order.push('logs');return `log of ${name}\n`;},
   busy:async()=>{order.push('busy:'+busy);if(busy){busy=false;return true;}return false;},
   stop:async(n:string)=>{order.push('stop');await docker.stop(n);}},()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 l.replyDrain={limitMs:60_000,pollMs:1};
 await l.create('bookkeeper',chief);
 order.length=0;
 expect(await l.applyInstallationSettings('bookkeeper')).toBe('restarted');
 expect(order).toEqual(['busy:false','logs','busy:true','busy:false','stop']);
});
it('keeps the agent\'s log before a settings restart, and leaves the agent running when it cannot be kept',async()=>{
 const chief=await chiefFixture();
 let broken=false;
 const l=new AgentLifecycle(pool,adminPool,config,{mode:'overlay',agentsDir:join(root,'agents'),secretsDir:join(root,'secrets')},
  {...docker,logs:async(name:string)=>{if(broken)throw new Error('docker down');return `log of ${name}\n`;}},()=>{},()=>{},undefined,testWorkflowConnections,testWorkflowPrivileges);
 await l.create('bookkeeper',chief);
 events=[];
 expect(await l.applyInstallationSettings('bookkeeper')).toBe('restarted');
 const dir=join(l.stateDir,'consumer-logs');
 expect(readdirSync(dir).some(f=>f.startsWith('bookkeeper-before-settings-change-'))).toBe(true);
 // A restart that a connector change already saved the log for does not save it twice.
 const before=readdirSync(dir).length;
 await l.applyInstallationSettings('bookkeeper',{logsSaved:true});
 expect(readdirSync(dir)).toHaveLength(before);
 const error=vi.spyOn(console,'error').mockImplementation(()=>{});
 try{
  broken=true;events=[];
  expect(await l.applyInstallationSettings('bookkeeper')).toBe('waiting');
  expect(events.filter(e=>/^(stop|start):/.test(e))).toEqual([]);
 }finally{error.mockRestore();}
});

// A fresh install: the chief of staff's default binding mounts no bookmark key. Saving Karakeep from the console
// gives it to the agent that files bookmarks (the digest), restarts it and opens its way out; Disconnect takes it back.
async function bookmarkInstall(){
 const chief:any={...JSON.parse(readFileSync(join(repo,'packages/agent-kit/templates/chief-of-staff/agent.json'),'utf8')),name:'bookkeeper',role:'chief-of-staff',doors:[]};
 await pool.query('UPDATE agent_definitions SET definition=$1::jsonb WHERE name=$2',[JSON.stringify(chief),'bookkeeper']);
 writeFileSync(config.runtime.passwordFile,'synthetic-db');writeFileSync(config.runtime.gatewayKeys.bookkeeper!,'synthetic-gateway');
 config.defaultBindings={'chief-of-staff':{role:'chief-of-staff',environment:{},mounts:[],secrets:{}}};
 const l=lifecycle();
 const settings=new ConnectorSettings({stateDir:l.stateDir,secretsDir:join(root,'secrets'),startingAddress:()=>undefined,resolve:async()=>undefined,
  newKeyFile:{uid:process.getuid!(),gid:process.getgid!(),mode:0o600},check:async()=>'ok',log:()=>{},
  withCheckRoute:(_target,run)=>run(),reseal:()=>l.resealNow(),
  restartConsumers:c=>l.restartConnectorConsumers(c),stopConsumers:c=>l.stopConnectorConsumers(c),
  holdConsumers:(c,hold)=>l.holdConnectorConsumers(c,hold),saveConsumerLogs:c=>l.saveConnectorConsumerLogs(c),
  hasMountedConsumer:c=>l.hasMountedConsumer(c)});
 l.attachConnectors(settings);
 await l.create('bookkeeper',chief);
 events=[];
 const service=()=>parse(readFileSync(config.composeFile,'utf8')).services['lares-bookkeeper'];
 const proxy=()=>readFileSync(join(config.egressDir,'squid.conf'),'utf8');
 const row=async()=>(await settings.statusChecked()).find(s=>s.id==='karakeep')!;
 const save=async()=>{await settings.save('karakeep',{address:'https://bookmarks.example.com',key:'synthetic-bookmark-key'},'Ada');return settings.settled('karakeep');};
 return {l,settings,chief,service,proxy,row,save};
}
it('gives the bookmark key to the agent that files bookmarks on a console save, and takes it back on disconnect',async()=>{
 const {l,settings,service,proxy,row,save}=await bookmarkInstall();
 expect(service().environment.KARAKEEP_API_KEY_FILE).toBeUndefined();
 expect(await l.consumersOf(connectorById('karakeep')!)).toEqual(['bookkeeper']);
 expect(await save()).toBe('ok');
 expect(service().environment.KARAKEEP_API_KEY_FILE).toBe('/run/secrets/karakeep-api-key');
 expect(service().environment.KARAKEEP_URL).toBe('https://bookmarks.example.com');
 expect(events).toContain('stop:bookkeeper');expect(events).toContain('start:bookkeeper');
 expect(proxy()).toContain('bookmarks.example.com');
 expect(await row()).toMatchObject({state:'connected'});
 events=[];
 await settings.disconnect('karakeep','Ada');
 expect(await settings.settled('karakeep')).toBe('ok');
 expect(service().environment.KARAKEEP_API_KEY_FILE).toBeUndefined();
 expect(service().environment.KARAKEEP_URL).toBeUndefined();
 expect(events).toContain('stop:bookkeeper');expect(events).toContain('start:bookkeeper');
 expect(proxy()).not.toContain('bookmarks.example.com');
 expect(await row()).toMatchObject({state:'not-connected'});
});
it('puts the agent back without the bookmark key when its restart fails',async()=>{
 const {service,proxy,row,save,settings}=await bookmarkInstall();
 const start=vi.spyOn(docker,'start');start.mockRejectedValueOnce(new Error('injected start'));
 try{
  expect(await save()).toBe('put-back');
  // Once with the key (failed), once without it (the previous settings).
  expect(start).toHaveBeenCalledTimes(2);
 }finally{start.mockRestore();}
 expect(service().environment.KARAKEEP_API_KEY_FILE).toBeUndefined();
 expect(proxy()).not.toContain('bookmarks.example.com');
 expect(settings.saved('karakeep')).toBeUndefined();
 expect(readFileSync(join(root,'secrets','karakeep-api-key'),'utf8')).toBe('');
 expect(await row()).toMatchObject({state:'put-back'});
});
// The row reads what the agents are running with, so a change still waiting to be applied alters nothing.
it('reads Connected from what is mounted, not from a role change still waiting to be applied',async()=>{
 const {l,chief,row,save}=await bookmarkInstall();
 expect(await save()).toBe('ok');
 const pending={...definition,name:'bookkeeper'};
 await pool.query('UPDATE agent_definitions SET definition=$1::jsonb WHERE name=$2',[JSON.stringify(pending),'bookkeeper']);
 await pool.query("UPDATE agent_resources SET pending=true WHERE name='bookkeeper'");
 expect((await l.storage.row('bookkeeper')).applied_definition.role).toBe(chief.role);
 expect(await row()).toMatchObject({state:'connected'});
});
it('does not call Karakeep connected when no running agent mounts its key',async()=>{
 const {row,save,service}=await bookmarkInstall();
 expect(await save()).toBe('ok');
 expect(service().environment.KARAKEEP_API_KEY_FILE).toBe('/run/secrets/karakeep-api-key');
 // A retired agent keeps its entry in the compose file but does not run.
 await pool.query("UPDATE agent_resources SET state='retired' WHERE name='bookkeeper'");
 expect(await row()).toMatchObject({state:'not-connected',hasKey:true,note:expect.stringContaining('No agent')});
});

// A fresh install with no CRM: connecting Twenty from the console gives the agent that holds the crm capability its key,
// its address and its kind, opens its way out and restarts it; Disconnect takes all three back (and closes the host again).
async function crmInstall(options:{grant?:boolean;ownKey?:string}={}){
 const chief:any={...JSON.parse(readFileSync(join(repo,'packages/agent-kit/templates/chief-of-staff/agent.json'),'utf8')),name:'bookkeeper',role:'chief-of-staff',doors:[]};
 if(options.grant===false)chief.grants=chief.grants.filter((g:any)=>g.capability!=='crm');
 await pool.query('UPDATE agent_definitions SET definition=$1::jsonb WHERE name=$2',[JSON.stringify(chief),'bookkeeper']);
 writeFileSync(config.runtime.passwordFile,'synthetic-db');writeFileSync(config.runtime.gatewayKeys.bookkeeper!,'synthetic-gateway');
 config.defaultBindings={'chief-of-staff':{role:'chief-of-staff',environment:{},mounts:[],secrets:options.ownKey?{CRM_KEY_FILE:options.ownKey}:{}}};
 const l=lifecycle();
 const settings=new ConnectorSettings({stateDir:l.stateDir,secretsDir:join(root,'secrets'),startingAddress:()=>undefined,resolve:async()=>undefined,
  newKeyFile:{uid:process.getuid!(),gid:process.getgid!(),mode:0o600},check:async()=>'ok',log:()=>{},
  listFields:async()=>[{object:'company',name:'registry',label:'Registry',kind:'TEXT'}],
  withCheckRoute:(_target,run)=>run(),reseal:()=>l.resealNow(),
  restartConsumers:c=>l.restartConnectorConsumers(c),stopConsumers:c=>l.stopConnectorConsumers(c),
  holdConsumers:(c,hold)=>l.holdConnectorConsumers(c,hold),saveConsumerLogs:c=>l.saveConnectorConsumerLogs(c),
  hasMountedConsumer:c=>l.hasMountedConsumer(c)});
 l.attachConnectors(settings);
 await l.create('bookkeeper',chief);
 events=[];
 const service=()=>parse(readFileSync(config.composeFile,'utf8')).services['lares-bookkeeper'];
 const proxy=()=>readFileSync(join(config.egressDir,'squid.conf'),'utf8');
 const row=async()=>(await settings.statusChecked()).find(s=>s.id==='crm')!;
 const save=async(extra:object={})=>{await settings.save('crm',{address:'https://crm.example.com',key:'synthetic-crm-key',choice:'twenty',...extra},'Ada');return settings.settled('crm');};
 return {l,settings,service,proxy,row,save};
}
it('connects Twenty from the console with no file edited: key, address and kind reach the agent, and Disconnect takes them back',async()=>{
 const {l,settings,service,proxy,row,save}=await crmInstall();
 expect(service().environment.CRM_KEY_FILE).toBeUndefined();
 expect(service().environment.CRM_KIND).toBeUndefined();
 expect(await l.consumersOf(connectorById('crm')!)).toEqual(['bookkeeper']);
 expect(proxy()).not.toContain('crm.example.com');
 expect(await save()).toBe('ok');
 expect(service().environment.CRM_KEY_FILE).toBe('/run/secrets/crm-key');
 expect(service().environment.CRM_BASE_URL).toBe('https://crm.example.com');
 expect(service().environment.CRM_KIND).toBe('twenty');
 expect(events).toContain('stop:bookkeeper');expect(events).toContain('start:bookkeeper');
 expect(proxy()).toContain('crm.example.com');
 expect(await row()).toMatchObject({state:'connected',choice:'twenty'});
 expect(l.crmConnection()).toMatchObject({kind:'twenty',baseUrl:'https://crm.example.com'});
 events=[];
 await settings.disconnect('crm','Ada');
 expect(await settings.settled('crm')).toBe('ok');
 expect(service().environment.CRM_KEY_FILE).toBeUndefined();
 expect(service().environment.CRM_BASE_URL).toBeUndefined();
 expect(service().environment.CRM_KIND).toBeUndefined();
 expect(events).toContain('start:bookkeeper');
 expect(proxy()).not.toContain('crm.example.com');
 expect(await row()).toMatchObject({state:'not-connected'});
 expect(l.crmConnection()).toBeNull();
});
it('hands the saved CRM field choices to the agent, restarts it, and clears them on a switch of address',async()=>{
 const {settings,service,save}=await crmInstall();
 expect(await save()).toBe('ok');
 expect(service().environment.CRM_FIELD_MAP).toBe('{}'); // a CRM connected from nothing starts with no choices
 events=[];
 await settings.setMapping('crm',{orgNumber:'registry'},'Ada');
 expect(await settings.settled('crm')).toBe('ok');
 expect(JSON.parse(service().environment.CRM_FIELD_MAP)).toEqual({orgNumber:'registry'});
 expect(events).toContain('start:bookkeeper');
 await settings.save('crm',{address:'https://other-crm.example.com',choice:'twenty'},'Ada');
 expect(await settings.settled('crm')).toBe('ok');
 expect(service().environment.CRM_FIELD_MAP).toBe('{}'); // a new connection starts with no choices
 await settings.disconnect('crm','Ada');await settings.settled('crm');
 expect(service().environment.CRM_FIELD_MAP).toBeUndefined();
});
it('hands the pipelines value the console stored earlier as starting values until CRM field choices are saved, then not at all',async()=>{
 await pool.query("DELETE FROM settings WHERE key LIKE 'agent_env.%'");
 await pool.query("INSERT INTO settings(key,value,updated_by) VALUES('agent_env.crm_brands',$1::jsonb,'test')",[JSON.stringify('[{"id":"ONE","description":"from the console"}]')]);
 try{
  const {service,save}=await crmInstall();
  expect(service().environment.CRM_BRANDS).toBe('[{"id":"ONE","description":"from the console"}]');
  expect(service().environment.CRM_FIELD_MAP).toBeUndefined();
  expect(await save()).toBe('ok'); // connected from nothing: the choices start empty, and they are the whole truth
  expect(service().environment.CRM_FIELD_MAP).toBe('{}');
  expect(service().environment.CRM_BRANDS).toBeUndefined();
 }finally{await pool.query("DELETE FROM settings WHERE key LIKE 'agent_env.%'");}
});
it('puts the agent back with no CRM when its restart fails',async()=>{
 const {service,proxy,row,save,settings}=await crmInstall();
 const start=vi.spyOn(docker,'start');start.mockRejectedValueOnce(new Error('injected start'));
 try{ expect(await save()).toBe('put-back'); }finally{start.mockRestore();}
 expect(service().environment.CRM_KEY_FILE).toBeUndefined();
 expect(service().environment.CRM_KIND).toBeUndefined();
 expect(proxy()).not.toContain('crm.example.com');
 expect(settings.saved('crm')).toBeUndefined();
 expect(await row()).toMatchObject({state:'put-back'});
});
it('takes an older installation key away from an agent without the crm capability when a CRM is saved',async()=>{
 const ownKey=join(root,'secrets','older-crm-key');
 writeFileSync(ownKey,'synthetic-older-key');
 const {l,service,proxy,save}=await crmInstall({grant:false,ownKey});
 expect(service().environment.CRM_KEY_FILE).toBeDefined();
 expect(await l.consumersOf(connectorById('crm')!)).toEqual(['bookkeeper']);
 expect(await save()).toBe('ok');
 expect(service().environment.CRM_KEY_FILE).toBeUndefined();
 expect(events).toContain('start:bookkeeper');
 expect(proxy()).not.toContain('crm.example.com');
});
