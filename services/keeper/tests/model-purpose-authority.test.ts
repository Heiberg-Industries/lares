import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgGrantStore } from '@lares/agent-kit/grant-store';
import { bindConsoleSession, requireConsoleSessionBinding } from '@lares/agent-kit/console-turn-authority';
import { consoleSourceTransaction } from '@lares/agent-kit/console-source-transaction';
import { captureBudgetAuthorityReference, captureDoorBudgetAuthorityReference, captureDoorOtherBudgetAuthorityReference, validateBudgetAuthorityReference } from '@lares/agent-kit/budget-model-authority';
import { gatewayRawRequestHash } from '@lares/agent-kit/gateway-admission-protocol';
import { assertPrivateConsoleRequest, PRIVATE_CONSOLE_MODEL_CAPSULE_HEADER, verifiedPrivateConsoleModelMessageReceipt } from '@lares/agent-kit/private-console-envelope';
import { PgPersonalActionStore } from '@lares/agent-kit/personal-action-store';
import { attachExactApproval, reserveExactApproval } from '@lares/agent-kit/approval-execution';
import { serveModelPurposeBroker, modelPurposeDigest, modelPurposeMac, signModelPurposeRequest, type ModelPurposeRequest } from '../lib/model-purpose-broker.js';
import { modelPurposeRawBodyHash, signPrivateModelPurposeRequest } from '../../console/lib/model-purpose-capsule.js';
import { modelPurposeAckFields, parseModelPurposeAdmissionResponse } from '@lares/agent-kit/model-purpose-protocol';

const incarnation = '11111111-1111-4111-8111-111111111111';
const nonce = 'a'.repeat(43);
const sessionId = 'wrun_budget_authority';
const env = { LARES_AGENT_NAME: 'helper', LARES_AGENT_INCARNATION: incarnation, AGENT_OWNER_USER_ID: 'Owner-ID' };
const binding = { agent: 'helper', incarnation, sessionId, memberId: 'Owner-ID', admissionNonce: nonce };
const auth = (purpose = 'human') => ({ authenticator: 'lares-console', attributes: {
  user_id: 'owner@example.invalid', lares_member_id: 'Owner-ID', lares_admission_nonce: nonce, lares_purpose: purpose,
} });
const humanContext = () => ({ session: { id: sessionId, turn: { id: 'eve-turn-7', sequence: 7 }, auth: { current: auth(), initiator: auth() } } });
const emptyDigest = createHash('sha256').update('').digest('hex');
function runtimeEnvelope(op:string,input:Record<string,unknown>,key:Buffer,overrides:Record<string,unknown>={}){
  const requestId = typeof overrides.requestId==='string'?overrides.requestId:randomBytes(32).toString('base64url');
  const unsigned={agent:'helper',incarnation,requestId,timestamp:Date.now(),op,input,outcomeDigest:emptyDigest,payloadDigest:modelPurposeDigest(input),...overrides};
  const requestDigest=modelPurposeDigest(unsigned);
  const mac=modelPurposeMac(key,{direction:'runtime-to-keeper',domain:'model-purpose-runtime',agent:'helper',incarnation,operation:op,requestId:String(unsigned.requestId),requestDigest,outcomeDigest:String(unsigned.outcomeDigest),payloadDigest:String(unsigned.payloadDigest)}).toString('base64url');
  return {...unsigned,mac};
}
async function socketRequest(path:string,request:unknown){
  return new Promise<Record<string,unknown>>((resolve,reject)=>{
    const socket=createConnection(path);let buffer='';const timer=setTimeout(()=>{socket.destroy();reject(new Error('socket timeout'));},2500);
    socket.setEncoding('utf8');socket.on('connect',()=>socket.write(JSON.stringify(request)+'\n'));
    socket.on('data',chunk=>{buffer+=chunk;const newline=buffer.indexOf('\n');if(newline>=0){clearTimeout(timer);socket.end();try{resolve(JSON.parse(buffer.slice(0,newline)));}catch(error){reject(error);}}});
    socket.on('error',error=>{clearTimeout(timer);reject(error);});
  });
}
function brokerFiles(){
  const root=mkdtempSync(join(realpathSync(tmpdir()),'model-purpose-broker-')),secrets=join(root,'secrets');mkdirSync(secrets,{mode:0o700});
  const consoleKey=Buffer.alloc(32,7),runtimeKey=Buffer.alloc(32,9),consolePath=join(secrets,'console-key'),runtimePath=join(secrets,'helper-runtime-control');
  writeFileSync(consolePath,consoleKey.toString('hex')+'\n',{mode:0o440});writeFileSync(runtimePath,runtimeKey.toString('hex')+'\n',{mode:0o440});
  chmodSync(consolePath,0o440);chmodSync(runtimePath,0o440);chmodSync(secrets,0o700);
  return {root,secrets,consolePath,runtimePath,consoleKey,runtimeKey};
}
async function startBroker(pool:Pool,files:ReturnType<typeof brokerFiles>,source:unknown=pool,extras:{afterListenForTests?:(which:'console'|'runtime')=>void|Promise<void>;afterKeyOpenForTests?:(path:string)=>void|Promise<void>;designatedOwnerId?:string}={}){
  const consoleSocket=join(files.root,'console.sock'),runtimeSocket=join(files.root,'runtime.sock');
  const uid=process.getuid?.()??0,gid=process.getgid?.()??0;
  const stopBroker=await serveModelPurposeBroker(source as never,{consoleSigningKeyFile:files.consolePath,runtimeSecretsDir:files.secrets,consoleSocket,runtimeSocket,
    rootUid:uid,consoleKeyUid:uid,consoleKeyGid:gid,runtimeKeyUid:uid,runtimeKeyGid:gid,socketUid:uid,socketGid:gid,...extras});
  return {consoleSocket,runtimeSocket,stopBroker};
}
async function admittedRequest(consoleSocket:string,runtimeSocket:string,consoleKey:Buffer,runtimeKey:Buffer,request:ModelPurposeRequest){
  const challengeReply=await socketRequest(consoleSocket,{op:'request.challenge',input:request});
  expect(challengeReply.ok).toBe(true);
  const capsule=signModelPurposeRequest(consoleKey,request,String(challengeReply.challenge),String(challengeReply.challengeMac),Number(challengeReply.expiresAt));
  const receipt={method:request.method,path:request.path,rawBodyHash:request.rawBodyHash,requestId:request.requestId,purpose:request.purpose,...(request.resume?{resume:request.resume}:{})};
  const envelope=runtimeEnvelope('request.admit',{capsule,receipt},runtimeKey);
  const reply=await socketRequest(runtimeSocket,envelope);
  expect(reply.ok).toBe(true);
  expect(Object.keys(reply).sort()).toEqual(['expiresAt','ok','pendingReceipt','responseMac','responseOutcomeDigest','responsePayloadDigest','responseRequestDigest']);
  expect(reply.receipt).toBeUndefined();
  const {ok: _ok, responseMac: _responseMac, responseOutcomeDigest: _outcomeDigest,
    responsePayloadDigest: _payloadDigest, responseRequestDigest: _requestDigest, ...result} = reply;
  expect(Object.keys(result).sort()).toEqual(['expiresAt','pendingReceipt']);
  const parsed = parseModelPurposeAdmissionResponse(result);
  expect(parsed).toEqual(result);
  const ack=modelPurposeAckFields(envelope,result);
  expect(reply.responseRequestDigest).toBe(ack.requestDigest);
  expect(reply.responseOutcomeDigest).toBe(ack.outcomeDigest);
  expect(reply.responsePayloadDigest).toBe(ack.payloadDigest);
  expect(reply.responseMac).toBe(modelPurposeMac(runtimeKey,ack).toString('base64url'));
  return parsed!.pendingReceipt;
}
function modelRequest(overrides:Partial<ModelPurposeRequest>={}):ModelPurposeRequest{
  return {agent:'helper',incarnation,session:sessionId,member:'Owner-ID',admissionNonce:nonce,method:'POST',path:'/eve/v1/session',rawBodyHash:'b'.repeat(64),policyRevision:2,definitionHash:'c'.repeat(64),purpose:'human',requestId:randomBytes(32).toString('base64url'),...overrides};
}
/** eve 1.0: the turn after an answered card is the card's own paused turn (`turn_0` here), and
 * `current` is still the member who ASKED. Which card it answers comes only from the receipt. */
