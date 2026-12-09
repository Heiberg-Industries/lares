import { createConnection, createServer, type Socket } from 'node:net';
import { randomBytes, randomUUID, createHmac, timingSafeEqual } from 'node:crypto';
import { chmod, chown, lstat, mkdir, unlink, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { authorityTransaction, requireConsoleSessionBinding, type AuthorityPool } from '@lares/agent-kit/console-turn-authority';
import { consoleSourceTransaction, checkConsoleSourceDeadlines, retainSourceTransactionDeadline } from '@lares/agent-kit/console-source-transaction';
import { isValidDoorClaim, requireDoorClaim } from '@lares/agent-kit/door-claim';
import { parseOutsideWirePlace, isRoomPlace, type OutsideWirePlace } from '@lares/agent-kit/outside-place';
import { requireOutsidePlace, requirePlacementRuns } from './outside-rooms.js';
import { managedIdentity } from '@lares/agent-kit/door-authority';
import { captureConsoleVaultSources, withConsoleVaultSourceRead } from '@lares/agent-kit/console-turn-authority';
import { definitionSchema, accessHashOf, approvalPolicyDefinition, hashOf, parseDefinition } from '@lares/agent-kit/definition';
import { canWriteVaultArea, grantedVaultAreas } from '@lares/agent-kit/manifest';
import { currentMember } from '@lares/agent-kit/member-store';
import { PgGrantStore } from '@lares/agent-kit/grant-store';
import { PgVaultStore } from '@lares/agent-kit/vault-area-store';
import { GuardedVaultFiles, type VaultFilesBackings } from '@lares/agent-kit/vault-files';
import { NOTE_LIST_PAGE, NoteNotFoundError, visibleTo, type Reader, type StoreName } from '@lares/agent-kit/notes-store';
import { boundText, DEFAULT_READ_LIMIT } from '@lares/agent-kit/bounded-text';
import { requireBoundExactApproval } from '@lares/agent-kit/approval-execution';
import { outsideApprovalAdapter } from '@lares/agent-kit/outside-approval';
import { openRepair } from '@lares/agent-kit/repairs';
import { outsideToolsInEffect, dangerGrantFor, levelGrantFor, outsideRunsOnReadOnly } from '@lares/agent-kit/outside-tools';
import { entryConfigHash, toolPinHash, allowedTools, descriptionsHash, keptTools, pgPinStore } from '@lares/agent-kit/outside-pins';
import { autonomyOf } from '@lares/agent-kit/manifest';
import { outsidePayloadHash } from '@lares/agent-kit/outside-execution-receipts';
import { payloadFingerprint } from '@lares/agent-kit/approval-ledger';
import { turnAuthoritySchema, vaultWriteBindingSchema } from '@lares/agent-kit/authority-contract';
import { VaultTracksHome, type TrackFileWriter } from '@lares/agent-kit/tracks';
import { loggableRefusalCode } from '@lares/agent-kit/refusals';
import { VAULT_BROKER_REFUSAL_REASONS } from '@lares/agent-kit/vault-broker-client';
import { parseVaultNoteInput, vaultNoteFrontmatter, vaultNotePath, vaultNoteTargetFingerprint, VAULT_NOTE_WRITE_POLICY,
  VAULT_NOTE_WRITE_TOOL } from '@lares/agent-kit/vault-note-write';
import type { OutsideCustodyStore, OutsideToolCallRequest } from './outside-custody.js';
import { scheduledVault, SCHEDULED_VAULT_DEADLINE_MS } from './scheduled-vault.js';
import { loadVaultStorageInventory, verifyVaultStorageMetadata } from '@lares/agent-box/lib/vault-storage.js';

/** The most note paths one web chat search returns; a reply says `more: true` when more matched. */
const VAULT_SEARCH_HITS=50;
const SOCKET='/run/lares/vault-console.sock', CONSOLE_LIMIT=16_384, RUNTIME_LIMIT=256*1024, CHALLENGE_MS=10_000, PENDING_MS=30_000, MAX_LIVE=4096;
type Input={agent:string;incarnation:string;session:string;member:string;admissionNonce:string;method:string;path:string;rawBodyHash:string;policyRevision:number;definitionHash:string;accessHash?:string};
type Challenge={input:Input;challenge:string;expiry:number};
type Pending={input:Input;expiry:number};
type Capsule=Input & {version:1;purpose:'human';challenge:string;nonce:string;expiry:number};
type SessionDefinitionMaterial={definition:ReturnType<typeof definitionSchema.parse>;dutiesMd:string;voiceMd:string;hash:string};
// A pass for one chat-door turn. Keeper took the member from its own configuration; the agent never named one.
type DoorTurn={agent:string;incarnation:string;sessionId:string;turnId:string;sequence:number;door:string;principal:string;claimRevision:string;memberId:string;accessRevision:number;definition:SessionDefinitionMaterial;areaIds:string[];expiry:number};
type Turn={input:Input;turnId:string;sequence:number;definition:SessionDefinitionMaterial;areaIds:string[];expiry:number};
export interface VaultBrokerSocketOptions {designatedOwnerId?:string;consoleSocket?:string;rootUid?:number;socketUid?:number;socketGid?:number;turnClockForTests?:()=>number;
 vaultFilesForTests?:{root:string;originRoot:string};outsideCustody?:Pick<OutsideCustodyStore,'dispatchApproved'|'acceptedRuntimeTools'|'approveExecution'>}
const challenges=new Map<string,Challenge>(),pending=new Map<string,Pending>(),runtimeRequests=new Map<string,number>();
const turns=new Map<string,Turn>();
const doorTurns=new Map<string,DoorTurn>();
function object(v:unknown):Record<string,unknown>{if(!v||typeof v!=='object'||Array.isArray(v))throw new Error();return v as Record<string,unknown>}
type SocketState={clients:Set<Socket>;inFlight:number};
/** Every short code a request in this file fails with: the ones a reply may name, plus the ones only the log
 *  may. Closed: the log prints a code only when it is on this list and the fixed word `error` otherwise, so a
 *  message from the database, the file system or a library, which can carry a path or an id, is never logged. */
const FAILURE_CODES:ReadonlySet<string>=new Set([...VAULT_BROKER_REFUSAL_REASONS,'identity','signature','not found','note exists','track path','track target changed','track target revision','vault read grant']);
/** The code a failed request is logged under: a code on the closed list, or the kit's refusal list (an outside refusal carries its
 *  own code), else the fixed word `error`. Never the error's message when it is not on a list. */
function failureCode(error:unknown,message:string):string{
 if(FAILURE_CODES.has(message))return message;
 const code=error instanceof Error&&error.name==='OutsideRefusal'?(error as Error&{code?:unknown}).code:undefined;
 return loggableRefusalCode(code)??'error';
}
/** The operations the two sockets serve. Closed for the same reason: the log never copies text out of a request. */
const OPERATIONS:ReadonlySet<unknown>=new Set(['challenge','request.admit','turn.open','turn.close','door.turn.open','door.turn.close','vault.read','vault.write','vault.scheduled','tracks.write','outside.tools','outside.approve','outside.execute','outside.run']);
function failedOperation(line:string):string{
 try{const req=JSON.parse(line),kind=req?.input?.operation;if(!OPERATIONS.has(req?.op))return 'unknown';return req.op==='vault.read'&&(kind==='list'||kind==='read'||kind==='search')?`vault.read ${kind}`:req.op;}catch{return 'unknown';}
}
/** The execution guard for a call with a card (`outside.approve`, `outside.execute`): on an agent whose outside access is read-only, only a
 *  confirmed lookup whose stored level pin matches the accepted description may run, and never while a changed description waits for review.
 *  Read here from Keeper's own records, so neither the agent's read list nor an approved card can be enough. */
async function requireReadOnlyLookup(db:{query:(sql:string,params:unknown[])=>Promise<{rows:any[]}>},agent:string,incarnation:string,call:{connectionName:string;toolName:string}):Promise<void>{
 const rows=await db.query("SELECT applied_definition FROM agent_resources WHERE name=$1 AND ownership_token=$2::uuid AND applied_definition IS NOT NULL",[agent,incarnation]);
 if(rows.rows.length!==1)throw new Error('grant');
 let definition;try{definition=parseDefinition(rows.rows[0].applied_definition);}catch{throw new Error('grant');}
 const entry=outsideToolsInEffect(definition).find(e=>e.name===call.connectionName);
 if(!entry)return;
 const pin=await db.query("SELECT seen_hash,pin_tools FROM outside_tool_pins WHERE agent=$1 AND tool=$2 FOR SHARE",[agent,call.connectionName]);
 const row=pin.rows[0],pinned=row&&Array.isArray(row.pin_tools)?(row.pin_tools as Array<{name:string;description?:string;inputSchema?:unknown}>).find(t=>t.name===call.toolName):undefined;
 const currentPin=row&&row.seen_hash===null&&pinned?toolPinHash(pinned as never):undefined;
 if(!outsideRunsOnReadOnly(definition,entry,call.toolName,currentPin))throw new Error('grant');
}
export function createBoundedVaultBrokerServer(handler:(line:string,signal:AbortSignal)=>Promise<Record<string,unknown>>,state:SocketState,limit=CONSOLE_LIMIT,timeoutMs=2000){
 return createServer(socket=>{if(state.clients.size>=32||state.inFlight>=32){socket.destroy();return;}state.clients.add(socket);let handled=false,buffer=Buffer.alloc(0);const controller=new AbortController(),deadline=setTimeout(()=>{controller.abort();socket.destroy()},timeoutMs);socket.on('error',()=>{});socket.on('close',()=>{controller.abort();clearTimeout(deadline);state.clients.delete(socket)});socket.on('data',chunk=>{
  if(handled){socket.destroy();return;}buffer=Buffer.concat([buffer,chunk]);if(buffer.length>limit){socket.destroy();return;}const end=buffer.indexOf(10);if(end<0)return;if(end!==buffer.length-1){socket.destroy();return;}handled=true;state.inFlight++;const line=buffer.subarray(0,end).toString('utf8'),started=Date.now();void handler(line,controller.signal).then(result=>{if(!controller.signal.aborted&&!socket.destroyed)socket.end(JSON.stringify({ok:true,...result})+'\n')}).catch((error:unknown)=>{
   // One line per failed request: the operation, the code and how long it took. Never the request itself.
   const message=error instanceof Error?error.message:'',code=failureCode(error,message),answered=!controller.signal.aborted&&!socket.destroyed;
   console.warn(`keeper: Vault request failed: ${failedOperation(line)}, ${code}, ${Date.now()-started} ms${answered?'':', no reply sent'}`);
   if(answered)socket.end(VAULT_BROKER_REFUSAL_REASONS.has(code)?JSON.stringify({ok:false,reason:code})+'\n':'{"ok":false}\n');
  }).finally(()=>{state.inFlight--;});
 });});
}
function isInput(v:unknown):v is Input {
 const x=v as Input;return !!x&&typeof x==='object'&&/^[a-z][a-z0-9-]{1,30}$/.test(x.agent)&&/^[a-f0-9-]{36}$/.test(x.incarnation)&&/^[A-Za-z0-9_-]{1,64}$/.test(x.session)&&typeof x.member==='string'&&x.member.length>0&&x.member.length<=256&&/^[A-Za-z0-9_-]{43}$/.test(x.admissionNonce)&&x.method==='POST'&&/^\/eve\/v1\/session\/[A-Za-z0-9_-]{1,64}$/.test(x.path)&&/^[a-f0-9]{64}$/.test(x.rawBodyHash)&&Number.isSafeInteger(x.policyRevision)&&x.policyRevision>0&&/^[a-f0-9]{64}$/.test(x.definitionHash)&&(x.accessHash===undefined||/^[a-f0-9]{64}$/.test(x.accessHash));
}
function prune(now=Date.now(),turnNow=Date.now()){for(const [k,v] of challenges)if(v.expiry<=now)challenges.delete(k);for(const [k,v] of pending)if(v.expiry<=now)pending.delete(k);for(const [k,v] of turns)if(v.expiry<=turnNow)turns.delete(k);for(const [k,v] of doorTurns)if(v.expiry<=turnNow)doorTurns.delete(k);for(const [k,v] of runtimeRequests)if(v<=now)runtimeRequests.delete(k);if(challenges.size>MAX_LIVE||pending.size>MAX_LIVE||turns.size>MAX_LIVE||doorTurns.size>MAX_LIVE||runtimeRequests.size>MAX_LIVE)throw new Error('capacity');}
async function keyFile(path:string):Promise<Buffer>{const value=(await readFile(path,'utf8')).trim();if(!/^[a-f0-9]{64}$/.test(value))throw new Error('key');return Buffer.from(value,'hex')}
/** Prepare only Keeper's exact, dedicated socket directory. It is safe to create empty even
 *  without signing-key custody: agents then start normally and their Vault calls fail closed. */
export async function prepareVaultRuntimeDirectory(path:string,rootUid=0,socketGid=10001):Promise<void>{
 if(!isAbsolute(path))throw new Error('keeper: Vault runtime directory unavailable');
 let cursor='/';
 for(const part of path.split('/').filter(Boolean)){
  cursor=join(cursor,part);
  try{const ancestor=await lstat(cursor);if(ancestor.isSymbolicLink()||!ancestor.isDirectory())throw new Error('keeper: Vault runtime directory unavailable');}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')break;throw new Error('keeper: Vault runtime directory unavailable');}
 }
 try{await mkdir(path,{recursive:true,mode:0o750});}catch{throw new Error('keeper: Vault runtime directory unavailable');}
 cursor='/';
 for(const part of path.split('/').filter(Boolean)){cursor=join(cursor,part);const ancestor=await lstat(cursor);if(ancestor.isSymbolicLink()||!ancestor.isDirectory())throw new Error('keeper: Vault runtime directory unavailable');}
 const st=await lstat(path);if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==rootUid)throw new Error('keeper: Vault runtime directory unavailable');
 await chown(path,rootUid,socketGid);await chmod(path,0o750);
 const verified=await lstat(path);if(!verified.isDirectory()||verified.isSymbolicLink()||verified.uid!==rootUid||(verified.mode&0o777)!==0o750)throw new Error('keeper: Vault runtime directory unavailable');
}
function mac(key:Buffer,text:string){return createHmac('sha256',key).update(text).digest()}
async function current(pool:AuthorityPool,input:Input,deadlineAtMs:number):Promise<boolean>{
 return authorityTransaction(pool,async db=>{
  const binding=await requireConsoleSessionBinding({agent:input.agent,incarnation:input.incarnation,sessionId:input.session,memberId:input.member,admissionNonce:input.admissionNonce},db);
  if(binding.policyRevision!==input.policyRevision)return false;
  const row=await db.query("SELECT hash,access_hash FROM agent_definitions WHERE name=$1 AND status='valid'",[input.agent]);
  if(row.rows.length!==1)return false;
  // A talk-only edit moves `hash` but not `access_hash`. A row without an access hash (filled at the first start after upgrade) is compared whole.
  const stored=row.rows[0]!.access_hash;
  if(input.accessHash!==undefined)return typeof stored==='string'&&stored===input.accessHash;
  return row.rows[0]!.hash===input.definitionHash;
 },{deadlineAtMs});
}
function same(a:Input,b:Input){return Object.keys(a).every(k=>(a as any)[k]===(b as any)[k])}
const TRACK_WRITE_TOOLS = new Set(['track_add_item','track_move_item','track_create','track_set_steps']);
function trackHomePath(path:unknown):path is string{return typeof path==='string'&&/^tracks\/[a-z0-9][a-z0-9-]{0,62}\/(?:track\.md|items\/[a-z0-9][a-z0-9-]{0,62}\.md)$/.test(path)}
function trackTargetPath(tool:string,raw:unknown,reserved:unknown):string{
 const target=object(reserved),i=object(raw),path=target.id;
 if(typeof path!=='string'||!trackHomePath(path)||typeof target.ownerMemberId!=='string')throw new Error('approval');
 if((tool==='track_create'||tool==='track_set_steps'||tool==='track_add_item')&&path!==`tracks/${String(i.trackId)}/track.md`)throw new Error('approval');
 if(tool==='track_move_item'&&path!==`tracks/${String(i.trackId)}/items/${String(i.itemId)}.md`)throw new Error('approval');
 if(tool==='track_add_item'||tool==='track_move_item'){
  if(typeof i.home!=='string'||!/^vault:[A-Za-z0-9_-]{1,128}$/.test(i.home)||typeof i.trackId!=='string'||! /^[a-z0-9][a-z0-9-]{0,62}$/.test(i.trackId))throw new Error('approval');
 }
 return path;
}
// What differs between the two approved Vault writes: a Track change in the one shared area, or a
// new note in the member's own private area. Every check below runs the same for both.
// A save that came through a chat door: the claim the card was raised under, and the member Keeper's own configuration names (never the agent).
type DoorWrite={claim:{door:string;principal:string;claimRevision:string};env:NodeJS.ProcessEnv};
type ApprovedWrite={tools:ReadonlySet<string>;area:'shared'|'private';policy:string;targetPath:(tool:string,raw:unknown,reserved:unknown)=>string;requestedArea:(tool:string,raw:Record<string,unknown>)=>string|undefined};
const TRACK_WRITE:ApprovedWrite={tools:TRACK_WRITE_TOOLS,area:'shared',policy:'tracks-write-policy-v2',targetPath:trackTargetPath,
 requestedArea:(tool,raw)=>tool==='track_add_item'||tool==='track_move_item'?String(raw.home).slice('vault:'.length):undefined};
