import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {MockLanguageModelV3} from 'ai/test';
import {viewAt} from './helpers/session-view.js';
const fake=vi.hoisted(()=>({binding:vi.fn(),turn:vi.fn(),source:vi.fn(),approval:vi.fn(),docsRead:vi.fn()}));
vi.mock('@lares/agent-kit/public-docs-runtime',()=>({publicDocsIndex:()=>'- install: reviewed page',readBakedPublicDoc:fake.docsRead}));
vi.mock('../src/console-turn-authority.js',async original=>({...await original<typeof import('../src/console-turn-authority.js')>(),requireConsoleSessionBinding:fake.binding,guardConsoleToolContext:fake.turn}));
const dist=pathToFileURL(fileURLToPath(new URL('../node_modules/eve/dist/src/',import.meta.url))).href;
import {definitionModelResolver} from '../src/definition-model.js';
import {verifyPrivateConsoleSession,markPrivateConsoleSurface,assertPrivateConsoleTool,privateToolAllowed,privateOnlyTool,privateOwnerTool,privateRoleInstructions,privateConsoleTracePolicy} from '../src/private-console-surface.js';
const inc='11111111-1111-4111-8111-111111111111';
const auth=(member='member-a')=>({authenticator:'lares-console',principalType:'user',principalId:member,attributes:{lares_member_id:member,lares_admission_nonce:'a'.repeat(43),lares_purpose:'human'}});
const ctx=()=>({session:{id:'private-test',auth:{current:auth(),initiator:auth()}}});
beforeEach(()=>{fake.docsRead.mockImplementation((id:string)=>({markdown:`PUBLIC_DOC:${id}`}));vi.stubEnv('LARES_AGENT_NAME','helper');vi.stubEnv('LARES_AGENT_INCARNATION',inc);fake.binding.mockResolvedValue({});fake.source.mockResolvedValue('read');fake.turn.mockResolvedValue(undefined);});
afterEach(()=>{vi.unstubAllEnvs();vi.clearAllMocks();});
it('validates identical immutable admissions before any binding read; malformed tags never become native',async()=>{
 await expect(verifyPrivateConsoleSession(ctx())).resolves.toBe(true);
 const c=ctx();c.session.auth.current=auth('member-b');
 await expect(verifyPrivateConsoleSession(c)).rejects.toThrow('Conversation authority');
 await expect(verifyPrivateConsoleSession({session:{auth:{initiator:{attributes:{lares_admission_nonce:''}}}}})).rejects.toThrow('Conversation authority');
 expect(fake.binding).toHaveBeenCalledTimes(1);
 await expect(verifyPrivateConsoleSession({session:{auth:{current:null,initiator:null}}})).resolves.toBe(false);
});
it('private tools are an intersection and native/source-free controls keep their scope',()=>{
 expect(['gmail_accounts','gmail_search','gmail_read','gmail_send','vault_read','tracks_list','track_items','track_create','set_language','lares_read_public_doc'].filter(n=>privateToolAllowed('chief-of-staff',n))).toEqual(['gmail_accounts','gmail_search','gmail_read','tracks_list','track_items','track_create','lares_read_public_doc']);
 expect(privateToolAllowed('creative','lares_read_public_doc')).toBe(true);
 expect(privateToolAllowed('creative','gmail_read')).toBe(false);
 expect(privateToolAllowed('creative','personal_mailbox_send')).toBe(false);
 expect(()=>assertPrivateConsoleTool({},'chief-of-staff','personal_mailbox_send')).toThrow('Conversation authority');
 expect(()=>assertPrivateConsoleTool({session:{initiator:auth()}},'chief-of-staff','gmail_send')).toThrow('Conversation authority');
 expect(()=>assertPrivateConsoleTool({},'chief-of-staff','gmail_send')).not.toThrow();
 expect(privateRoleInstructions('creative')).not.toContain('OWNER_CANARY');
 expect(privateConsoleTracePolicy({channel:{kind:'http'}})).toEqual({emit:false});
 expect(privateConsoleTracePolicy({channel:{kind:'channel:http'}})).toEqual({emit:false});
 expect(privateConsoleTracePolicy({channel:{kind:'telegram'}})).toEqual({emit:true,recordInputs:true,recordOutputs:true});
});
it('owner-only tools are offered to a chief of staff only when the caller is the owner',()=>{
 const owner=['calendar_list_events','calendar_list_calendars','calendar_free_busy','calendar_conflicts','calendar_create_event','calendar_update_event','calendar_delete_event',
  'deadline_list','deadline_add','deadline_reset','deadline_dismiss','remind_list'];
 for(const n of owner){
  expect(privateOwnerTool(n),n).toBe(true);
  expect(privateToolAllowed('chief-of-staff',n),n).toBe(false);
  expect(privateToolAllowed('chief-of-staff',n,{}),n).toBe(false);
  expect(privateToolAllowed('chief-of-staff',n,{callerIsOwner:false}),n).toBe(false);
  expect(privateToolAllowed('chief-of-staff',n,{callerIsOwner:true}),n).toBe(true);
  expect(privateToolAllowed('creative',n,{callerIsOwner:true}),n).toBe(false);
  // Native channels keep them exactly as before.
  expect(privateOnlyTool(n),n).toBe(false);
  expect(()=>assertPrivateConsoleTool({},'chief-of-staff',n)).not.toThrow();
  const priv={session:{initiator:auth()}};
  expect(()=>assertPrivateConsoleTool(priv,'chief-of-staff',n)).toThrow('Conversation authority');
  expect(()=>assertPrivateConsoleTool(priv,'chief-of-staff',n,{callerIsOwner:false})).toThrow('Conversation authority');
  expect(()=>assertPrivateConsoleTool(priv,'chief-of-staff',n,{callerIsOwner:true})).not.toThrow();
  expect(()=>assertPrivateConsoleTool(priv,'creative',n,{callerIsOwner:true})).toThrow('Conversation authority');
 }
 // Reply drafts and links have no exact card in web chat, so they are not offered there, even to the owner.
 for(const n of ['gmail_draft','gmail_draft_recipients','read_url']){expect(privateOwnerTool(n),n).toBe(false);expect(privateToolAllowed('chief-of-staff',n,{callerIsOwner:true}),n).toBe(false);}
 // Nothing else widens, not even for the owner: no send, no other tool. Event writes are owner-only and ask an exact card first.
 // Setting or cancelling a reminder, closing a deadline and minting a year of them ask a card that has no exact
 // adapter in web chat, so they are not offered; nor is `remember` (web chat has no owner memory).
 for(const n of ['gmail_send','gmail_signature','remember','remind_set','remind_cancel','deadline_done','deadline_mint_statutory'])expect(privateToolAllowed('chief-of-staff',n,{callerIsOwner:true}),n).toBe(false);
 expect(privateToolAllowed('chief-of-staff','gmail_read',{callerIsOwner:false})).toBe(true);
 expect(privateToolAllowed('chief-of-staff','personal_mailbox_send',{callerIsOwner:false})).toBe(true);
  expect(privateRoleInstructions('chief-of-staff')).not.toContain('reply drafts');
  expect(privateRoleInstructions('chief-of-staff')).not.toContain('Google Docs links');
 expect(privateRoleInstructions('chief-of-staff')).toContain('add, move and delete events');
 // Deadlines can be listed and added in web chat; reminders only listed.
 expect(privateRoleInstructions('chief-of-staff')).toContain("list the owner's deadlines to institutions, add a deadline");
 expect(privateRoleInstructions('chief-of-staff')).toContain('list their pending reminders (setting or cancelling a reminder is not available here)');
 // Restarting a deadline is its reminder ladder, not the reminder tools web chat does not offer.
 expect(privateRoleInstructions('chief-of-staff')).toContain("restart a stopped deadline's reminder ladder");
});
it('a chief of staff may propose a new private note in a private conversation; nothing else changes notes',()=>{
 expect(privateToolAllowed('chief-of-staff','agent-kit__vault_write')).toBe(true);
 for(const name of ['agent-kit__vault_file','agent-kit__vault_drop','vault_write','remember','forget','save_note'])expect(privateToolAllowed('chief-of-staff',name),name).toBe(false);
 expect(privateToolAllowed('creative','agent-kit__vault_write')).toBe(false);
 // Native channels keep offering it under their own grant.
 expect(privateOnlyTool('agent-kit__vault_write')).toBe(false);
 expect(privateRoleInstructions('chief-of-staff')).not.toContain('general note writes are unavailable');
 expect(privateRoleInstructions('chief-of-staff')).toContain('new private note');
 // An approved note is saved: nothing in the prompt suggests a second step after the card.
 expect(privateRoleInstructions('chief-of-staff')).toContain('once they approve, the note is saved, with no further step');
 expect(privateRoleInstructions('chief-of-staff')).not.toMatch(/proposes one new private note|👍/u);
});
it('a chief of staff may search notes in a private conversation, and native channels keep their own search',()=>{
 expect(privateToolAllowed('chief-of-staff','agent-kit__vault_search')).toBe(true);
 expect(privateToolAllowed('creative','agent-kit__vault_search')).toBe(false);
 expect(privateOnlyTool('agent-kit__vault_search')).toBe(false);
 expect(privateToolAllowed('chief-of-staff','agent-kit__vault_backlinks')).toBe(false);
 expect(privateRoleInstructions('chief-of-staff')).toContain('Vault list/read/search');
 expect(privateRoleInstructions('chief-of-staff')).toContain('to find notes about a subject, search instead of listing the whole area; Vault backlinks and resume are unavailable.');
 expect(privateRoleInstructions('chief-of-staff')).not.toContain('Vault search, backlinks and resume are unavailable');
});
it('the private console channel exports no trace, under the 1.0 channel name and the old one; everything else keeps its content decision',async()=>{
 const {resolveTracePolicy}=await import(`${dist}shared/trace-policy.js`);
 for(const kind of ['channel:eve','eve','http','channel:http']){
  expect(privateConsoleTracePolicy({channel:{kind}}),kind).toEqual({emit:false});
  expect(resolveTracePolicy(privateConsoleTracePolicy,{agentName:'helper',channel:{kind},audience:'private',principalType:'user',mode:'conversation',environment:'production'}),kind).toEqual({action:'drop'});
 }
 for(const kind of ['channel:slack','channel:telegram','slack','telegram','schedule','subagent','unknown'])expect(privateConsoleTracePolicy({channel:{kind}}),kind).toEqual({emit:true,recordInputs:true,recordOutputs:true});
});
const {ContextContainer,contextStorage}=await import(`${dist}context/container.js`);
/** What eve 1.0 hands the agent's dynamic `model`: the session, its latest turn and the session view. */
const modelCtx=(c:{session:unknown},turn:string,line:number)=>({session:c.session,turn:{id:turn,status:'running',input:[]},view:viewAt(line)}) as never;
for(const [n,method] of (['doGenerate','doStream'] as const).entries()){
 // A different turn per method: a repeated run for the same coordinates shares one single-use claim.
 const turnA=`turn_${n}`,turnB=`turn_${n+2}`;
 it(`${method}: checks selection and real provider boundary, even after cached selection and resolver failure`,async()=>{
  const storage=new ContextContainer(),c=ctx();
  await contextStorage.run(storage,async()=>{
   markPrivateConsoleSurface();
   const call=vi.fn(async()=>{throw new Error('PROVIDER REACHED');});
   const select=definitionModelResolver({resolveAlias:async()=> 'private-alias',provider:()=>new MockLanguageModelV3({doGenerate:call,doStream:call})});
   const selection=await select(modelCtx(c,turnA,1));
   // Later resolver failure cannot authorize an already-constructed provider.
   fake.binding.mockRejectedValue(new Error('revoked'));
   await expect(select(modelCtx(c,turnA,2))).rejects.toThrow('revoked');
   await expect((selection.model as any)[method]({prompt:[]})).rejects.toThrow('revoked');expect(call).not.toHaveBeenCalled();
   fake.binding.mockResolvedValue({});
   await expect((selection.model as any)[method]({prompt:[]})).rejects.toThrow('fresh trusted model invocation');
   const fresh=await select(modelCtx(c,turnA,3));
   // The provider closes over the original coordinates, not this mutable resolver object.
   c.session.auth.current=auth('member-b');
   await expect((fresh.model as any)[method]({prompt:[]})).rejects.toThrow('PROVIDER REACHED');
   expect(fake.binding.mock.calls.at(-1)?.[0].memberId).toBe('member-a');
  });
 });
 it(`${method}: a private conversation without its private persona installed fails closed at the provider, whatever else is cached`,async()=>{
  // eve 1.0 chooses the model BEFORE the instructions resolve, so the persona marker is proved at the
  // provider boundary, after the instructions and before any request leaves (`guardDefinitionModel`).
  const storage=new ContextContainer();
  await contextStorage.run(storage,async()=>{
   const call=vi.fn();
   const select=definitionModelResolver({resolveAlias:async()=> 'private-alias',provider:()=>new MockLanguageModelV3({doGenerate:call,doStream:call})});
   const selection=await select(modelCtx(ctx(),turnB,1));
   await expect((selection.model as any)[method]({prompt:[]})).rejects.toThrow('Conversation authority');
   expect(call).not.toHaveBeenCalled();
  });
 });
}
it('a tool resolved while the binding was good is refused after it is revoked, before any authored source runs',async()=>{
 // eve 0.60 persisted each dynamic tool as a durable descriptor and rebuilt it cold; eve 1.0 has no such
 // descriptor and re-runs the resolver before every model call. What that case guarded survives as this,
 // on the REAL public reader tool of both roles: the executor checks the live binding on every call, so a
 // handle resolved earlier cannot reach the source after the binding is revoked.
 for(const role of ['chief-of-staff','creative']){
  fake.docsRead.mockClear();
  const module=await import(new URL(`../../../services/${role}/agent/tools/public_doc.ts`,import.meta.url).href);
  const resolve=Reflect.get(module.default,Symbol.for('eve.dynamic')) as (ctx:unknown)=>Promise<Record<string,{execute(input:unknown,ctx:unknown):Promise<unknown>}>>;
  const tools=await contextStorage.run(new ContextContainer(),()=>resolve({...ctx(),turn:{id:'turn_0',status:'running',input:[]},memo:(_k:unknown,fn:()=>unknown)=>fn()}));
  const read=tools.lares_read_public_doc!;
  await expect(read.execute({id:'install'},ctx())).resolves.toBe('PUBLIC_DOC:install');
  fake.binding.mockRejectedValue(new Error('binding revoked'));
  await expect(read.execute({id:'install'},ctx()),role).rejects.toThrow('unavailable or this conversation is no longer authorized');
  expect(fake.docsRead,role).toHaveBeenCalledTimes(1);
  fake.binding.mockResolvedValue({});
 }
});