function resumeContext(turn={id:'turn_0',sequence:0},current:Record<string,unknown>=auth()){
  return {session:{id:sessionId,turn,auth:{current,initiator:auth()}}};
}
const resumeOf=(requestId:string,optionId:'approve'|'deny'='approve')=>({purpose:'resume' as const,resume:{requestId,optionId}});
/** A resolver identity on `current`: the pre-eve-1.0 shape, refused outright now. */
const resolverAuth=(requestId:string)=>({authenticator:'lares-console',attributes:{lares_member_id:'Owner-ID',lares_admission_nonce:nonce,lares_purpose:'resolver',
  lares_resolver_member_id:'Owner-ID',lares_resume_request_id:requestId,lares_resume_option:'approve'}});
async function prepareApprovedResume(requestId:string){
  const policyHash='e'.repeat(64),callId=`original-${requestId}`;
  const actions=new PgPersonalActionStore(db,{encrypt:value=>Buffer.from(value).toString('base64'),decrypt:value=>Buffer.from(value,'base64').toString()});
  const action=await actions.prepareAction({actorMemberId:'Owner-ID',agentId:'helper',incarnation,sessionId,originalTurnId:'eve-turn-7',originalCallId:callId,
    accountId:'account-1',accountGeneration:1,resourceBindingId:'binding-1',connectorId:'mail',kind:'mail.send',payload:{to:['recipient@example.invalid'],subject:'Subject',body:'Body'}});
  await actions.reserveApproval(action.actionId,'Owner-ID',7,policyHash);
  await actions.attachApproval({actionId:action.actionId,actorMemberId:'Owner-ID',approvalCallId:callId,requestId});
  await db.query("UPDATE approval_asks SET outcome='approved',answered_at=clock_timestamp(),resolved_by_member_id='Owner-ID' WHERE request_id=$1",[requestId]);
  return action;
}
let db: Pool;
let stop: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const container = await new PostgreSqlContainer('postgres:16-alpine').start();
  const uri = container.getConnectionUri();
  db = new Pool({ connectionString: uri });
  vi.stubEnv('DATABASE_URL', uri);
  vi.stubEnv('LARES_AGENT_NAME', env.LARES_AGENT_NAME);
  vi.stubEnv('LARES_AGENT_INCARNATION', incarnation);
  vi.stubEnv('AGENT_OWNER_USER_ID', env.AGENT_OWNER_USER_ID);
  stop = async () => { await db.end(); await container.stop(); vi.unstubAllEnvs(); };
}, 120_000);
afterAll(async () => { await stop?.(); });

beforeEach(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await db.query(`CREATE TABLE orgs(id text PRIMARY KEY,display_name text NOT NULL);
    CREATE TABLE users(id text PRIMARY KEY,display_name text NOT NULL,primary_email text,status text,org_role text,org_id text REFERENCES orgs(id),created_at timestamptz DEFAULT now());
    CREATE TABLE org_member_policy(user_id text PRIMARY KEY REFERENCES users(id),allowed_capabilities text[]);
    CREATE TABLE agent_definitions(name text PRIMARY KEY,status text,hash text,definition jsonb);
    CREATE TABLE agent_conversations(agent text,incarnation uuid,session_id text,door text,observed_at timestamptz DEFAULT now(),terminal boolean DEFAULT false,PRIMARY KEY(agent,incarnation,session_id));
    CREATE TABLE connected_accounts(id text PRIMARY KEY,owner_member_id text,generation integer,status text);
    CREATE TABLE agent_resources(name text PRIMARY KEY,ownership_token uuid,runtime_control_token uuid,state text,pending boolean);
    CREATE TABLE approval_asks(request_id text,call_id text NOT NULL,agent text NOT NULL,tool text NOT NULL,payload_hash text NOT NULL,asked_at timestamptz DEFAULT now() NOT NULL,answered_at timestamptz,outcome text,answered_via text,used_at timestamptz,use_count integer DEFAULT 0 NOT NULL,
      CHECK ((answered_at IS NULL)=(outcome IS NULL)),CHECK (outcome IS NULL OR outcome IN ('approved','cancelled','ignored','invalid','expired','payload-changed')));
    INSERT INTO orgs VALUES('org','Example');
    INSERT INTO users(id,display_name,status,org_role,org_id) VALUES('Owner-ID','Owner','active','owner','org');
    INSERT INTO org_member_policy VALUES('Owner-ID',NULL);
    INSERT INTO agent_definitions VALUES('helper','valid','${'c'.repeat(64)}','{"model":"lares-brain","grants":[]}');
    INSERT INTO agent_resources VALUES('helper','${incarnation}','${incarnation}','ready',false);`);
  for (const file of [
    '006_approval_session.sql', '007_member_identity_sessions.sql', '009_vault_areas.sql', '013_console_turn_authority.sql', '014_agent_access_grants.sql',
    '015_exact_approval_execution.sql', '016_console_agent_access_capture.sql', '017_private_console_surface_capture.sql',
    '018_private_account_history.sql', '019_personal_actions.sql', '022_console_vault_source_history.sql', '044_access_hash.sql',
  ]) await db.query(readFileSync(new URL(`../../../services/box/sql/${file}`, import.meta.url), 'utf8'));
  await new PgGrantStore(db).adoptAgent('Owner-ID', { agentName: 'helper', expectedDefinitionHash: 'c'.repeat(64) }, { designatedOwnerMemberId: 'Owner-ID' });
  await bindConsoleSession(binding, db, env);
});