const NOTE_WRITE:ApprovedWrite={tools:new Set([VAULT_NOTE_WRITE_TOOL]),area:'private',policy:VAULT_NOTE_WRITE_POLICY,requestedArea:()=>undefined,
 targetPath:(_tool,raw,reserved)=>{const target=object(reserved),path=vaultNotePath(parseVaultNoteInput(raw).title);
  if(target.kind!=='vault-note'||target.id!==path||typeof target.ownerMemberId!=='string')throw new Error('approval');return path;}};
/** What the audit keeps of a place: the kind, and for a door its name and room. A speaker who is not the claimed person is named here and nowhere else. */
function placeAudit(place:OutsideWirePlace):Record<string,unknown>{
 return {place:place.kind,...(place.kind==='web-chat'?{}:{door:place.door}),...(isRoomPlace(place)?{room:place.room}:{}),...(place.kind==='room-other'?{workspace:place.workspace,speaker:place.speaker}:{})};
}
async function trackArea(db:AuthorityPool,agent:string,incarnation:string,proof:Record<string,unknown>,operation:string,rawInput:unknown,
 lockApproval=false,claimed=false,use?:(client:any,meta:any)=>Promise<unknown>,write:ApprovedWrite=TRACK_WRITE,door?:DoorWrite):Promise<any>{
 const sessionId=proof.sessionId,memberId=proof.memberId,nonce=proof.admissionNonce,approval=object(proof.approval),requestId=approval.requestId,callId=approval.callId,tool=approval.toolName;
 if(typeof sessionId!=='string'||typeof memberId!=='string'||(door?nonce!==undefined:typeof nonce!=='string')||typeof requestId!=='string'||typeof callId!=='string'||typeof tool!=='string'||
   !write.tools.has(tool)||tool!==operation||payloadFingerprint(tool,rawInput)!==approval.payloadHash||payloadFingerprint(tool,rawInput)!==payloadFingerprint(tool,approval.input))throw new Error('approval');
 const target=object(approval.target),path=write.targetPath(tool,rawInput,target);
 const raw=object(rawInput),requestedArea=write.requestedArea(tool,raw);
 const execution=await authorityTransaction(db,async client=>{
  const rows=await client.query(`SELECT call_id,request_id,agent,tool,payload_hash,original_authority,acting_member_id,resolved_by_member_id,session_id,outcome,used_at,answered_via,shown_whole
    FROM approval_asks WHERE call_id=$1 ${lockApproval?'FOR UPDATE':''}`,[callId]);
  if(rows.rows.length!==1)throw new Error('approval');const row=rows.rows[0] as Record<string,any>;
  const reservation=object(row.original_authority),original=turnAuthoritySchema.parse(reservation.original),storedTarget=object(reservation.target);
  const suppliedAuthority=turnAuthoritySchema.parse(approval.authority),expectedAuthority=turnAuthoritySchema.parse({...original,origin:'approval-resume',
   actingMemberId:memberId,resolvedByMemberId:memberId,requestId});
  const expiry=Date.parse(String(reservation.expiresAt)),admissionHash=door?undefined:payloadFingerprint('admission',nonce as string);
  // A door card is the claimed person's: raised under this claim, answered on this door, and shown to them in full (the owner's rule D-6).
  if(door&&(reservation.version!==2||reservation.kind!=='door'||payloadFingerprint('door-claim',reservation.door)!==payloadFingerprint('door-claim',door.claim)||
     original.placeId!==`door:${door.claim.door}:${agent}:${incarnation}:${sessionId}`||row.answered_via!==door.claim.door||row.shown_whole!==true))throw new Error('approval');
  if(row.request_id!==requestId||row.agent!==agent||row.tool!==tool||row.payload_hash!==payloadFingerprint(tool,rawInput)||row.outcome!=='approved'||
     row.resolved_by_member_id!==memberId||row.acting_member_id!==memberId||row.session_id!==sessionId||original.origin!=='human'||
     original.agentId!==agent||original.sessionId!==sessionId||original.actingMemberId!==memberId||original.spokenByMemberId!==memberId||storedTarget.ownerMemberId!==memberId||
     payloadFingerprint('authority',suppliedAuthority)!==payloadFingerprint('authority',expectedAuthority)||
     payloadFingerprint('approval-target',storedTarget)!==payloadFingerprint('approval-target',target)||reservation.incarnation!==incarnation||
     (!door&&reservation.admissionHash!==admissionHash)||!Number.isFinite(expiry)||expiry<=Date.now()||
     (lockApproval&&row.used_at!==null)||(!lockApproval&&!claimed&&row.used_at!==null)||(claimed&&row.used_at===null))throw new Error('approval');
  if(door){
   // No console session here: Keeper checks the claim itself (the applied claim, an active owner whose address issued it) and the use grant.
   await requireDoorClaim(client as never,{...door.claim,memberId},door.env);
   if(!await new PgGrantStore().captureUseWithExpiry(memberId,agent,{db:client as never}))throw new Error('grant');
  }else{
   const currentBinding=await requireConsoleSessionBinding({agent,incarnation,sessionId,memberId,admissionNonce:nonce as string},client);
   if(currentBinding.placeId!==original.placeId||currentBinding.audienceRevision!==original.audience.revision||currentBinding.policyRevision!==original.policyRevision)throw new Error('approval');
  }
  const defRows=await client.query(`SELECT r.applied_definition,a.hash,a.access_hash FROM agent_resources r JOIN agent_definitions a ON a.name=r.name
    WHERE r.name=$1 AND r.ownership_token=$2::uuid AND r.runtime_control_token=r.ownership_token AND r.state='ready' AND NOT r.pending
    AND a.status='valid' AND r.applied_definition IS NOT NULL FOR SHARE OF r,a`,[agent,incarnation]);
  if(defRows.rows.length!==1)throw new Error('policy');const definition=parseDefinition(defRows.rows[0]!.applied_definition);
  if(!canWriteVaultArea(definition,write.area)||payloadFingerprint(write.policy,approvalPolicyDefinition(definition,defRows.rows[0]!))!==reservation.policyHash)throw new Error('policy');
  if(!['agent','synced','third_party'].includes(String(storedTarget.approvedOrigin)))throw new Error('approval');
  const member=await currentMember(client as never,memberId);if(!member)throw new Error('member');
  const inventory=loadVaultStorageInventory();await verifyVaultStorageMetadata(client as never,inventory,true);
  const areaRows=await client.query("SELECT id,revision FROM vault_areas WHERE organisation_id=$1 AND kind=$2 AND status='active' ORDER BY id LIMIT 513",[member.organisationId,write.area]);
  if(areaRows.rows.length>512)throw new Error('areas');const vault=new PgVaultStore(),matches=[] as {areaId:string;revision:number}[];
  for(const area of areaRows.rows){if(!inventory.areas.some(x=>x.areaId===area.id&&x.kind===write.area))throw new Error('inventory');
   const binding=await vault.vaultAreaBinding(memberId,{areaId:String(area.id),expectedRevision:Number(area.revision),permission:'edit'},{db:client as never,requiredBackingKind:'git'});
   if(binding)matches.push({areaId:String(area.id),revision:Number(area.revision)});
  }
  if(matches.length!==1||(requestedArea!==undefined&&matches[0]!.areaId!==requestedArea))throw new Error('area');
  if(lockApproval){const used=await client.query("UPDATE approval_asks SET used_at=clock_timestamp(),use_count=use_count+1 WHERE call_id=$1 AND request_id=$2 AND outcome='approved' AND used_at IS NULL RETURNING call_id",[callId,requestId]);if(used.rows.length!==1)throw new Error('replay');}
  const authority={...original,origin:'approval-resume',actingMemberId:memberId,resolvedByMemberId:memberId,requestId};
  const meta={sessionId,memberId,authority,targetPath:path,areaId:matches[0]!.areaId,revision:matches[0]!.revision,inventory};
  return use ? await use(client,meta) : meta;
 });
 return execution;
}
/** What custody has accepted for a connection IS what the owner reviewed, so it is what "run without asking" is bound to.
 *  Recorded each time the accepted descriptions are read (the same pin the owner's switch takes its fingerprint from, and
 *  `outside.run` compares against). Nothing else writes it. A changed description gives a different pin, so a switch
 *  made for the old words stops matching. Never throws: with no pin recorded a switch cannot be made and a call asks. */