describe('budget model authority source proof', () => {
  it('captures and revalidates real human authority, then refuses a revoked grant', async () => {
    const reference = await consoleSourceTransaction(db, client => captureBudgetAuthorityReference(client as never, humanContext(), env));
    expect(reference).toMatchObject({ kind: 'human', binding, turnId: 'eve-turn-7', turnSequence: 7 });
    await expect(consoleSourceTransaction(db, client => validateBudgetAuthorityReference(client as never, reference, env))).resolves.toBeNull();

    const grants = new PgGrantStore(db), access = await grants.agentAccess('Owner-ID', 'helper');
    await grants.updateAgentAccess('Owner-ID', { agentName: 'helper', expectedRevision: access!.accessRevision, grants: [] });
    await expect(consoleSourceTransaction(db, client => validateBudgetAuthorityReference(client as never, reference, env))).rejects.toThrow();
  });

  it('captures and revalidates an approved resume on the asker\'s own paused turn, only from the admitted answer', async () => {
    const policyHash = 'e'.repeat(64), callId = 'original-call-7', requestId = 'approval-request-7';
    const actions = new PgPersonalActionStore(db, { encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString() });
    const action = await actions.prepareAction({
      actorMemberId: 'Owner-ID', agentId: 'helper', incarnation, sessionId, originalTurnId: 'eve-turn-7', originalCallId: callId,
      accountId: 'account-1', accountGeneration: 1, resourceBindingId: 'binding-1', connectorId: 'mail', kind: 'mail.send',
      payload: { to: ['recipient@example.invalid'], subject: 'Subject', body: 'Body' },
    });
    await actions.reserveApproval(action.actionId, 'Owner-ID', 7, policyHash);
    await actions.attachApproval({ actionId: action.actionId, actorMemberId: 'Owner-ID', approvalCallId: callId, requestId });
    await db.query("UPDATE approval_asks SET outcome='approved',answered_at=clock_timestamp(),resolved_by_member_id='Owner-ID' WHERE request_id=$1", [requestId]);

    const capture = (context: unknown, admitted?: Parameters<typeof captureBudgetAuthorityReference>[3]) =>
      consoleSourceTransaction(db, client => captureBudgetAuthorityReference(client as never, context as never, env, admitted));
    const reference = await capture(resumeContext(), resumeOf(requestId));
    expect(reference).toMatchObject({ kind: 'resume', binding, turnId: 'turn_0', turnSequence: 0, resume: { requestId, optionId: 'approve' } });
    expect(reference.binding).toMatchObject({ agent: 'helper', incarnation, sessionId, memberId: 'Owner-ID', admissionNonce: nonce });
    expect(await consoleSourceTransaction(db, client => validateBudgetAuthorityReference(client as never, reference, env))).toEqual(expect.any(String));
    // Without an admitted answer the same context is only the asker's human turn.
    await expect(capture(resumeContext())).resolves.toMatchObject({ kind: 'human', turnId: 'turn_0' });
    // A resolver on `current` is refused, even with the admitted answer (S5); so is an empty turn id.
    await expect(capture(resumeContext(undefined, resolverAuth(requestId)), resumeOf(requestId))).rejects.toThrow();
    await expect(capture(resumeContext({ id: '', sequence: 0 }), resumeOf(requestId))).rejects.toThrow();
    // S3: a Deny never satisfies an approved card.
    await expect(capture(resumeContext(), resumeOf(requestId, 'deny'))).rejects.toThrow();

    await db.query("UPDATE approval_asks SET outcome='cancelled' WHERE request_id=$1", [requestId]);
    await expect(consoleSourceTransaction(db, client => validateBudgetAuthorityReference(client as never, reference, env))).rejects.toThrow();
    // S3: an Approve never satisfies a cancelled card.
    await expect(capture(resumeContext(), resumeOf(requestId))).rejects.toThrow();
  });

  it('captures and revalidates an approval resume for a card other than personal mail',async()=>{
    await bindConsoleSession(binding,db,env);
    const requestId='track-card-request',callId='track-card-call',input={trackId:'follow-up'};
    const adapter={toolNames:['track_create'],readPolicyHash:async()=>'e'.repeat(64),
      readTarget:async(_db:unknown,_input:unknown,memberId:string)=>({kind:'track-create' as const,id:'tracks/follow-up/track.md',ownerMemberId:memberId,fingerprint:'d'.repeat(64),approvedOrigin:'agent' as const})};
    await reserveExactApproval({...humanContext(),callId,toolInput:input} as never,'track_create',{adapter,db:db as never,env});
    await attachExactApproval({requestId,callId,tool:'track_create',input},db as never);
    // The asker's own turn; `admission` changes only `current`, as a different admission would.
    const answer=(admission=nonce)=>resumeContext(undefined,{authenticator:'lares-console',attributes:{lares_member_id:'Owner-ID',lares_admission_nonce:admission,lares_purpose:'human'}});
    const capture=(context:unknown,optionId:'approve'|'deny')=>consoleSourceTransaction(db,client=>captureBudgetAuthorityReference(client as never,context as never,env,resumeOf(requestId,optionId)));
    await expect(capture(answer(),'approve')).rejects.toThrow();
    await db.query("UPDATE approval_asks SET outcome='approved',answered_at=clock_timestamp(),resolved_by_member_id='Owner-ID' WHERE request_id=$1",[requestId]);
    await expect(capture(answer('z'.repeat(43)),'approve')).rejects.toThrow();
    await expect(capture(answer(),'deny')).rejects.toThrow(); // S3: a Deny never satisfies an approved card.
    await expect(capture(resumeContext(undefined,resolverAuth(requestId)),'approve')).rejects.toThrow(); // S5
    const reference=await capture(answer(),'approve');
    expect(reference).toMatchObject({kind:'resume',binding,turnId:'turn_0',turnSequence:0,resume:{requestId,optionId:'approve'}});
    expect(await consoleSourceTransaction(db,client=>validateBudgetAuthorityReference(client as never,reference,env))).toEqual(expect.any(String));
    await db.query("UPDATE approval_asks SET outcome='cancelled' WHERE request_id=$1",[requestId]);
    await expect(consoleSourceTransaction(db,client=>validateBudgetAuthorityReference(client as never,reference,env))).rejects.toThrow();
    await expect(capture(answer(),'approve')).rejects.toThrow(); // S3: an Approve never satisfies a cancelled card.
    await expect(capture(answer(),'deny')).resolves.toMatchObject({resume:{requestId,optionId:'deny'}});
  });
});

describe('Keeper model-purpose socket handlers',()=>{
  it('admits the Console-signed human raw receipt and rejects mismatched receipt purpose or request id',async()=>{
    const files=brokerFiles();let stopBroker:(()=>Promise<void>)|undefined;
    try{
      const running=await startBroker(db,files);stopBroker=running.stopBroker;
      const createHumanEvidence=async()=>{
        const body=JSON.stringify({message:'exact human request'});
        const request=modelRequest({path:`/eve/v1/session/${sessionId}`,rawBodyHash:modelPurposeRawBodyHash(body)});
        const capsule=await signPrivateModelPurposeRequest(request,{socketPath:running.consoleSocket,keyFile:files.consolePath,
          expectedUid:process.getuid?.()??0,expectedGid:process.getgid?.()??0});
        const rawRequest=new Request(`https://example.invalid${request.path}`,{method:'POST',
          headers:{[PRIVATE_CONSOLE_MODEL_CAPSULE_HEADER]:capsule},body});
        await assertPrivateConsoleRequest(rawRequest);
        const parsed=await rawRequest.json();
        const receipt=verifiedPrivateConsoleModelMessageReceipt(rawRequest,parsed.message);
        return {request,capsule,receipt};
      };
      const submit=async(capsule:string,receipt:Record<string,unknown>)=>socketRequest(running.runtimeSocket,
        runtimeEnvelope('request.admit',{capsule,receipt},files.runtimeKey));

      const wrongId=await createHumanEvidence();
      expect(wrongId.receipt.requestId).toBe(wrongId.request.requestId);
      expect(wrongId.receipt.purpose).toBe('human');
      expect((await submit(wrongId.capsule,{...wrongId.receipt,requestId:randomBytes(32).toString('base64url')})).ok).toBe(false);
      expect((await submit(wrongId.capsule,wrongId.receipt)).ok).toBe(true);

      const wrongPurpose=await createHumanEvidence();
      expect((await submit(wrongPurpose.capsule,{...wrongPurpose.receipt,purpose:'resume'})).ok).toBe(false);
      expect((await submit(wrongPurpose.capsule,wrongPurpose.receipt)).ok).toBe(true);
    }finally{await stopBroker?.();rmSync(files.root,{recursive:true,force:true});}
  });

  it('reads runtime keys in the provisioned 0440 mode and keeps the opened key across path replacement',async()=>{
    const files=brokerFiles();let stopBroker:(()=>Promise<void>)|undefined,replaced=false;
    try{
      const running=await startBroker(db,files,db,{afterKeyOpenForTests:path=>{
        if(path!==files.consolePath||replaced)return;replaced=true;
        renameSync(files.consolePath,`${files.consolePath}.opened`);
        writeFileSync(files.consolePath,Buffer.alloc(32,8).toString('hex')+'\n',{mode:0o440});chmodSync(files.consolePath,0o440);
      }});stopBroker=running.stopBroker;
      const request=modelRequest(),pending=await admittedRequest(running.consoleSocket,running.runtimeSocket,files.consoleKey,files.runtimeKey,request);
      expect(pending).toMatch(/^[A-Za-z0-9_-]{43}$/);expect(replaced).toBe(true);
    }finally{await stopBroker?.();rmSync(files.root,{recursive:true,force:true});}
  });

  it('rejects a symlinked key parent and closes listeners after a post-bind setup failure',async()=>{
    const files=brokerFiles(),linked=join(files.root,'linked'),uid=process.getuid?.()??0,gid=process.getgid?.()??0;
    try{
      symlinkSync(files.secrets,linked);
      await expect(serveModelPurposeBroker(db as never,{consoleSigningKeyFile:join(linked,'console-key'),runtimeSecretsDir:files.secrets,
        consoleSocket:join(files.root,'reject-console.sock'),runtimeSocket:join(files.root,'reject-runtime.sock'),rootUid:uid,consoleKeyUid:uid,consoleKeyGid:gid,runtimeKeyUid:uid,runtimeKeyGid:gid,socketUid:uid,socketGid:gid})).rejects.toThrow();
      await expect(startBroker(db,files,db,{afterListenForTests:which=>{if(which==='console')throw new Error('injected listener setup failure');}})).rejects.toThrow('injected listener setup failure');
      expect(existsSync(join(files.root,'console.sock'))).toBe(false);expect(existsSync(join(files.root,'runtime.sock'))).toBe(false);
    }finally{rmSync(files.root,{recursive:true,force:true});}
  });

  it('admits a real human request, opens its actual turn and issues one event-bound claim',async()=>{
    const files=brokerFiles();let stopBroker:(()=>Promise<void>)|undefined;
    try{
      await expect(requireConsoleSessionBinding({agent:binding.agent,incarnation,sessionId,memberId:binding.memberId,admissionNonce:nonce},db as never)).resolves.toMatchObject({policyRevision:2});
      const running=await startBroker(db,files);stopBroker=running.stopBroker;
      const request=modelRequest(),pending=await admittedRequest(running.consoleSocket,running.runtimeSocket,files.consoleKey,files.runtimeKey,request);
      const open=runtimeEnvelope('turn.open',{pendingReceipt:pending,context:humanContext()},files.runtimeKey);
      const opened=await socketRequest(running.runtimeSocket,open);expect(opened.ok).toBe(true);
      const capability=String(opened.capability);
      const event={type:'step.started',data:{turnId:'eve-turn-7',sequence:7,stepIndex:0}};
      const claim=await socketRequest(running.runtimeSocket,runtimeEnvelope('step.claim',{turnCapability:capability,purposeAlias:'lares-brain',event},files.runtimeKey,{payloadDigest:modelPurposeDigest(event)}));
      expect(claim.ok).toBe(true);expect(claim.claim).toMatch(/^[A-Za-z0-9_-]{43}$/);

      // This broker has no prepared financial writer. Consumption fails closed and burns
      // the exact claim, so adding custody later cannot make the same claim replayable.
      const rawBody=Buffer.from('{"model":"lares-brain","messages":[]}');
      const gatewayRequest={method:'POST',path:'/v1/messages',requestHash:gatewayRawRequestHash('POST','/v1/messages',rawBody)};
      const validConsume=runtimeEnvelope('step.consume',{claim:claim.claim,request:gatewayRequest},files.runtimeKey);
      const invalidMac={...validConsume,mac:`${String(validConsume.mac).slice(0,-1)}${String(validConsume.mac).endsWith('A')?'B':'A'}`};
      expect((await socketRequest(running.runtimeSocket,invalidMac)).ok).toBe(false);
      expect((await socketRequest(running.runtimeSocket,runtimeEnvelope('step.consume',{claim:claim.claim,request:gatewayRequest},files.runtimeKey))).ok).toBe(false);
      expect((await socketRequest(running.runtimeSocket,runtimeEnvelope('step.consume',{claim:claim.claim,request:gatewayRequest},files.runtimeKey))).ok).toBe(false);

      const close=runtimeEnvelope('turn.close',{turnCapability:capability,turnId:'eve-turn-7',sequence:7},files.runtimeKey);
      expect((await socketRequest(running.runtimeSocket,{...close,timestamp:Number(close.timestamp)+1})).ok).toBe(false);
      expect((await socketRequest(running.runtimeSocket,close)).ok).toBe(true);
      expect((await socketRequest(running.runtimeSocket,close)).ok).toBe(false);
    }finally{await stopBroker?.();rmSync(files.root,{recursive:true,force:true});}
  });

  it('opens and claims the continuation on the asker\'s paused turn, including a delayed-close race',async()=>{
    await prepareApprovedResume('approval-resume-socket');
    let blocked=false,entered!:()=>void,proceed!:()=>void;
    const reached=new Promise<void>(resolve=>{entered=resolve;}),release=new Promise<void>(resolve=>{proceed=resolve;});
    const source={query:db.query.bind(db),connect:async()=>{const client=await db.connect();return {release:(error?:boolean)=>client.release(error),query:async(sql:unknown,values?:unknown[])=>{const text=typeof sql==='string'?sql:String((sql as {text?:unknown})?.text??'');if(blocked&&text.includes('FROM personal_actions WHERE approval_request_id')){blocked=false;entered();await release;}return client.query(sql as never,values as never);}};}};
    const files=brokerFiles();let stopBroker:(()=>Promise<void>)|undefined;
    try{
      const running=await startBroker(db,files,source);stopBroker=running.stopBroker;
      const request=modelRequest({purpose:'resume',resume:{requestId:'approval-resume-socket',optionId:'approve'}});
      const pending=await admittedRequest(running.consoleSocket,running.runtimeSocket,files.consoleKey,files.runtimeKey,request);
      const open=await socketRequest(running.runtimeSocket,runtimeEnvelope('turn.open',{pendingReceipt:pending,context:resumeContext()},files.runtimeKey));
      expect(open.ok).toBe(true);const capability=String(open.capability);
      const reference=await consoleSourceTransaction(db,client=>captureBudgetAuthorityReference(client as never,resumeContext(),env,resumeOf('approval-resume-socket')));
      const authorityDeadline=await consoleSourceTransaction(db,client=>validateBudgetAuthorityReference(client as never,reference,env));
      const firstEvent={type:'step.started',data:{turnId:'turn_0',sequence:0,stepIndex:0}};
      const firstClaim=await socketRequest(running.runtimeSocket,runtimeEnvelope('step.claim',{turnCapability:capability,purposeAlias:'lares-brain',event:firstEvent},files.runtimeKey,{payloadDigest:modelPurposeDigest(firstEvent)}));
      expect(firstClaim.ok).toBe(true);expect(firstClaim.claim).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Number(firstClaim.expiresAt)).toBeLessThanOrEqual(Date.parse(authorityDeadline!));
      const event={type:'step.started',data:{turnId:'turn_0',sequence:0,stepIndex:1}};
      blocked=true;
      const claimPromise=socketRequest(running.runtimeSocket,runtimeEnvelope('step.claim',{turnCapability:capability,purposeAlias:'lares-brain',event},files.runtimeKey,{payloadDigest:modelPurposeDigest(event)}));
      await reached;
      const close=await socketRequest(running.runtimeSocket,runtimeEnvelope('turn.close',{turnCapability:capability,turnId:'turn_0',sequence:0},files.runtimeKey));
      expect(close.ok).toBe(true);proceed();
      expect((await claimPromise).ok).toBe(false);
    }finally{if(blocked)proceed();await stopBroker?.();rmSync(files.root,{recursive:true,force:true});}
  },10_000);

  it('opens a continuation only for the card and option its receipt names, on the asker\'s own turn (S1, S3, S5)',async()=>{
    await prepareApprovedResume('card-a');await prepareApprovedResume('card-b');
    const files=brokerFiles();let stopBroker:(()=>Promise<void>)|undefined;
    try{
      const running=await startBroker(db,files);stopBroker=running.stopBroker;
      const receipt=(requestId:string,optionId:'approve'|'deny'='approve')=>admittedRequest(running.consoleSocket,running.runtimeSocket,files.consoleKey,files.runtimeKey,
        modelRequest({purpose:'resume',resume:{requestId,optionId}}));
      const open=async(pendingReceipt:string,context:unknown=resumeContext())=>socketRequest(running.runtimeSocket,runtimeEnvelope('turn.open',{pendingReceipt,context},files.runtimeKey));
      const claim=(capability:string,stepIndex=0)=>{const event={type:'step.started',data:{turnId:'turn_0',sequence:0,stepIndex}};
        return socketRequest(running.runtimeSocket,runtimeEnvelope('step.claim',{turnCapability:capability,purposeAlias:'lares-brain',event},files.runtimeKey,{payloadDigest:modelPurposeDigest(event)}));};
      // S1: the Console signed card A; a receipt that names card B is refused at admission.
      const signedForA=modelRequest({purpose:'resume',resume:{requestId:'card-a',optionId:'approve'}});
      const challenge=await socketRequest(running.consoleSocket,{op:'request.challenge',input:signedForA});
      const capsule=signModelPurposeRequest(files.consoleKey,signedForA,String(challenge.challenge),String(challenge.challengeMac),Number(challenge.expiresAt));
      const forB={method:signedForA.method,path:signedForA.path,rawBodyHash:signedForA.rawBodyHash,requestId:signedForA.requestId,purpose:'resume',resume:{requestId:'card-b',optionId:'approve'}};
      expect((await socketRequest(running.runtimeSocket,runtimeEnvelope('request.admit',{capsule,receipt:forB},files.runtimeKey))).ok).toBe(false);
      // S5: a resolver identity on `current` never opens, even with a valid receipt; an empty turn id neither.
      expect((await open(await receipt('card-b'),resumeContext(undefined,resolverAuth('card-b')))).ok).toBe(false);
      expect((await open(await receipt('card-b'),resumeContext({id:'',sequence:0}))).ok).toBe(false);
      // S3: a Deny receipt never opens for an approved card.
      expect((await open(await receipt('card-b','deny'))).ok).toBe(false);
      // Card A's own receipt opens; once card A is no longer approved, its turn claims nothing more,
      // although card B is still approved (S1: card B's approval never passes card A's re-check).
      const openedA=await open(await receipt('card-a'));expect(openedA.ok).toBe(true);
      expect((await claim(String(openedA.capability))).ok).toBe(true);
      await db.query("UPDATE approval_asks SET outcome='cancelled' WHERE request_id='card-a'");
      expect((await db.query("SELECT outcome FROM approval_asks WHERE request_id='card-b'")).rows[0].outcome).toBe('approved');
      expect((await claim(String(openedA.capability),1)).ok).toBe(false);
      // S3: an Approve receipt never opens for a cancelled card; a Deny receipt does.
      expect((await open(await receipt('card-a'))).ok).toBe(false);
      expect((await open(await receipt('card-a','deny'))).ok).toBe(true);
    }finally{await stopBroker?.();rmSync(files.root,{recursive:true,force:true});}
  },10_000);
  it('withholds a claim when approved-resume authority expires during validation',async()=>{
    await prepareApprovedResume('approval-resume-expiry');
    await db.query('ALTER TABLE personal_actions DISABLE TRIGGER personal_action_guard');
    await db.query('ALTER TABLE approval_asks DISABLE TRIGGER exact_approval_authority_guard');
    const expiresAt=(await db.query("UPDATE personal_actions SET expires_at=clock_timestamp()+interval '1100 milliseconds' RETURNING expires_at")).rows[0].expires_at.toISOString();
    await db.query("UPDATE approval_asks SET original_authority=jsonb_set(original_authority,'{expiresAt}',to_jsonb($2::text),true) WHERE request_id=$1",['approval-resume-expiry',expiresAt]);
    await db.query('ALTER TABLE approval_asks ENABLE TRIGGER exact_approval_authority_guard');
    await db.query('ALTER TABLE personal_actions ENABLE TRIGGER personal_action_guard');
    let delayCommit=false;
    const source={query:db.query.bind(db),connect:async()=>{const client=await db.connect();return {release:(error?:boolean)=>client.release(error),query:async(sql:unknown,values?:unknown[])=>{const text=typeof sql==='string'?sql:String((sql as {text?:unknown})?.text??'');if(delayCommit&&/^\s*COMMIT\b/i.test(text)){delayCommit=false;await new Promise(resolve=>setTimeout(resolve,1250));}return client.query(sql as never,values as never);}};}};
    const files=brokerFiles();let stopBroker:(()=>Promise<void>)|undefined;
    try{
      const running=await startBroker(db,files,source);stopBroker=running.stopBroker;
      const request=modelRequest({purpose:'resume',resume:{requestId:'approval-resume-expiry',optionId:'approve'}});
      const pending=await admittedRequest(running.consoleSocket,running.runtimeSocket,files.consoleKey,files.runtimeKey,request);
      const open=await socketRequest(running.runtimeSocket,runtimeEnvelope('turn.open',{pendingReceipt:pending,context:resumeContext()},files.runtimeKey));
      expect(open.ok).toBe(true);const capability=String(open.capability);
      const event={type:'step.started',data:{turnId:'turn_0',sequence:0,stepIndex:0}};delayCommit=true;
      const claim=await socketRequest(running.runtimeSocket,runtimeEnvelope('step.claim',{turnCapability:capability,purposeAlias:'lares-brain',event},files.runtimeKey,{payloadDigest:modelPurposeDigest(event)}));
      expect(claim.ok).toBe(false);
      const retry=await socketRequest(running.runtimeSocket,runtimeEnvelope('step.claim',{turnCapability:capability,purposeAlias:'lares-brain',event},files.runtimeKey,{payloadDigest:modelPurposeDigest(event)}));
      expect(retry.ok).toBe(false);
    }finally{await stopBroker?.();rmSync(files.root,{recursive:true,force:true});}
  },10_000);
});