async function recordAcceptedPin(pool:AuthorityPool,agent:string,connectionName:string,accepted:ReadonlyArray<{name:string;description?:string;inputSchema?:unknown}>):Promise<void>{
 try{
  const rows=await pool.query("SELECT applied_definition FROM agent_resources WHERE name=$1 AND applied_definition IS NOT NULL",[agent]);
  if(rows.rows.length!==1)return;
  const entry=outsideToolsInEffect(parseDefinition(rows.rows[0].applied_definition)).find(e=>e.name===connectionName);
  if(!entry)return;
  const store=pgPinStore(pool as never),configHash=entryConfigHash(entry),pinHash=descriptionsHash(accepted,entry.tools.allow),kept=keptTools(allowedTools(accepted,entry.tools.allow));
  const stored=await store.get(agent,connectionName);
  if(stored===undefined||stored.configHash!==configHash||stored.pinHash!==pinHash)await store.put(agent,connectionName,{configHash,pinHash},kept);
  else await store.matched(agent,connectionName,kept);
 }catch(error){console.warn(`keeper: could not record the accepted descriptions of ${agent}/${connectionName}: ${error instanceof Error?error.message:'unknown error'}`);}
}
export async function serveConsoleVaultBroker(pool:AuthorityPool,consoleSigningKeyFile:string,runtimeSecretsDir:string,runtimeSocket:string,socketOptions:VaultBrokerSocketOptions={}):Promise<()=>Promise<void>>{
 if(socketOptions.vaultFilesForTests){const temporary=tmpdir()+sep,paths=[socketOptions.vaultFilesForTests.root,socketOptions.vaultFilesForTests.originRoot];
  if(process.env.NODE_ENV!=='test'||paths.some(path=>!isAbsolute(path)||!path.startsWith(temporary)||relative(temporary,path).startsWith('..')||path==='/srv'||path==='/var/lib'))throw new Error('test Vault paths refused');}
 const consoleSocket=socketOptions.consoleSocket??SOCKET,rootUid=socketOptions.rootUid??0,socketUid=socketOptions.socketUid??0,socketGid=socketOptions.socketGid??10001;
 const turnNow=socketOptions.turnClockForTests??Date.now;
 // A separate namespace: these capabilities cannot be used by turn.open, vault.read or tracks.
 const outsideResumes=new Map<string,{binding:{agent:string;incarnation:string;sessionId:string;memberId:string;approverMemberId:string;admissionNonce:string;policyRevision:number};
  call:Pick<OutsideToolCallRequest,'callId'|'connectionName'|'toolName'>;payloadHash:string;expiresAt:number}>();
 const clients=new Set<Socket>(),secret=await keyFile(consoleSigningKeyFile),socketState:SocketState={clients,inFlight:0};

 type ReadParams={memberId:string;areaIds:string[];area:'private'|'shared';operation:string;path:unknown;offset:unknown;requestedHome:unknown;folder:unknown;cursor:unknown;query:unknown};
 // One list, read or search of one area for one member. The caller has already proved who may ask; this
 // rechecks the member's binding on the area and filters every note by the same reader, for web chat and doors alike.
 async function readFromArea(db:any,p:ReadParams,assertLive:()=>void):Promise<unknown>{
    assertLive();await db.query("SELECT set_config('statement_timeout','1000ms',true)");await db.query("SELECT set_config('lock_timeout','500ms',true)");
    const inventory=loadVaultStorageInventory();await verifyVaultStorageMetadata(db as never,inventory,true);assertLive();
    const member=await currentMember(db as never,p.memberId);assertLive();if(!member)throw new Error('member');
    const kind=p.area==='private'?'private':'shared',candidates=inventory.areas.filter(a=>a.kind===kind),vault=new PgVaultStore(),matches=[] as {areaId:string;revision:number}[];
    for(const candidate of candidates){if(!p.areaIds.includes(candidate.areaId))continue;const result=await db.query('SELECT revision FROM vault_areas WHERE id=$1 AND status=\'active\'',[candidate.areaId]);if(result.rows.length!==1)continue;const revision=Number(result.rows[0]!.revision);const binding=await vault.vaultAreaBinding(p.memberId,{areaId:candidate.areaId,expectedRevision:revision,permission:'use'},{db:db as never,requiredBackingKind:'git'});if(binding)matches.push({areaId:candidate.areaId,revision});}
    if(matches.length!==1||(p.requestedHome!==undefined&&matches[0]!.areaId!==(p.requestedHome as string).slice('vault:'.length)))throw new Error('area');const selected=matches[0]!,testPaths=socketOptions.vaultFilesForTests,backings=new Map([[inventory.backing.id,{kind:'git' as const,root:testPaths?.root??'/srv',areas:new Map(inventory.areas.map(a=>[a.areaId,{origin:testPaths?join(testPaths.originRoot,`${a.areaId}.git`):a.origin}]))}]]),files=new GuardedVaultFiles(vault,backings),ctx={memberId:p.memberId,areaId:selected.areaId,expectedRevision:selected.revision,db:db as never},reader:Reader={userId:p.memberId,store:kind==='private'?'brain':'atlas' as StoreName};
    // A list is one page of at most NOTE_LIST_PAGE notes this reader may see. The folder's notes are read to
    // drop hidden ones before the page is cut, so the cursor counts only visible notes. The caller pages on with `nextCursor`.
    if(p.operation==='list'){
     const page=await files.listPage(ctx,{folder:p.folder as string|undefined,cursor:p.cursor as number|undefined,limit:NOTE_LIST_PAGE},reader);assertLive();
     return {notes:page.paths,...(page.nextCursor!==undefined?{nextCursor:page.nextCursor}:{})};
    }
    // The same keyword search the native doors use, over this area's files, filtered by the same reader.
    if(p.operation==='search'){
     const found=await files.search(ctx,p.query as string,reader);assertLive();
     return {hits:found.hits.slice(0,VAULT_SEARCH_HITS),files:found.files,...(found.hits.length>VAULT_SEARCH_HITS?{more:true}:{})};
    }
    assertLive();const note=await files.read(ctx,p.path as string);assertLive();if(!visibleTo(note.content,reader))throw new Error('not found');const page=boundText(note.content,{limit:DEFAULT_READ_LIMIT,offset:Number(p.offset??0)});
    if(!page.truncated&&page.note===undefined&&(p.offset??0)===0)return note;
    return {...note,content:page.text,totalChars:page.totalChars,...(page.truncated?{truncated:true,nextOffset:page.nextOffset}:{}),...(page.note!==undefined?{note:page.note}:{})};

 }
 async function handle(line:string,signal:AbortSignal):Promise<Record<string,unknown>>{
  const deadlineAtMs=Date.now()+1700,assertLive=()=>{if(signal.aborted||Date.now()>=deadlineAtMs)throw new Error('deadline')};assertLive();const req=object(JSON.parse(line));prune();
  if(req.op==='challenge'){
   const input=req.input;if(!isInput(input)||!await current(pool,input,deadlineAtMs))throw new Error('authority');assertLive();
   const challenge=randomBytes(32).toString('base64url'),expiry=Date.now()+CHALLENGE_MS;
   prune();if(challenges.size>=MAX_LIVE)throw new Error('capacity');challenges.set(challenge,{input,challenge,expiry});return {challenge,expiry};
  }
  throw new Error('operation');
 }
 async function runtimeHandle(line:string,signal:AbortSignal):Promise<Record<string,unknown>>{
  const operation=object(JSON.parse(line)).op;
  const requestDeadline=Date.now()+(operation==='outside.execute'||operation==='outside.run'?8000:operation==='vault.scheduled'?SCHEDULED_VAULT_DEADLINE_MS:1700),transactionDeadline={deadlineAtMs:requestDeadline};
  const assertNotAborted=()=>{if(signal.aborted||Date.now()>=requestDeadline)throw new Error('deadline')};assertNotAborted();
  const req=object(JSON.parse(line)),agent=req.agent,incarnation=req.incarnation,requestId=req.requestId,timestamp=req.timestamp,op=req.op,input=object(req.input);
  if(typeof agent!=='string'||!/^[a-z][a-z0-9-]{1,30}$/.test(agent)||typeof incarnation!=='string'||!/^[a-f0-9-]{36}$/.test(incarnation)||typeof requestId!=='string'||!/^[A-Za-z0-9_-]{32,64}$/.test(requestId)||!Number.isSafeInteger(timestamp)||Math.abs(Date.now()-Number(timestamp))>30_000||typeof op!=='string'||typeof req.mac!=='string')throw new Error('identity');
  const token=(await readFile(join(runtimeSecretsDir,`${agent}-runtime-control`),'utf8')).trim();if(!/^[a-f0-9]{64}$/.test(token))throw new Error('identity');
  const body=JSON.stringify({agent,incarnation,requestId,timestamp,op,input}),expected=mac(Buffer.from(token,'hex'),body),given=Buffer.from(req.mac,'base64url');
  prune(Date.now(),turnNow());if(given.length!==expected.length||!timingSafeEqual(given,expected)||runtimeRequests.has(requestId)||runtimeRequests.size>=MAX_LIVE)throw new Error('signature');
  runtimeRequests.set(requestId,Date.now()+60_000);
  const active=await authorityTransaction(pool,async db=>{await db.query("SELECT set_config('statement_timeout','1000ms',true)");await db.query("SELECT set_config('lock_timeout','500ms',true)");return db.query("SELECT d.hash FROM agent_resources r JOIN agent_definitions d ON d.name=r.name WHERE r.name=$1 AND r.ownership_token=$2::uuid AND r.runtime_control_token=r.ownership_token AND r.state='ready' AND NOT r.pending AND d.status='valid'",[agent,incarnation])},transactionDeadline);assertNotAborted();if(active.rows.length!==1)throw new Error('runtime');
  if(op==='outside.run'){
   // A lookup the owner let run without a card. Nothing the runtime says is believed: the applied definition,
   // the per-tool trust, the pin, the ratchet level and the session are all read here, and any doubt is a
   // refusal (the runtime then raises an ordinary card on the next call, it never runs).
   const requested=object(input.call);
   // A chat door's call carries the door and the claim it speaks under (as a door's private note read does) and no member or
   // admission: Keeper takes the member from its own configuration and checks the claim itself, below.
   // Every request names its one place (`outside-place.ts`). A web chat session is bound by its own admission; any door place has no
   // console session, so Keeper's own configured owner is the payer and the place is checked below.
   const place=parseOutsideWirePlace(input.place),placeOwner=socketOptions.designatedOwnerId;
   if(Object.keys(requested).some(key=>!['callId','connectionName','toolName','input'].includes(key))||
      typeof requested.callId!=='string'||typeof requested.connectionName!=='string'||typeof requested.toolName!=='string'||
      typeof input.sessionId!=='string'||!socketOptions.outsideCustody||!place||
      (place.kind==='web-chat'?Object.keys(input).sort().join(',')!=='admissionNonce,call,memberId,place,sessionId'||typeof input.memberId!=='string'||typeof input.admissionNonce!=='string'
       :Object.keys(input).sort().join(',')!=='call,place,sessionId'||!/^[A-Za-z0-9_-]{1,64}$/.test(input.sessionId)||typeof placeOwner!=='string'||!/^[^\s,;\x00-\x1f\x7f]{1,256}$/.test(placeOwner)))throw new Error('outside');
   const call=requested as unknown as OutsideToolCallRequest,auditId=randomUUID();
   outsidePayloadHash(call.toolName,call.input);
   const doorMode=place.kind!=='web-chat';
   const tuple={agent,incarnation,sessionId:input.sessionId,memberId:doorMode?placeOwner as string:input.memberId as string,admissionNonce:doorMode?'':input.admissionNonce as string};
   const checked=await authorityTransaction(pool,async db=>{
    await db.query("SELECT set_config('statement_timeout','1000ms',true)");await db.query("SELECT set_config('lock_timeout','500ms',true)");
    const rows=await db.query(`SELECT r.applied_definition,a.hash FROM agent_resources r JOIN agent_definitions a ON a.name=r.name
     WHERE r.name=$1 AND r.ownership_token=$2::uuid AND r.runtime_control_token=r.ownership_token AND r.state='ready'
     AND NOT r.pending AND a.status='valid' AND r.applied_definition IS NOT NULL FOR SHARE OF r,a`,[agent,incarnation]);
    if(rows.rows.length!==1)throw new Error('trust');
    const definition=parseDefinition(rows.rows[0].applied_definition),entry=outsideToolsInEffect(definition).find(e=>e.name===call.connectionName);
    // A lookup (a tool the owner confirmed, Public or Private), or a tool that changes something which the designated owner put in the danger
    // zone. The danger zone is a separate list, so a changing tool is never found through the lookups' list. The kit's placement rule then
    // decides on the place: a Private lookup, and a tool that changes something, never run in a room, whoever asks and whatever the runtime says.
    const levelGrant=entry?levelGrantFor(entry,call.toolName):undefined;
    const dangerGrant=entry&&!levelGrant?dangerGrantFor(entry,call.toolName):undefined;
    const grant=levelGrant??dangerGrant;
    if(!entry||!grant)throw new Error('trust');
    requirePlacementRuns(place,levelGrant?.level??'changes-something',dangerGrant!==undefined);
    const board=await db.query("SELECT level FROM ratchet WHERE agent=$1 AND capability='outside' AND action='' FOR SHARE",[agent]);
    if(!['gated','autonomous'].includes(String(board.rows[0]?.level??autonomyOf(definition,'outside'))))throw new Error('trust');
    // The pin is what the owner reviewed. A different address or allow-list, or a description change the owner has not
    // yet accepted (a recorded mismatch), ends the trust.
    const pin=await db.query("SELECT config_hash,seen_hash,pin_tools FROM outside_tool_pins WHERE agent=$1 AND tool=$2 FOR SHARE",[agent,call.connectionName]);
    if(pin.rows.length!==1||pin.rows[0].config_hash!==entryConfigHash(entry)||pin.rows[0].seen_hash!==null)throw new Error('trust');
    // The tool must still match the description its level or danger switch was set on (pin_tools can be absent when too long: then no trust).
    const pinned=Array.isArray(pin.rows[0].pin_tools)?(pin.rows[0].pin_tools as Array<{name:string;description?:string;inputSchema?:unknown}>).find(t=>t.name===call.toolName):undefined;
    if(!pinned||toolPinHash(pinned)!==grant.pin)throw new Error('trust');
    // The person: a web chat session's binding, or a chat door's claim (the applied claim is still this one, and its holder
    // is still the active owner). Custody cannot read the door tables, so the claim is checked here, before it is asked.
    let policyRevision=0;
    if(doorMode)await requireOutsidePlace(db,{agent,place,ownerId:tuple.memberId,env:{...process.env,LARES_AGENT_NAME:agent,LARES_AGENT_INCARNATION:incarnation} as NodeJS.ProcessEnv});
    else policyRevision=(await requireConsoleSessionBinding(tuple,db)).policyRevision;
    await db.query("INSERT INTO keeper_audit (operation_id,action,actor,input,outcome,detail,completed_at) VALUES ($1,'outside.run',$2,$3::jsonb,'pending',$4,NULL)",
     [auditId,tuple.memberId,JSON.stringify({agent,connection:call.connectionName,tool:call.toolName,sessionId:tuple.sessionId,callId:call.callId,
      ...placeAudit(place),...(dangerGrant?{dangerZone:true}:{}),...(dangerGrant?{trustGrantedBy:dangerGrant.by,trustGrantedAt:dangerGrant.at,trustPin:dangerGrant.pin}:{})}),dangerGrant?'started from the danger zone the owner switched on, no card':'a lookup, no card']);
    return {hash:String(rows.rows[0].hash),policyRevision};
   },transactionDeadline);
   assertNotAborted();
   const binding={agent,incarnation,sessionId:tuple.sessionId,memberId:tuple.memberId,admissionNonce:tuple.admissionNonce,
    approverMemberId:tuple.memberId,policyRevision:checked.policyRevision,...(doorMode?{door:true as const}:{})};
   const expiresAt=Math.min(Date.now()+60_000,requestDeadline);
   const assertCurrent=()=>{assertNotAborted();if(expiresAt<=Date.now())throw new Error('expired')};assertCurrent();
   // The same custody path as an approved call: a one-use receipt, then dispatch. No new way for the token to move.
   // The audit row was written as 'pending' before any custody call; it ends as what really happened.
   // A run must never stay 'pending' unnoticed: if the closing write fails, say so loudly and open a repair.
   const finish=async(outcome:'ok'|'failed',detail:string)=>{
    try{
     const done=await pool.query("UPDATE keeper_audit SET outcome=$2,detail=$3,completed_at=now() WHERE operation_id=$1 AND outcome='pending' RETURNING operation_id",[auditId,outcome,detail]);
     if(done.rows.length!==1)throw new Error('the audit row was not pending');
    }catch(error){
     console.error(`keeper: could not close the audit row for a run under standing trust (${agent}, ${call.connectionName}__${call.toolName}, operation ${auditId}): ${error instanceof Error?error.message:'unknown error'}`);
     await openRepair(pool as never,{kind:'outside-audit-open',ref:`${agent}:${auditId}`,severity:'error',
      what:`${agent}: a lookup ran under standing trust but its audit record is still open`,
      howToFix:'Check that the database is reachable and healthy. The record shows the lookup started; it is not known whether it finished.'});
    }
   };
   try{
    await socketOptions.outsideCustody.approveExecution(binding,call,{requestId:`standing-trust-${call.callId}`.slice(0,128),
     definitionHash:checked.hash,expiresAt},{deadlineAtMs:requestDeadline,assertCurrent});
    assertCurrent();
    const result=await socketOptions.outsideCustody.dispatchApproved(binding,call,{deadlineAtMs:requestDeadline,assertCurrent});
    assertCurrent();await finish('ok','ran under the standing trust of the owner, no card');return {result};
   }catch(error){await finish('failed','did not complete under the standing trust of the owner');throw error;}
  }
  if(op==='outside.approve'||op==='outside.execute'){
   const requested=object(input.call);
   if(Object.keys(requested).some(key=>!['callId','connectionName','toolName','input'].includes(key))||
      typeof requested.callId!=='string'||typeof requested.connectionName!=='string'||typeof requested.toolName!=='string'||
      typeof input.sessionId!=='string'||typeof input.memberId!=='string'||typeof input.admissionNonce!=='string'||
      // A card is only ever answered in the console's web chat: no door place has one (a room never offers a tool that asks).
      parseOutsideWirePlace(input.place)?.kind!=='web-chat'||
      !socketOptions.outsideCustody)throw new Error('outside');
   const call=requested as unknown as OutsideToolCallRequest,tool=`${call.connectionName}__${call.toolName}`;
   const tuple={agent,incarnation,sessionId:input.sessionId,memberId:input.memberId,admissionNonce:input.admissionNonce,callId:call.callId};
   const adapter=outsideApprovalAdapter(call.connectionName,call.toolName),payloadHash=outsidePayloadHash(call.toolName,call.input);
   for(const [id,resume] of outsideResumes)if(resume.expiresAt<=Date.now())outsideResumes.delete(id);
   if(op==='outside.approve'){
    if(!socketOptions.outsideCustody.approveExecution||outsideResumes.size>=MAX_LIVE)throw new Error('outside');
    const checked=await authorityTransaction(pool,async db=>{
     await requireReadOnlyLookup(db,agent,incarnation,call);
     const approved=await requireBoundExactApproval(tuple,tool,call.input,{db,adapter});
     const binding=await requireConsoleSessionBinding(tuple,db);
     if(approved.target.kind!=='outside-call'||approved.target.id!==call.callId||approved.target.fingerprint!==payloadHash)throw new Error('approval');
     const claim=await db.query(`UPDATE approval_asks SET used_at=clock_timestamp(),use_count=use_count+1
       WHERE call_id=$1 AND request_id=$2 AND outcome='approved' AND used_at IS NULL RETURNING call_id`,[call.callId,approved.authority.requestId]);
     if(claim.rows.length!==1)throw new Error('replay');
     return {approved,binding};
    },transactionDeadline);
    // A committed claim precedes custody I/O. An uncertain failure requires a new approval.
    const binding={agent,incarnation,sessionId:tuple.sessionId,memberId:tuple.memberId,admissionNonce:tuple.admissionNonce,
     approverMemberId:tuple.memberId,policyRevision:checked.binding.policyRevision};
    const expiresAt=Math.min(checked.approved.expiresAt,Date.now()+60_000);
    const assertCurrent=()=>{assertNotAborted();if(expiresAt<=Date.now())throw new Error('expired')};assertCurrent();
    await socketOptions.outsideCustody.approveExecution(binding,call,{requestId:checked.approved.authority.requestId,
     definitionHash:String(active.rows[0]!.hash),expiresAt},{deadlineAtMs:requestDeadline,assertCurrent});
    await authorityTransaction(pool,db=>requireBoundExactApproval(tuple,tool,call.input,{db,adapter,claimed:true}),transactionDeadline);
    assertCurrent();const outsideCapability=randomBytes(32).toString('base64url');
    outsideResumes.set(outsideCapability,{binding,call:{callId:call.callId,connectionName:call.connectionName,toolName:call.toolName},payloadHash,expiresAt});
    return {outsideCapability,expiresAt};
   }
   const capability=input.outsideCapability,resume=typeof capability==='string'?outsideResumes.get(capability):undefined;
   // Take before any await: two responses can never dispatch the same capability.
   if(typeof capability==='string')outsideResumes.delete(capability);
   if(!resume||resume.expiresAt<=Date.now()||resume.binding.agent!==agent||resume.binding.incarnation!==incarnation||
      resume.binding.sessionId!==tuple.sessionId||resume.binding.memberId!==tuple.memberId||resume.binding.admissionNonce!==tuple.admissionNonce||
      resume.call.callId!==call.callId||resume.call.connectionName!==call.connectionName||resume.call.toolName!==call.toolName||resume.payloadHash!==payloadHash)
    throw new Error('approval');
   await authorityTransaction(pool,db=>requireBoundExactApproval(tuple,tool,call.input,{db,adapter,claimed:true}),transactionDeadline);
   const assertCurrent=()=>{assertNotAborted();if(resume.expiresAt<=Date.now())throw new Error('expired')};assertCurrent();
   const custody=socketOptions.outsideCustody;
   // Hold only the ask/policy locks across custody. Holding the organisation source lock here
   // would deadlock custody's independent source transaction on its separate database role.
   return await authorityTransaction(pool,async db=>{
    await requireReadOnlyLookup(db,agent,incarnation,call);
    const rows=await db.query(`SELECT original_authority FROM approval_asks WHERE call_id=$1 AND agent=$2 AND session_id=$3
      AND acting_member_id=$4 AND resolved_by_member_id=$4 AND tool=$5 AND payload_hash=$6
      AND outcome='approved' AND used_at IS NOT NULL FOR UPDATE`,
      [call.callId,agent,tuple.sessionId,tuple.memberId,tool,payloadFingerprint(tool,call.input)]);
    const reservation=rows.rows[0]?.original_authority;
    // Row locks cannot protect a missing override. Serialize the first INSERT as well
    // as updates/deletes against dispatch, using the same table lock as personal sends.
    await db.query('LOCK TABLE ratchet IN SHARE MODE');
    if(rows.rows.length!==1||Date.parse(reservation?.expiresAt)<=Date.now()||
       await adapter.readPolicyHash(db,agent,incarnation)!==reservation?.policyHash)throw new Error('approval');
    assertCurrent();const result=await custody.dispatchApproved(resume.binding,call,{deadlineAtMs:requestDeadline,assertCurrent});
    assertCurrent();return {result};
   },transactionDeadline);
  }
  if(op==='outside.tools'&&parseOutsideWirePlace(input.place)?.kind!=='web-chat'){
   // The accepted descriptions for a chat door place: the claimed person's private chat, or a shared room. No console session exists,
   // so the place is the authority (the member is Keeper's own configured owner, never named by the agent). The tools are listed for
   // any of these places; what each one may run there is decided again, on the tool's level, at every run.
   const owner=socketOptions.designatedOwnerId,place=parseOutsideWirePlace(input.place);
   if(!socketOptions.outsideCustody||!place||Object.keys(input).sort().join(',')!=='connectionName,place,sessionId'||
      typeof input.sessionId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(input.sessionId)||typeof input.connectionName!=='string'||
      typeof owner!=='string'||!/^[^\s,;\x00-\x1f\x7f]{1,256}$/.test(owner))throw new Error('outside');
   const env={...process.env,LARES_AGENT_NAME:agent,LARES_AGENT_INCARNATION:incarnation} as NodeJS.ProcessEnv;
   // A room turn opens here for the claimed person: Keeper writes the room's "seen" (and the row, on first contact) once the claim holds.
   const check=(seen:boolean)=>authorityTransaction(pool,async db=>{
    await db.query("SELECT set_config('statement_timeout','900ms',true)");await db.query("SELECT set_config('lock_timeout','500ms',true)");
    await requireOutsidePlace(db,{agent,place,ownerId:owner,env,seen});
   },transactionDeadline);
   await check(true);assertNotAborted();
   const tools=await socketOptions.outsideCustody.acceptedRuntimeTools({agent,incarnation,sessionId:input.sessionId,
    memberId:owner,approverMemberId:owner,admissionNonce:'',policyRevision:0,door:true},
    String(active.rows[0]!.hash),input.connectionName,{deadlineAtMs:requestDeadline,assertCurrent:assertNotAborted});
   await check(false);assertNotAborted();await recordAcceptedPin(pool,agent,input.connectionName,tools);return {tools};
  }
  if(op==='outside.tools'){
   if(!socketOptions.outsideCustody||typeof input.sessionId!=='string'||typeof input.memberId!=='string'||
      typeof input.admissionNonce!=='string'||typeof input.connectionName!=='string'||parseOutsideWirePlace(input.place)?.kind!=='web-chat')throw new Error('outside');
   const session=await requireConsoleSessionBinding({agent,incarnation,sessionId:input.sessionId,memberId:input.memberId,
    admissionNonce:input.admissionNonce},pool as never);
   assertNotAborted();
   const tools=await socketOptions.outsideCustody.acceptedRuntimeTools({agent,incarnation,sessionId:input.sessionId,
    memberId:input.memberId,approverMemberId:input.memberId,admissionNonce:input.admissionNonce,policyRevision:session.policyRevision},
    String(active.rows[0]!.hash),input.connectionName,{deadlineAtMs:requestDeadline,assertCurrent:assertNotAborted});
   await requireConsoleSessionBinding({agent,incarnation,sessionId:input.sessionId,memberId:input.memberId,
    admissionNonce:input.admissionNonce},pool as never);
   assertNotAborted();await recordAcceptedPin(pool,agent,input.connectionName,tools);return {tools};
  }
  if(op==='tracks.list-scheduled'){
   const expectedOwner=input.ownerMemberId,personId=input.personId;
   if(typeof expectedOwner!=='string'||expectedOwner.length<1||expectedOwner.length>256||
      (personId!==undefined&&(typeof personId!=='string'||personId.length<1||personId.length>256)))throw new Error('owner');
   return await authorityTransaction(pool,async db=>{
    await db.query("SELECT set_config('statement_timeout','1000ms',true)");await db.query("SELECT set_config('lock_timeout','500ms',true)");assertNotAborted();
    const rows=await db.query(`SELECT a.owner_member_id,a.organisation_id,r.applied_definition,d.status
      FROM agent_resources r JOIN agent_definitions d ON d.name=r.name JOIN agent_access a ON a.agent_name=r.name
      WHERE r.name=$1 AND r.ownership_token=$2::uuid AND r.runtime_control_token=r.ownership_token
        AND r.state='ready' AND NOT r.pending AND d.status='valid' AND r.applied_definition IS NOT NULL
      FOR SHARE OF r,d,a`,[agent,incarnation]);
    if(rows.rows.length!==1||rows.rows[0]!.owner_member_id!==expectedOwner)throw new Error('owner');
    const ownerId=String(rows.rows[0]!.owner_member_id),member=await currentMember(db as never,ownerId);
    if(!member||member.organisationId!==rows.rows[0]!.organisation_id)throw new Error('member');
    if(!await new PgGrantStore().captureUse(ownerId,agent as string,{db:db as never}))throw new Error('grant');
    let definition;try{definition=parseDefinition(rows.rows[0]!.applied_definition);}catch{throw new Error('definition');}
    if(!grantedVaultAreas(definition).includes('shared'))throw new Error('vault read grant');
    const inventory=loadVaultStorageInventory();await verifyVaultStorageMetadata(db as never,inventory,true);assertNotAborted();
    const areaRows=await db.query("SELECT id,revision FROM vault_areas WHERE organisation_id=$1 AND kind='shared' AND status='active' ORDER BY id LIMIT 513",[member.organisationId]);
    if(areaRows.rows.length>512)throw new Error('areas');
    const vault=new PgVaultStore(),backingPaths=socketOptions.vaultFilesForTests;
    const backings:VaultFilesBackings=new Map([[inventory.backing.id,{kind:'git',root:backingPaths?.root??'/srv',areas:new Map(inventory.areas.map(a=>[a.areaId,{origin:backingPaths?join(backingPaths.originRoot,`${a.areaId}.git`):a.origin}]))}]]);
    const files=new GuardedVaultFiles(vault,backings),reader:Reader={userId:ownerId,store:'atlas'},homes=[] as Array<{home:string;tracks:Array<{track:unknown;items:unknown[]}>}>;
    for(const area of areaRows.rows){
     assertNotAborted();const areaId=String(area.id),revision=Number(area.revision);
     if(!inventory.areas.some(a=>a.areaId===areaId&&a.kind==='shared'))throw new Error('inventory');
     const binding=await vault.vaultAreaBinding(ownerId,{areaId,expectedRevision:revision,permission:'use'},{db:db as never,requiredBackingKind:'git'});
     assertNotAborted();if(!binding)continue;
     const ctx={memberId:ownerId,areaId,expectedRevision:revision,db:db as never};
     const writer:TrackFileWriter={
      async list(){const listed=await files.list(ctx);return listed.paths.filter(path=>/^tracks\/[a-z0-9][a-z0-9-]{0,62}\/(?:track\.md|items\/[a-z0-9][a-z0-9-]{0,62}\.md)$/.test(path));},
      async read(path){if(!/^tracks\/[a-z0-9][a-z0-9-]{0,62}\/(?:track\.md|items\/[a-z0-9][a-z0-9-]{0,62}\.md)$/.test(path))throw new Error('track path');
       try{const note=await files.read(ctx,path);if(!visibleTo(note.content,reader))return undefined;return {path,content:note.content,contentRevision:note.contentRevision};}
       catch(error){if(error instanceof NoteNotFoundError)return undefined;throw error;}},
      async write(){throw new Error('scheduled Vault tracks are read-only');},
     };
     const home=new VaultTracksHome(writer),tracks=await home.listTracks(),withItems=[];
     for(const track of tracks){assertNotAborted();withItems.push({track,items:personId?await home.listItems(track.id,{personId}):[]});}
     homes.push({home:`vault:${areaId}`,tracks:withItems});
    }
    assertNotAborted();return {ownerMemberId:ownerId,homes};
   },transactionDeadline);
  }
  if(op==='vault.scheduled')return await scheduledVault({pool,agent,incarnation,input,deadlineAtMs:requestDeadline,assertNotAborted,testPaths:socketOptions.vaultFilesForTests});
  if(op==='request.admit'){
   const capsule=input.capsule,receipt=object(input.receipt);if(typeof capsule!=='string'||typeof receipt.method!=='string'||typeof receipt.path!=='string'||typeof receipt.rawBodyHash!=='string')throw new Error('receipt');
   const parts=capsule.split('.');if(parts.length!==2||!/^[-_A-Za-z0-9]+$/.test(parts[0]!)||!/^[-_A-Za-z0-9]+$/.test(parts[1]!))throw new Error('capsule');
   const expectedCapsule=mac(secret,parts[0]!),givenCapsule=Buffer.from(parts[1]!,'base64url');if(givenCapsule.length!==expectedCapsule.length||!timingSafeEqual(givenCapsule,expectedCapsule))throw new Error('capsule');
   const parsed=object(JSON.parse(Buffer.from(parts[0]!,'base64url').toString('utf8'))) as unknown as Capsule,challenge=challenges.get(parsed.challenge);
   if(parsed.version!==1||parsed.purpose!=='human'||!isInput(parsed)||!challenge||challenge.expiry!==parsed.expiry||challenge.expiry<=Date.now()||!same(challenge.input,parsed)||parsed.agent!==agent||parsed.incarnation!==incarnation||parsed.method!==receipt.method||parsed.path!==receipt.path||parsed.rawBodyHash!==receipt.rawBodyHash)throw new Error('challenge');
   challenges.delete(parsed.challenge);if(!await current(pool,parsed,requestDeadline))throw new Error('authority');assertNotAborted();if(pending.size>=MAX_LIVE)throw new Error('capacity');
   const handle=randomBytes(32).toString('base64url'),expiry=Date.now()+PENDING_MS;pending.set(handle,{input:parsed,expiry});return {pendingReceipt:handle,expiry};
  }
  if(op==='turn.open'){
   const handle=input.pendingReceipt,sessionId=input.sessionId,memberId=input.memberId,admissionNonce=input.admissionNonce,turnId=input.turnId,sequence=input.sequence,definition=object(input.definition);
   if(typeof handle!=='string'||typeof sessionId!=='string'||typeof memberId!=='string'||typeof admissionNonce!=='string'||typeof turnId!=='string'||!/^[A-Za-z0-9._:-]{1,128}$/.test(turnId)||!Number.isSafeInteger(sequence)||typeof definition.hash!=='string'||typeof definition.dutiesMd!=='string'||typeof definition.voiceMd!=='string'||!('definition'in definition))throw new Error('turn');
   const admitted=consumePendingVaultReceipt(handle,{agent,incarnation,session:sessionId,member:memberId,admissionNonce});if(!admitted)throw new Error('receipt');
   const sessionDefinition={definition:definitionSchema.parse(definition.definition),dutiesMd:definition.dutiesMd,voiceMd:definition.voiceMd,hash:definition.hash};
   if(!/^[a-f0-9]{64}$/.test(sessionDefinition.hash)||hashOf(sessionDefinition as never)!==sessionDefinition.hash||(admitted.input.accessHash===undefined?sessionDefinition.hash!==admitted.input.definitionHash:accessHashOf(sessionDefinition as never)!==admitted.input.accessHash))throw new Error('definition');
   const authority=await authorityTransaction(pool,client=>requireConsoleSessionBinding({agent,incarnation,sessionId,memberId,admissionNonce},client),transactionDeadline);
   if(authority.policyRevision!==admitted.input.policyRevision)throw new Error('authority');
   const inventory=loadVaultStorageInventory(),store=new PgVaultStore();
   const grantedAreas=grantedVaultAreas(sessionDefinition.definition).filter(area=>area==='private'||area==='shared');
   const areaIds=await consoleSourceTransaction(pool as never,async client=>{
    await client.query("SET LOCAL statement_timeout='900ms'");await client.query("SET LOCAL lock_timeout='500ms'");await verifyVaultStorageMetadata(client as never,inventory,true);assertNotAborted();
    const member=await currentMember(client as never,memberId);assertNotAborted();if(!member)throw new Error('member');
    const rows=await client.query("SELECT id,revision FROM vault_areas WHERE organisation_id=$1 AND kind=ANY($2::text[]) AND status='active' ORDER BY id LIMIT 513",[member.organisationId,grantedAreas]);assertNotAborted();if(rows.rows.length>512)throw new Error('areas');const allowed:string[]=[];
    for(const row of rows.rows){assertNotAborted();if(!inventory.areas.some(a=>a.areaId===row.id))throw new Error('inventory');const binding=await store.vaultAreaBinding(memberId,{areaId:String(row.id),expectedRevision:Number(row.revision),permission:'use'},{db:client as never,requiredBackingKind:'git'});assertNotAborted();if(binding)allowed.push(String(row.id));}
    return allowed;
   },undefined,{deadlineAtMs:requestDeadline,beforeCommit:assertNotAborted,afterCommit:assertNotAborted});
   if(!areaIds.length)throw new Error('areas');
   assertNotAborted();await captureConsoleVaultSources({agent,incarnation,sessionId,memberId,admissionNonce},{sessionDefinition,areaIds},pool as never,process.env,transactionDeadline);assertNotAborted();
   assertNotAborted();const turnCapability=randomBytes(32).toString('base64url'),expiry=turnNow()+5*60_000;
   if(turns.size>=MAX_LIVE)throw new Error('capacity');turns.set(turnCapability,{input:admitted.input,turnId,sequence:sequence as number,definition:sessionDefinition,areaIds,expiry});return {turnCapability,expiresAt:expiry};
  }
  if(op==='turn.close'){
   const cap=input.turnCapability,turnId=input.turnId,sequence=input.sequence;if(typeof cap!=='string')throw new Error('turn');const turn=turns.get(cap);if(!turn||turn.turnId!==turnId||turn.sequence!==sequence||turn.input.agent!==agent||turn.input.incarnation!==incarnation)throw new Error('turn');turns.delete(cap);return {closed:true};
  }
  if(op==='door.turn.open'){
   // A turn that came through a chat door. The agent names the door, the claim it speaks under, the turn and
   // its definition; Keeper finds the member itself (its configured owner, checked against the claim) and
   // refuses anything not declared a private chat. The capability is for this turn only.
   const sessionId=input.sessionId,turnId=input.turnId,sequence=input.sequence,definition=object(input.definition);
   if(Object.keys(input).sort().join(',')!=='chat,claimRevision,definition,door,principal,sequence,sessionId,turnId'||!isValidDoorClaim(input as never)||
     typeof sessionId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(sessionId)||typeof turnId!=='string'||!/^[A-Za-z0-9._:-]{1,128}$/.test(turnId)||
     !Number.isSafeInteger(sequence)||Number(sequence)<0||typeof definition.hash!=='string'||typeof definition.dutiesMd!=='string'||typeof definition.voiceMd!=='string'||!('definition'in definition))throw new Error('turn');
   if(input.chat!=='private')throw new Error('authority');
   const ownerId=socketOptions.designatedOwnerId;if(typeof ownerId!=='string'||!/^[^\s,;\x00-\x1f\x7f]{1,256}$/.test(ownerId))throw new Error('owner');
   const sessionDefinition={definition:definitionSchema.parse(definition.definition),dutiesMd:definition.dutiesMd,voiceMd:definition.voiceMd,hash:definition.hash};
   if(!/^[a-f0-9]{64}$/.test(sessionDefinition.hash)||hashOf(sessionDefinition as never)!==sessionDefinition.hash||sessionDefinition.hash!==active.rows[0]!.hash)throw new Error('definition');
   const claim={door:String(input.door),principal:String(input.principal),claimRevision:String(input.claimRevision)};
   const env={...process.env,LARES_AGENT_NAME:agent,LARES_AGENT_INCARNATION:incarnation} as NodeJS.ProcessEnv;
   if(!managedIdentity(env))throw new Error('runtime');
   const grantedAreas=grantedVaultAreas(sessionDefinition.definition).filter(area=>area==='private'||area==='shared');
   if(!grantedAreas.length)throw new Error('vault read grant');
   const inventory=loadVaultStorageInventory(),store=new PgVaultStore();
   const opened=await authorityTransaction(pool,async db=>{
    await db.query("SELECT set_config('statement_timeout','900ms',true)");await db.query("SELECT set_config('lock_timeout','500ms',true)");
    await requireDoorClaim(db,{...claim,memberId:ownerId},env);assertNotAborted();
    const grant=await new PgGrantStore().captureUseWithExpiry(ownerId,agent,{db:db as never});if(!grant)throw new Error('grant');
    await verifyVaultStorageMetadata(db as never,inventory,true);assertNotAborted();
    const member=await currentMember(db as never,ownerId);if(!member)throw new Error('member');
    const rows=await db.query("SELECT id,revision FROM vault_areas WHERE organisation_id=$1 AND kind=ANY($2::text[]) AND status='active' ORDER BY id LIMIT 513",[member.organisationId,grantedAreas]);
    if(rows.rows.length>512)throw new Error('areas');const allowed:string[]=[];
    for(const row of rows.rows){assertNotAborted();if(!inventory.areas.some(a=>a.areaId===row.id))throw new Error('inventory');
     const binding=await store.vaultAreaBinding(ownerId,{areaId:String(row.id),expectedRevision:Number(row.revision),permission:'use'},{db:db as never,requiredBackingKind:'git'});if(binding)allowed.push(String(row.id));}
    if(!allowed.length)throw new Error('areas');
    if(grant.validUntil!==null)retainSourceTransactionDeadline(db,grant.validUntil);await checkConsoleSourceDeadlines(db);
    return {areaIds:allowed,accessRevision:grant.accessRevision};
   },transactionDeadline);
   assertNotAborted();const turnCapability=randomBytes(32).toString('base64url'),expiry=turnNow()+5*60_000;
   if(doorTurns.size>=MAX_LIVE)throw new Error('capacity');
   doorTurns.set(turnCapability,{agent:agent as string,incarnation:incarnation as string,sessionId,turnId,sequence:sequence as number,...claim,memberId:ownerId,accessRevision:opened.accessRevision,definition:sessionDefinition,areaIds:opened.areaIds,expiry});
   return {turnCapability,expiresAt:expiry,memberId:ownerId};
  }
  if(op==='door.turn.close'){
   const cap=input.turnCapability;if(typeof cap!=='string')throw new Error('turn');const pass=doorTurns.get(cap);
   if(!pass||pass.turnId!==input.turnId||pass.sequence!==input.sequence||pass.agent!==agent||pass.incarnation!==incarnation)throw new Error('turn');doorTurns.delete(cap);return {closed:true};
  }
  if(op==='vault.read'){
   if(input.door!==undefined){
    // A chat door's read: the pass, not a console session. Keeper rechecks the claim, the member, the use grant,
    // the definition and the area on every call; the agent never names a member and sends no admission.
    const cap=input.turnCapability,operation=input.operation,area=input.area;
    if(typeof cap!=='string'||typeof input.turnId!=='string'||!Number.isSafeInteger(input.sequence)||typeof input.sessionId!=='string'||!isValidDoorClaim(input as never)||input.memberId!==undefined||input.admissionNonce!==undefined||
      (operation!=='list'&&operation!=='read'&&operation!=='search')||(area!=='private'&&area!=='shared')||(operation==='read'&&typeof input.path!=='string')||
      (input.offset!==undefined&&(!Number.isSafeInteger(input.offset)||Number(input.offset)<0))||input.home!==undefined||
      (input.folder!==undefined&&(operation!=='list'||typeof input.folder!=='string'||input.folder.length>512))||(input.cursor!==undefined&&(operation!=='list'||!Number.isSafeInteger(input.cursor)||Number(input.cursor)<0))||
      (operation==='search'?typeof input.q!=='string'||input.q.length<1||input.q.length>1000:input.q!==undefined))throw new Error('read');
    const pass=doorTurns.get(cap);
    if(!pass||pass.expiry<=turnNow()||pass.turnId!==input.turnId||pass.sequence!==input.sequence||pass.agent!==agent||pass.incarnation!==incarnation||pass.sessionId!==input.sessionId||
      pass.door!==input.door||pass.principal!==input.principal||pass.claimRevision!==input.claimRevision)throw new Error('turn');
    if(pass.definition.hash!==active.rows[0]!.hash||!grantedVaultAreas(pass.definition.definition).includes(area))throw new Error('definition');
    const assertLive=()=>{assertNotAborted();if(doorTurns.get(cap)!==pass||pass.expiry<=turnNow())throw new Error('turn')};assertLive();
    const env={...process.env,LARES_AGENT_NAME:agent,LARES_AGENT_INCARNATION:incarnation} as NodeJS.ProcessEnv;
    return await consoleSourceTransaction(pool as never,async db=>{
     assertLive();await requireDoorClaim(db,{door:pass.door,principal:pass.principal,claimRevision:pass.claimRevision,memberId:pass.memberId},env);
     const grant=await new PgGrantStore().captureUseWithExpiry(pass.memberId,pass.agent,{expectedRevision:pass.accessRevision,db:db as never});if(!grant)throw new Error('grant');
     if(grant.validUntil!==null)retainSourceTransactionDeadline(db,grant.validUntil);
     const found=await readFromArea(db,{memberId:pass.memberId,areaIds:pass.areaIds,area,operation,path:input.path,offset:input.offset,requestedHome:undefined,folder:input.folder,cursor:input.cursor,query:input.q},assertLive);
     await checkConsoleSourceDeadlines(db);assertLive();return found as Record<string,unknown>;
    },undefined,{deadlineAtMs:requestDeadline,beforeCommit:assertLive,afterCommit:assertLive});
   }
   const cap=input.turnCapability,turnId=input.turnId,sequence=input.sequence,sessionId=input.sessionId,memberId=input.memberId,admissionNonce=input.admissionNonce,operation=input.operation,area=input.area,path=input.path,offset=input.offset,requestedHome=input.home,folder=input.folder,cursor=input.cursor,query=input.q;
   if(typeof cap!=='string'||typeof turnId!=='string'||!Number.isSafeInteger(sequence)||typeof sessionId!=='string'||typeof memberId!=='string'||typeof admissionNonce!=='string'||(operation!=='list'&&operation!=='read'&&operation!=='search')||(area!=='private'&&area!=='shared')||(operation==='read'&&typeof path!=='string')||(offset!==undefined&&(!Number.isSafeInteger(offset)||Number(offset)<0))||(requestedHome!==undefined&&(area!=='shared'||typeof requestedHome!=='string'||!/^vault:[A-Za-z0-9_-]{1,128}$/.test(requestedHome)))||
      (folder!==undefined&&(operation!=='list'||typeof folder!=='string'||folder.length>512))||(cursor!==undefined&&(operation!=='list'||!Number.isSafeInteger(cursor)||Number(cursor)<0))||
      (operation==='search'?typeof query!=='string'||query.length<1||query.length>1000:query!==undefined))throw new Error('read');
   const turn=turns.get(cap);if(!turn||turn.expiry<=turnNow()||turn.turnId!==turnId||turn.sequence!==sequence||turn.input.agent!==agent||turn.input.incarnation!==incarnation||turn.input.session!==sessionId||turn.input.member!==memberId||turn.input.admissionNonce!==admissionNonce)throw new Error('turn');
   const assertLive=()=>{assertNotAborted();if(turns.get(cap)!==turn||turn.expiry<=turnNow())throw new Error('turn')};assertLive();
   const sourceReadOptions={deadlineAtMs:requestDeadline,beforeCommit:assertLive,afterCommit:assertLive};
   const result=await withConsoleVaultSourceRead({agent,incarnation,sessionId,memberId,admissionNonce},{sessionDefinition:turn.definition,areaIds:turn.areaIds},async(db)=>readFromArea(db,{memberId,areaIds:turn.areaIds,area:area as 'private'|'shared',operation,path,offset,requestedHome,folder,cursor,query},assertLive)
,pool as never,process.env,sourceReadOptions) as Record<string,unknown>;assertLive();return result;
  }
  if(op==='tracks.write'){
   const action=input.operation,rawInput=input.input,approval=object(input.approval);
   if(typeof action!=='string'||!TRACK_WRITE_TOOLS.has(action)||!rawInput||typeof rawInput!=='object'||Array.isArray(rawInput))throw new Error('tracks');
   const proof={sessionId:input.sessionId,memberId:input.memberId,admissionNonce:input.admissionNonce,approval};
   const target=object(approval.target),targetPath=trackTargetPath(action,rawInput,target),prefix=`tracks/${targetPath.split('/')[1]}/`;
   const context=async<T>(claimed:boolean,write:boolean,use:(db:any,files:GuardedVaultFiles,ctx:{memberId:string;areaId:string;expectedRevision:number;db:any})=>Promise<T>)=>
    await trackArea(pool,agent as string,incarnation as string,proof,action,rawInput,write&&!claimed,claimed,async(db:any,meta:any)=>{
     assertNotAborted();const testPaths=socketOptions.vaultFilesForTests;
     const backings:VaultFilesBackings=new Map([[meta.inventory.backing.id,{kind:'git',root:testPaths?.root??'/srv',areas:new Map<string,{origin:string}>(meta.inventory.areas.map((a:any)=>[a.areaId,{origin:testPaths?join(testPaths.originRoot,`${a.areaId}.git`):a.origin}]))}]]);
     const files=new GuardedVaultFiles(new PgVaultStore(),backings),ctx={memberId:meta.memberId,areaId:meta.areaId,expectedRevision:meta.revision,db};
     return await use(db,files,ctx);
    });
   const fileWriter:TrackFileWriter={
    async list(){return await context(false,false,async(_db,files,ctx)=>(await files.list(ctx)).paths.filter(path=>path.startsWith(prefix)));},
    async read(path){if(!path.startsWith(prefix)||!trackHomePath(path))throw new Error('track path');return await context(false,false,async(_db,files,ctx)=>{
     try{const note=await files.read(ctx,path);return {path,content:note.content,contentRevision:note.contentRevision};}
     catch(error){if(error instanceof NoteNotFoundError)return undefined;throw error;}
    });},
    async write(change){
     if(!trackHomePath(change.path)||!change.path.startsWith(prefix))throw new Error('track path');
     const related=change.relatedContentRevisions??{};
     if(change.path!==targetPath&&related[targetPath]===undefined)throw new Error('track target revision');
     const before=await context(false,false,async(_db,files,ctx)=>{
      try{return await files.read(ctx,targetPath);}catch(error){if(error instanceof NoteNotFoundError)return undefined;throw error;}
     });
     if(payloadFingerprint('tracks-vault-target-v1',before?.content??null)!==target.fingerprint)throw new Error('track target changed');
     const targetRevision=before?.contentRevision??null;
     if(change.path===targetPath?change.expectedContentRevision!==targetRevision:related[targetPath]!==targetRevision)throw new Error('track target changed');
     await context(false,true,async()=>undefined); // Durable one-use claim. A failed commit needs a new approval.
     await context(true,false,async(_db,files,ctx)=>{
      const binding=vaultWriteBindingSchema.parse({areaId:ctx.areaId,relativePath:change.path,expectedContentRevision:change.expectedContentRevision,
       accessRevision:ctx.expectedRevision,approvedOrigin:target.approvedOrigin,authority:(approval.authority as Record<string,unknown>)});
      await files.write(ctx,{binding,frontmatter:change.frontmatter,body:change.body,
       expectedRelatedContentRevisions:related});
     });
    },
   };
   const home=new VaultTracksHome(fileWriter);
   const actionInput=rawInput as Record<string,any>;
   let result:unknown;
   if(action==='track_create')result=await home.createTrack({id:actionInput.trackId,name:actionInput.name,purpose:actionInput.purpose,steps:actionInput.steps,closingSteps:actionInput.closingSteps});
   else if(action==='track_set_steps')result=await home.setSteps(actionInput.trackId,actionInput.steps,actionInput.closingSteps);
   else if(action==='track_add_item')result=await home.addItem(actionInput.trackId,actionInput.who,actionInput.step,actionInput.note,actionInput.sourceSignal);
   else result=await home.moveItem(actionInput.itemId,actionInput.step,actionInput.note,actionInput.sourceSignal);
   assertNotAborted();return {result,origin:target.approvedOrigin};
  }
  if(op==='vault.write'){
   // One new note in the member's own private area, from one exact approved card. New notes
   // only: a note already at that path is refused, never replaced, and the card stays unused.
   const rawInput=input.input,approval=object(input.approval),note=parseVaultNoteInput(rawInput);
   // A save from a chat door names the door claim, never a member: Keeper's configured owner is the member, checked against the claim.
   let door:DoorWrite|undefined;
   if(input.door!==undefined){
    const ownerId=socketOptions.designatedOwnerId;
    if(Object.keys(input).sort().join(',')!=='approval,claimRevision,door,input,principal,sessionId'||!isValidDoorClaim(input as never)||typeof input.sessionId!=='string'||
       typeof ownerId!=='string'||!/^[^\s,;\x00-\x1f\x7f]{1,256}$/.test(ownerId))throw new Error('approval');
    door={claim:{door:String(input.door),principal:String(input.principal),claimRevision:String(input.claimRevision)},env:{...process.env,LARES_AGENT_NAME:agent,LARES_AGENT_INCARNATION:incarnation} as NodeJS.ProcessEnv};
    if(!managedIdentity(door.env))throw new Error('runtime');
   }
   const proof={sessionId:input.sessionId,memberId:door?socketOptions.designatedOwnerId:input.memberId,admissionNonce:door?undefined:input.admissionNonce,approval};
   const target=object(approval.target),path=vaultNotePath(note.title);
   const context=async<T>(claimed:boolean,write:boolean,use:(files:GuardedVaultFiles,ctx:{memberId:string;areaId:string;expectedRevision:number;db:any})=>Promise<T>)=>
    await trackArea(pool,agent as string,incarnation as string,proof,VAULT_NOTE_WRITE_TOOL,rawInput,write&&!claimed,claimed,async(db:any,meta:any)=>{
     assertNotAborted();const testPaths=socketOptions.vaultFilesForTests;
     const backings:VaultFilesBackings=new Map([[meta.inventory.backing.id,{kind:'git',root:testPaths?.root??'/srv',areas:new Map<string,{origin:string}>(meta.inventory.areas.map((a:any)=>[a.areaId,{origin:testPaths?join(testPaths.originRoot,`${a.areaId}.git`):a.origin}]))}]]);
     return await use(new GuardedVaultFiles(new PgVaultStore(),backings),{memberId:meta.memberId,areaId:meta.areaId,expectedRevision:meta.revision,db});
    },NOTE_WRITE,door);
   const before=await context(false,false,async(files,ctx)=>{
    try{return await files.read(ctx,path);}catch(error){if(error instanceof NoteNotFoundError)return undefined;throw error;}
   });
   if(before!==undefined||vaultNoteTargetFingerprint(null)!==target.fingerprint)throw new Error('note exists');
   await context(false,true,async()=>undefined); // Durable one-use claim. A failed commit needs a new approval.
   const written=await context(true,false,async(files,ctx)=>{
    const binding=vaultWriteBindingSchema.parse({areaId:ctx.areaId,relativePath:path,expectedContentRevision:null,
     accessRevision:ctx.expectedRevision,approvedOrigin:target.approvedOrigin,authority:(approval.authority as Record<string,unknown>)});
    return await files.write(ctx,{binding,frontmatter:vaultNoteFrontmatter(note),body:note.body});
   });
   assertNotAborted();return {path,commit:written.commit};
  }
  throw new Error('operation');
 }
 await mkdir(dirname(consoleSocket),{recursive:true,mode:0o750});
 try{const st=await lstat(consoleSocket);if(!st.isSocket()||st.uid!==rootUid)throw new Error('path');const stale=await new Promise<boolean>(resolve=>{const c=createConnection(consoleSocket);c.setTimeout(500,()=>{c.destroy();resolve(false)});c.once('connect',()=>{c.destroy();resolve(false)});c.once('error',(e:NodeJS.ErrnoException)=>resolve(e.code==='ECONNREFUSED'));});if(!stale)throw new Error('active');await unlink(consoleSocket);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw new Error('keeper: vault console socket unavailable');}
 const server=createBoundedVaultBrokerServer(handle,socketState),runtimeServer=createBoundedVaultBrokerServer(runtimeHandle,socketState,RUNTIME_LIMIT,10_000);
 try{
 await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(consoleSocket,()=>{server.off('error',reject);resolve()})});await chown(consoleSocket,socketUid,socketGid);await chmod(consoleSocket,0o660);
 await prepareVaultRuntimeDirectory(dirname(runtimeSocket),rootUid,socketGid);
 try{const st=await lstat(runtimeSocket);if(!st.isSocket()||st.uid!==rootUid)throw new Error('path');const stale=await new Promise<boolean>(resolve=>{const c=createConnection(runtimeSocket);c.setTimeout(500,()=>{c.destroy();resolve(false)});c.once('connect',()=>{c.destroy();resolve(false)});c.once('error',(e:NodeJS.ErrnoException)=>resolve(e.code==='ECONNREFUSED'));});if(!stale)throw new Error('active');await unlink(runtimeSocket);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw new Error('keeper: Vault runtime socket unavailable');}
 await new Promise<void>((resolve,reject)=>{runtimeServer.once('error',reject);runtimeServer.listen(runtimeSocket,()=>{runtimeServer.off('error',reject);resolve()})});await chown(runtimeSocket,socketUid,socketGid);await chmod(runtimeSocket,0o660);
 }catch(error){for(const client of clients)client.destroy();await Promise.all([new Promise<void>(resolve=>server.close(()=>resolve())),new Promise<void>(resolve=>runtimeServer.close(()=>resolve()))]);throw error;}
 return async()=>{for(const client of clients)client.destroy();await Promise.all([new Promise<void>(resolve=>server.close(()=>resolve())),new Promise<void>(resolve=>runtimeServer.close(()=>resolve()))]);challenges.clear();pending.clear();turns.clear();doorTurns.clear();runtimeRequests.clear();outsideResumes.clear()};
}
export function consumePendingVaultReceipt(handle:string,input:Pick<Input,'agent'|'incarnation'|'session'|'member'|'admissionNonce'>):Pending|undefined{
 prune();const value=pending.get(handle);if(!value)return undefined;pending.delete(handle);if(value.expiry<=Date.now()||value.input.agent!==input.agent||value.input.incarnation!==input.incarnation||value.input.session!==input.session||value.input.member!==input.member||value.input.admissionNonce!==input.admissionNonce)return undefined;return value;
}