// A Slack or Telegram message: the agent asks `door.open`; Keeper finds the payer itself.
const slackRevision='22222222-2222-4222-8222-222222222222',telegramRevision='33333333-3333-4333-8333-333333333333';
const doorInput=(overrides:Record<string,unknown>={})=>({door:'slack',principal:'U0EXAMPLE',claimRevision:slackRevision,sessionId:'slack_session_1',turnId:'turn_0',sequence:0,...overrides});
async function seedDoors(){
  await db.query(`ALTER TABLE agent_resources ADD COLUMN applied_definition jsonb;
    CREATE TABLE agent_doors(agent text NOT NULL,kind text NOT NULL,enabled boolean DEFAULT false NOT NULL,PRIMARY KEY(agent,kind));
    CREATE TABLE agent_door_connections(agent text NOT NULL,kind text NOT NULL,incarnation uuid NOT NULL,revision uuid NOT NULL,owner_email text NOT NULL,
      principal text,claimed_at timestamptz,applied_revision uuid,PRIMARY KEY(agent,kind));
    UPDATE agent_resources SET applied_definition='{"doors":[{"kind":"slack","enabled":true},{"kind":"telegram","enabled":true}]}' WHERE name='helper';
    INSERT INTO agent_doors VALUES('helper','slack',true),('helper','telegram',true);
    UPDATE users SET primary_email='owner@example.invalid' WHERE id='Owner-ID';
    INSERT INTO users(id,display_name,primary_email,status,org_role,org_id) VALUES('Other-ID','Other','other@example.invalid','active','member','org');`);
  await db.query(`INSERT INTO agent_door_connections VALUES('helper','slack',$1,$2,'owner@example.invalid','U0EXAMPLE',now(),$2)`,[incarnation,slackRevision]);
}
async function telegramClaim(principal='700000001'){
  await db.query(`INSERT INTO agent_door_connections VALUES('helper','telegram',$1,$2,'owner@example.invalid',$3,now(),$2)`,[incarnation,telegramRevision,principal]);
}
function signedResult(envelope:Record<string,unknown>,reply:Record<string,unknown>,key:Buffer){
  const {ok:_ok,responseMac,responseOutcomeDigest:_o,responsePayloadDigest:_p,responseRequestDigest:_r,...result}=reply;
  expect(responseMac).toBe(modelPurposeMac(key,modelPurposeAckFields(envelope as never,result)).toString('base64url'));
  return result;
}

describe('door turns: a Slack or Telegram message is paid for by the member behind the claim',()=>{
  beforeEach(seedDoors);
  const captureAs=(input:Record<string,unknown>,ownerId:string|undefined)=>consoleSourceTransaction(db,client=>captureDoorBudgetAuthorityReference(client as never,input as never,ownerId,env));
  const capture=(input:Record<string,unknown>,ownerId='Owner-ID')=>captureAs(input,ownerId);
  const validate=(reference:Awaited<ReturnType<typeof capture>>)=>consoleSourceTransaction(db,client=>validateBudgetAuthorityReference(client as never,reference,env));

  it('captures the claimer as payer from Keeper configuration and revalidates the applied claim',async()=>{
    const reference=await capture(doorInput());
    expect(reference).toEqual({kind:'door',binding:{agent:'helper',incarnation,sessionId:'slack_session_1',memberId:'Owner-ID',agentAccessRevision:expect.any(Number),
      door:'slack',principal:'U0EXAMPLE',claimRevision:slackRevision},turnId:'turn_0',turnSequence:0});
    await expect(validate(reference)).resolves.toBeNull();
    // The address is a consistency check: case and surrounding spaces do not matter.
    await db.query("UPDATE agent_door_connections SET owner_email='  OWNER@Example.Invalid ' WHERE kind='slack'");
    await expect(capture(doorInput())).resolves.toMatchObject({kind:'door'});
    await expect(validate(reference)).resolves.toBeNull();
    // A new claim revision, applied or not, ends the old reference.
    await db.query("UPDATE agent_door_connections SET revision=$1,applied_revision=$1 WHERE kind='slack'",['44444444-4444-4444-8444-444444444444']);
    await expect(validate(reference)).rejects.toThrow();
  });

  it('never takes a payer the configuration does not name, nor one the claim was not issued by',async()=>{
    await expect(captureAs(doorInput(),undefined)).rejects.toThrow();
    await expect(capture(doorInput(),'')).rejects.toThrow();
    // Other-ID is an active member, but did not issue the claim (address mismatch), and holds no grant.
    await expect(capture(doorInput(),'Other-ID')).rejects.toThrow('Stale authority');
    await db.query("UPDATE agent_door_connections SET owner_email='other@example.invalid' WHERE kind='slack'");
    // Not an owner: refused before the grant is even read.
    await expect(capture(doorInput(),'Other-ID')).rejects.toThrow('Stale authority');
    // An owner who issued the claim but holds no grant on this agent.
    await db.query("UPDATE users SET org_role='owner' WHERE id='Other-ID'");
    await expect(capture(doorInput(),'Other-ID')).rejects.toThrow('Stale grant');
    await expect(capture(doorInput(),'Owner-ID')).rejects.toThrow('Stale authority');
  });

  it('opens a door turn on the socket and claims, closes and reopens it like a web-chat turn',async()=>{
    const files=brokerFiles();let stopBroker:(()=>Promise<void>)|undefined;
    try{
      const running=await startBroker(db,files,db,{designatedOwnerId:'Owner-ID'});stopBroker=running.stopBroker;
      const open=runtimeEnvelope('door.open',doorInput(),files.runtimeKey),opened=await socketRequest(running.runtimeSocket,open);
      expect(opened.ok).toBe(true);
      const result=signedResult(open,opened,files.runtimeKey);
      expect(Object.keys(result).sort()).toEqual(['capability','expiresAt']);
      expect(result.capability).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Number(result.expiresAt)).toBeGreaterThan(Date.now()+4*60_000);expect(Number(result.expiresAt)).toBeLessThanOrEqual(Date.now()+5*60_000);
      const claim=(capability:unknown,stepIndex:number,purposeAlias='lares-brain')=>{const event={type:'step.started',data:{turnId:'turn_0',sequence:0,stepIndex}};
        return socketRequest(running.runtimeSocket,runtimeEnvelope('step.claim',{turnCapability:capability,purposeAlias,event},files.runtimeKey,{payloadDigest:modelPurposeDigest(event)}));};
      const claimed=await claim(result.capability,0);
      expect(claimed.ok).toBe(true);expect(claimed.claim).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect((await claim(result.capability,0)).ok).toBe(false);
      expect((await claim(result.capability,1,'other-model')).ok).toBe(false);
      // Without a financial writer the claim is burnt and nothing is charged.
      const rawBody=Buffer.from('{"model":"lares-brain","messages":[]}');
      const gatewayRequest={method:'POST',path:'/v1/messages',requestHash:gatewayRawRequestHash('POST','/v1/messages',rawBody)};
      expect((await socketRequest(running.runtimeSocket,runtimeEnvelope('step.consume',{claim:claimed.claim,request:gatewayRequest},files.runtimeKey))).ok).toBe(false);
      // The same signed frame never opens twice.
      expect((await socketRequest(running.runtimeSocket,open)).ok).toBe(false);
      // A pause closes the turn; the continuation opens a fresh turn for the same point.
      expect((await socketRequest(running.runtimeSocket,runtimeEnvelope('turn.close',{turnCapability:result.capability,turnId:'turn_0',sequence:0},files.runtimeKey))).ok).toBe(true);
      expect((await claim(result.capability,2)).ok).toBe(false);
      const reopened=await socketRequest(running.runtimeSocket,runtimeEnvelope('door.open',doorInput(),files.runtimeKey));
      expect(reopened.ok).toBe(true);expect(reopened.capability).not.toBe(result.capability);
      expect((await claim(reopened.capability,2)).ok).toBe(true);
      // A changed definition stops the turn's next step.
      await db.query("UPDATE agent_definitions SET hash=$1 WHERE name='helper'",['d'.repeat(64)]);
      expect((await claim(reopened.capability,3)).ok).toBe(false);
    }finally{await stopBroker?.();rmSync(files.root,{recursive:true,force:true});}
  });

  it('refuses every door turn that is not exactly the applied claim of the configured payer',async()=>{
    const files=brokerFiles();let stopBroker:(()=>Promise<void>)|undefined;
    try{
      const running=await startBroker(db,files,db,{designatedOwnerId:'Owner-ID'});stopBroker=running.stopBroker;
      const open=async(input:Record<string,unknown>=doorInput())=>{
        const reply=await socketRequest(running.runtimeSocket,runtimeEnvelope('door.open',input,files.runtimeKey));
        if(reply.ok!==true)expect(Object.keys(reply)).toEqual(['ok']);
        return reply.ok===true;
      };
      const set=(sql:string,values:unknown[]=[])=>db.query(sql,values);
      expect(await open()).toBe(true);
      // unclaimed principal: another sender, no principal on the claim, no claim row
      expect(await open(doorInput({principal:'U0SOMEONE'}))).toBe(false);
      await set("UPDATE agent_door_connections SET principal=NULL WHERE kind='slack'");expect(await open()).toBe(false);
      await set("UPDATE agent_door_connections SET principal='U0EXAMPLE' WHERE kind='slack'");expect(await open()).toBe(true);
      // unapplied revision: a claim not yet applied, or a revision the claim does not have
      await set("UPDATE agent_door_connections SET applied_revision=$1 WHERE kind='slack'",[telegramRevision]);expect(await open()).toBe(false);
      await set("UPDATE agent_door_connections SET applied_revision=NULL WHERE kind='slack'");expect(await open()).toBe(false);
      await set("UPDATE agent_door_connections SET applied_revision=revision WHERE kind='slack'");expect(await open()).toBe(true);
      expect(await open(doorInput({claimRevision:telegramRevision}))).toBe(false);
      // a new claim revision not yet applied, on an agent that is not pending: the applied revision alone is not enough
      await set("UPDATE agent_door_connections SET revision=$1 WHERE kind='slack'",['44444444-4444-4444-8444-444444444444']);
      expect((await db.query("SELECT pending FROM agent_resources WHERE name='helper'")).rows[0].pending).toBe(false);
      expect(await open()).toBe(false);
      await set("UPDATE agent_door_connections SET revision=applied_revision WHERE kind='slack'");expect(await open()).toBe(true);
      // pending agent
      await set("UPDATE agent_resources SET pending=true WHERE name='helper'");expect(await open()).toBe(false);
      await set("UPDATE agent_resources SET pending=false WHERE name='helper'");expect(await open()).toBe(true);
      // door disabled, or not in the applied definition
      await set("UPDATE agent_doors SET enabled=false WHERE kind='slack'");expect(await open()).toBe(false);
      await set("UPDATE agent_doors SET enabled=true WHERE kind='slack'");expect(await open()).toBe(true);
      await set(`UPDATE agent_resources SET applied_definition='{"doors":[{"kind":"telegram","enabled":true}]}' WHERE name='helper'`);expect(await open()).toBe(false);
      await set(`UPDATE agent_resources SET applied_definition='{"doors":[{"kind":"slack","enabled":true},{"kind":"telegram","enabled":true}]}' WHERE name='helper'`);expect(await open()).toBe(true);
      // inactive member (the organisation keeps another active owner meanwhile)
      await set("UPDATE users SET org_role='owner' WHERE id='Other-ID'");
      await set("UPDATE users SET status='invited' WHERE id='Owner-ID'");expect(await open()).toBe(false);
      await set("UPDATE users SET status='active' WHERE id='Owner-ID'");expect(await open()).toBe(true);
      // a demoted owner, still active, no longer pays (as for scheduled owner jobs)
      await set("UPDATE users SET org_role='member' WHERE id='Owner-ID'");expect(await open()).toBe(false);
      await set("UPDATE users SET org_role='owner' WHERE id='Owner-ID'");expect(await open()).toBe(true);
      await set("UPDATE users SET org_role='member' WHERE id='Other-ID'");
      // address mismatch; only case and surrounding spaces differing is the same address
      await set("UPDATE agent_door_connections SET owner_email='other@example.invalid' WHERE kind='slack'");expect(await open()).toBe(false);
      await set("UPDATE agent_door_connections SET owner_email=' Owner@EXAMPLE.invalid  ' WHERE kind='slack'");expect(await open()).toBe(true);
      await set("UPDATE users SET primary_email=NULL WHERE id='Owner-ID'");expect(await open()).toBe(false);
      await set("UPDATE users SET primary_email='owner@example.invalid' WHERE id='Owner-ID'");expect(await open()).toBe(true);
      // mismatched door kinds: the Slack claim spoken as Telegram; then Slack while only Telegram is claimed
      expect(await open(doorInput({door:'telegram'}))).toBe(false);
      await telegramClaim();
      expect(await open(doorInput({door:'telegram'}))).toBe(false);
      expect(await open(doorInput({door:'telegram',principal:'700000001',claimRevision:telegramRevision}))).toBe(true);
      await set("DELETE FROM agent_door_connections WHERE kind='slack'");
      expect(await open()).toBe(false);
      expect(await open(doorInput({door:'slack',principal:'700000001',claimRevision:telegramRevision}))).toBe(false);
      // an email door is not a chat door
      expect(await open(doorInput({door:'email',principal:'700000001',claimRevision:telegramRevision}))).toBe(false);
      // extra or missing input keys, and a member id smuggled in
      const good=doorInput({door:'telegram',principal:'700000001',claimRevision:telegramRevision});
      expect(await open(good)).toBe(true);
      expect(await open({...good,memberId:'Owner-ID'})).toBe(false);
      expect(await open({...good,payer:'Other-ID'})).toBe(false);
      const {sessionId:_sessionId,...missing}=good;expect(await open(missing)).toBe(false);
      expect(await open({...good,sequence:-1})).toBe(false);
      expect(await open({...good,sequence:'0'})).toBe(false);
      // the payload digest must be the input's
      const forged=runtimeEnvelope('door.open',good,files.runtimeKey,{payloadDigest:modelPurposeDigest({...good,principal:'U0SOMEONE'})});
      expect((await socketRequest(running.runtimeSocket,forged)).ok).toBe(false);
    }finally{await stopBroker?.();rmSync(files.root,{recursive:true,force:true});}
  },20_000);

  it('refuses a door turn when Keeper has no owner on record, or its owner holds no grant on the agent',async()=>{
    const files=brokerFiles();let stopBroker:(()=>Promise<void>)|undefined;
    try{
      const running=await startBroker(db,files);stopBroker=running.stopBroker;
      expect((await socketRequest(running.runtimeSocket,runtimeEnvelope('door.open',doorInput(),files.runtimeKey))).ok).toBe(false);
      await stopBroker();stopBroker=undefined;
      await db.query("UPDATE agent_door_connections SET owner_email='other@example.invalid' WHERE kind='slack'");
      await db.query("UPDATE users SET org_role='owner' WHERE id='Other-ID'");
      const other=await startBroker(db,files,db,{designatedOwnerId:'Other-ID'});stopBroker=other.stopBroker;
      expect((await socketRequest(other.runtimeSocket,runtimeEnvelope('door.open',doorInput(),files.runtimeKey))).ok).toBe(false);
    }finally{await stopBroker?.();rmSync(files.root,{recursive:true,force:true});}
  });

  it('checks the claim, the member and the grant again on every step of an open door turn',async()=>{
    const files=brokerFiles();let stopBroker:(()=>Promise<void>)|undefined;
    try{
      const running=await startBroker(db,files,db,{designatedOwnerId:'Owner-ID'});stopBroker=running.stopBroker;
      let step=0;
      const openTurn=async()=>{const reply=await socketRequest(running.runtimeSocket,runtimeEnvelope('door.open',doorInput(),files.runtimeKey));expect(reply.ok).toBe(true);return reply.capability;};
      const claim=async(capability:unknown)=>{const event={type:'step.started',data:{turnId:'turn_0',sequence:0,stepIndex:step++}};
        return (await socketRequest(running.runtimeSocket,runtimeEnvelope('step.claim',{turnCapability:capability,purposeAlias:'lares-brain',event},files.runtimeKey,{payloadDigest:modelPurposeDigest(event)}))).ok;};
      let capability=await openTurn();expect(await claim(capability)).toBe(true);
      await db.query("UPDATE agent_door_connections SET revision=$1,applied_revision=$1 WHERE kind='slack'",['44444444-4444-4444-8444-444444444444']);
      expect(await claim(capability)).toBe(false);
      await db.query("UPDATE agent_door_connections SET revision=$1,applied_revision=$1 WHERE kind='slack'",[slackRevision]);
      capability=await openTurn();expect(await claim(capability)).toBe(true);
      await db.query("UPDATE agent_resources SET pending=true WHERE name='helper'");
      expect(await claim(capability)).toBe(false);
      await db.query("UPDATE agent_resources SET pending=false WHERE name='helper'");
      capability=await openTurn();expect(await claim(capability)).toBe(true);
      await db.query("UPDATE users SET primary_email='changed@example.invalid' WHERE id='Owner-ID'");
      expect(await claim(capability)).toBe(false);
      await db.query("UPDATE users SET primary_email='owner@example.invalid' WHERE id='Owner-ID'");
      capability=await openTurn();expect(await claim(capability)).toBe(true);
      // the owner demoted while another owner keeps the organisation
      await db.query("UPDATE users SET org_role='owner' WHERE id='Other-ID'");
      await db.query("UPDATE users SET org_role='member' WHERE id='Owner-ID'");
      expect(await claim(capability)).toBe(false);
      await db.query("UPDATE users SET org_role='owner' WHERE id='Owner-ID'");
      await db.query("UPDATE users SET org_role='member' WHERE id='Other-ID'");
      capability=await openTurn();expect(await claim(capability)).toBe(true);
      const grants=new PgGrantStore(db),access=await grants.agentAccess('Owner-ID','helper');
      await grants.updateAgentAccess('Owner-ID',{agentName:'helper',expectedRevision:access!.accessRevision,grants:[]});
      expect(await claim(capability)).toBe(false);
    }finally{await stopBroker?.();rmSync(files.root,{recursive:true,force:true});}
  });
});

describe('door turns: someone else mentioning the agent in a shared room, paid for by the owner',()=>{
  beforeEach(async()=>{
    await seedDoors();
    await db.query(`CREATE TABLE IF NOT EXISTS outside_rooms(agent text NOT NULL,door text NOT NULL,room_id text NOT NULL,display_name text,
      first_seen_at timestamptz DEFAULT now() NOT NULL,last_seen_at timestamptz DEFAULT now() NOT NULL,others_may_ask boolean DEFAULT true NOT NULL,
      others_set_by text,others_set_at timestamptz,PRIMARY KEY(agent,door,room_id))`);
    await db.query("DELETE FROM outside_rooms");
    await db.query("INSERT INTO outside_rooms(agent,door,room_id) VALUES('helper','slack','C0ROOM')");
  });
  const otherInput=(overrides:Record<string,unknown>={})=>({door:'slack',workspace:'T0WORK',room:'C0ROOM',speaker:'U0OTHER',sessionId:'slack_session_2',turnId:'turn_0',sequence:0,...overrides});
  const capture=(input:Record<string,unknown>,ownerId:string|undefined='Owner-ID')=>consoleSourceTransaction(db,client=>captureDoorOtherBudgetAuthorityReference(client as never,input as never,ownerId,env));
  const validate=(reference:Awaited<ReturnType<typeof capture>>)=>consoleSourceTransaction(db,client=>validateBudgetAuthorityReference(client as never,reference,env));

  it('charges the designated owner, names no claim, and ends when the owner switches the room off',async()=>{
    const reference=await capture(otherInput());
    expect(reference).toEqual({kind:'door-other',binding:{agent:'helper',incarnation,sessionId:'slack_session_2',memberId:'Owner-ID',agentAccessRevision:expect.any(Number),
      door:'slack',workspace:'T0WORK',room:'C0ROOM',speaker:'U0OTHER'},turnId:'turn_0',turnSequence:0});
    await expect(validate(reference)).resolves.toBeNull();
    await db.query("UPDATE outside_rooms SET others_may_ask=false");
    await expect(validate(reference)).rejects.toThrow();
    await expect(capture(otherInput())).rejects.toThrow();
  });

  it('refuses a room Keeper has not seen, a missing payer, a payer who is not an owner, and a bad shape',async()=>{
    await expect(capture(otherInput({room:'C0UNSEEN'}))).rejects.toThrow();
    await expect(consoleSourceTransaction(db,client=>captureDoorOtherBudgetAuthorityReference(client as never,otherInput() as never,undefined,env))).rejects.toThrow();
    await expect(capture(otherInput(),'Other-ID')).rejects.toThrow();
    await expect(capture(otherInput({speaker:'a b'}))).rejects.toThrow();
    await expect(capture(otherInput({workspace:undefined}))).rejects.toThrow();
    await expect(capture(otherInput({door:'unknown'}))).rejects.toThrow();
  });

  it('a claimed person\'s door.open that names a room records the room, so others may be admitted there (any role)',async()=>{
    const files=brokerFiles();let stopBroker:(()=>Promise<void>)|undefined;
    try{
      const running=await startBroker(db,files,db,{designatedOwnerId:'Owner-ID'});stopBroker=running.stopBroker;
      expect((await socketRequest(running.runtimeSocket,runtimeEnvelope('door.open',otherInput({room:'C0NEW'}),files.runtimeKey))).ok).toBe(false);
      const claimed=(room:string)=>({door:'slack',principal:'U0EXAMPLE',claimRevision:slackRevision,room,sessionId:'slack_session_3',turnId:'turn_0',sequence:0});
      expect((await socketRequest(running.runtimeSocket,runtimeEnvelope('door.open',claimed('C0NEW'),files.runtimeKey))).ok).toBe(true);
      expect((await db.query("SELECT others_may_ask FROM outside_rooms WHERE agent='helper' AND room_id='C0NEW'")).rows).toEqual([{others_may_ask:true}]);
      expect((await socketRequest(running.runtimeSocket,runtimeEnvelope('door.open',otherInput({room:'C0NEW',sessionId:'slack_session_4'}),files.runtimeKey))).ok).toBe(true);
      expect((await socketRequest(running.runtimeSocket,runtimeEnvelope('door.open',claimed('a b'),files.runtimeKey))).ok).toBe(false);
    }finally{await stopBroker?.();}
  });

  it('opens on the socket with exactly the other-speaker keys, and refuses extra or claim keys',async()=>{
    const files=brokerFiles();let stopBroker:(()=>Promise<void>)|undefined;
    try{
      const running=await startBroker(db,files,db,{designatedOwnerId:'Owner-ID'});stopBroker=running.stopBroker;
      const opened=await socketRequest(running.runtimeSocket,runtimeEnvelope('door.open',otherInput(),files.runtimeKey));
      expect(opened.ok).toBe(true);expect(opened.capability).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const withClaim=otherInput({principal:'U0EXAMPLE',claimRevision:slackRevision,sequence:1,turnId:'turn_1'});
      expect((await socketRequest(running.runtimeSocket,runtimeEnvelope('door.open',withClaim,files.runtimeKey))).ok).toBe(false);
      await db.query("UPDATE outside_rooms SET others_may_ask=false");
      expect((await socketRequest(running.runtimeSocket,runtimeEnvelope('door.open',otherInput({sequence:2,turnId:'turn_2'}),files.runtimeKey))).ok).toBe(false);
    }finally{await stopBroker?.();}
  });

  it('room.admit answers before any turn: open with the switch on, refused when it is off, an unseen room, or an extra key; nothing is opened',async()=>{
    const files=brokerFiles();let stopBroker:(()=>Promise<void>)|undefined;
    try{
      const running=await startBroker(db,files,db,{designatedOwnerId:'Owner-ID'});stopBroker=running.stopBroker;
      const ask=(input:Record<string,unknown>)=>socketRequest(running.runtimeSocket,runtimeEnvelope('room.admit',input,files.runtimeKey));
      const who={door:'slack',workspace:'T0WORK',room:'C0ROOM',speaker:'U0OTHER'};
      expect(await ask(who)).toMatchObject({ok:true,admitted:true});
      expect((await ask({...who,room:'C0UNSEEN'})).ok).toBe(false);
      expect((await ask({...who,sessionId:'slack_session_9'})).ok).toBe(false);
      await db.query("UPDATE outside_rooms SET others_may_ask=false");
      expect((await ask(who)).ok).toBe(false);
    }finally{await stopBroker?.();}
  });
});
