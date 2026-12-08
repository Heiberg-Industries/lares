"use client";
import { Field, FieldGroup, Notice, RunStatus } from "@lares/ui/patterns";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@lares/ui/primitives/card";
import { Input } from "@lares/ui/primitives/input";
import {useEffect,useRef,useState} from 'react';
import {slackClaimMessage,slackExistingAppSteps,SLACK_ICON_STEP,slackManifest,telegramConnectLink,telegramSteps,doorStateText,doorTouched} from '../lib/doors';
import {connectDoor,doorStatus,claimCode,registerTelegram,setDoorEnabled,applyConnections,verifyDoor,type DefinitionActionResult} from '../app/actions/definition';
import { Button } from '@lares/ui/primitives/button';
import { SaveEndsConversations } from './SaveEndsConversations';
import {sendTestBrief,testBriefStatus,type TestBriefStatus} from '../app/actions/delivery';
import {messagesFollowText} from '../lib/delivery';
import type {AgentRunView} from '../lib/agent-apply-status';
export interface DoorStatus {kind:string;enabled:boolean;configured?:boolean;claimed:boolean;pending:boolean;pending_reason?:string;applied:boolean;webhook_set_at?:string}
/** What the owner still has to do once a chat door is applied: tap the link (Telegram) or send the message (Slack). */
export interface ConnectStep {kind:'slack'|'telegram';code:string;expiresAt:string;link?:string;message?:string;username?:string;who?:string}
const SUPPORTED:Record<string,('slack'|'telegram')[]>={creative:['slack'],'chief-of-staff':['slack','telegram']};
const LABEL:Record<string,string>={slack:'Slack',telegram:'Telegram'};
const POLL_MS=3000;
/** What an admin reads where the owner would get the one-time code. */
export const OWNER_LAST_STEP='The door is set up. The owner does the last step, connecting themselves, from this page.';
export function DoorSetup(p:{name:string;display:string;description?:string;role:string;origin:string;hash:string;onDefinitionChanged?:(hash:string)=>void;
 /** Whether the agent runs now (the page's runtime state); the save warning shows only then. */
 running?:boolean|null;
 /** Called after every door action, whether it worked or not: a door change can stop or start the agent. */
 onRuntimeChanged?:()=>void;
 /** The edit page's Apply (`lib/use-agent-runtime.ts`), so a restart started here is followed and worded like one
  * started from the Status card. Throws when it fails. Without it, the door section applies on its own. */
 apply?:(hash:string,label:string)=>Promise<unknown>;
 /** Where a restart started here stands: Running, Finished or Failed with why (null when nothing is). */
 applyStatus?:AgentRunView|null;
 /** When the last Apply succeeded, wherever it was pressed: the door rows are read again then. */
 appliedAt?:number|null;
 /** True for the installation's owner. The claim (the last step, which decides who the agent answers to) and the
  * test brief (sent to and paid by the owner) are the owner's; an admin sets the door up and is told the owner
  * finishes it. The actions behind both refuse anyone else whatever this says. */
 owner:boolean}) {
 const [rows,setRows]=useState<DoorStatus[]>([]),[progress,setProgress]=useState(''),[message,setMessage]=useState(''),[error,setError]=useState(''),[unknown,setUnknown]=useState(false),[connect,setConnect]=useState<ConnectStep|null>(null);
 const [tokens,setTokens]=useState<Record<string,string>>({}),[signing,setSigning]=useState('');
 /** Set once a door switch also moved "Where messages go" to that door; stays until the page reloads. */
 const [follows,setFollows]=useState('');
 const [brief,setBrief]=useState<TestBriefStatus|null>(null),[briefRefusal,setBriefRefusal]=useState<{kind:string;text:string}|null>(null),[asking,setAsking]=useState(false);
 const busy=Boolean(progress);
 const testsBrief=p.role==='chief-of-staff';
 const latestHash=useRef(p.hash),polling=useRef(false);
 const unwrap=<T,>(r:DefinitionActionResult<T>):T=>{if(!r.ok)throw Object.assign(new Error([r.error.message,...(r.error.findings??[]).map(f=>f.message)].join(' ')),{unknown:r.error.outcomeMayBeUnknown});return r.result;};
 async function refresh(){const next=unwrap(await doorStatus(p.name));setRows(next);return next;}
 useEffect(()=>{void refresh().catch(e=>setError(e.message));},[p.name]);
 // An Apply pressed anywhere on the page changes which doors are waiting: read them again.
 useEffect(()=>{if(p.appliedAt)void refresh().catch(()=>{});},[p.appliedAt]);
 useEffect(()=>{latestHash.current=p.hash;},[p.hash]);
 // "Send a test brief": the newest request's status line, polled at this section's own pace while it is on its way.
 async function refreshBrief(){try{setBrief(await testBriefStatus(p.name));}catch{}}
 useEffect(()=>{if(testsBrief)void refreshBrief();},[p.name,testsBrief]);
 useEffect(()=>{
  if(!brief?.view?.waiting)return;
  const id=setInterval(()=>{void refreshBrief();},POLL_MS);
  return()=>clearInterval(id);
 },[brief?.view?.waiting,brief?.view?.text]);
 async function askTestBrief(kind:'slack'|'telegram'){
  setAsking(true);setBriefRefusal(null);
  try{const r=await sendTestBrief({name:p.name,door:kind});if(!r.ok)setBriefRefusal({kind,text:r.message});await refreshBrief();}
  catch{setBriefRefusal({kind,text:'Could not ask the agent just now. Reload the page and try again; nothing was sent.'});}
  finally{setAsking(false);}
 }
 async function run(fn:()=>Promise<void>){setProgress('Working…');setError('');setMessage('');try{await fn();}catch(e){setError(e instanceof Error?e.message:'Door operation failed.');setUnknown(previous=>previous||!(e instanceof Error&&'unknown'in e&&e.unknown===false));}finally{setProgress('');try{await refresh();}catch{}p.onRuntimeChanged?.();}}
 /** Applies whatever is waiting. A failed Apply can put the earlier definition back, door and "Where messages go"
  * alike, so the "now go to" sentence goes with it rather than stay untrue next to the error. */
 async function applyWaiting(label:string){try{return p.apply?await p.apply(latestHash.current,label):unwrap(await applyConnections({name:p.name,hash:latestHash.current}));}catch(e){setFollows('');throw e;}}
 /** Applies whatever is waiting. The page follows the restart by itself (Running, then Finished or Failed). */
 async function applyNow(label:string){setProgress(label);await applyWaiting(label);}
 // After the one-time step is shown: watch for the owner to arrive, then apply the claim by itself.
 useEffect(()=>{
  if(!connect)return;let stopped=false;
  const id=setInterval(()=>{void (async()=>{
   if(stopped||polling.current)return;polling.current=true;
   try{
    const next=unwrap(await doorStatus(p.name));setRows(next);
    if(next.find(r=>r.kind===connect.kind)?.claimed){stopped=true;clearInterval(id);setConnect(null);await applyNow('Connected. Applying the last step (restarts the agent, about a minute)…');setProgress('');setMessage('Connected. The agent restarted with this door.');try{await refresh();}catch{}}
   }catch(e){stopped=true;clearInterval(id);setProgress('');setError(e instanceof Error?e.message:'Could not check the connection.');setUnknown(true);}
   finally{polling.current=false;}
  })();},POLL_MS);
  return()=>{stopped=true;clearInterval(id);};
 },[connect?.kind,connect?.code]);
 /** Verifies the saved token, registers Telegram's webhook, and issues the one-time code. */
 async function showConnectStep(kind:'slack'|'telegram'){
  if(kind==='telegram'){setProgress('Registering the Telegram webhook…');unwrap(await registerTelegram(p.name));}
  setProgress(`Checking the bot with ${LABEL[kind]}…`);const who=unwrap(await verifyDoor(p.name,kind));
  setProgress('Creating your one-time connection…');const issued=unwrap(await claimCode(p.name,kind));
  if(kind==='telegram'){if(!who.username)throw new Error('Telegram did not report the bot username.');setConnect({kind,code:issued.code,expiresAt:issued.expiresAt,username:who.username,link:telegramConnectLink(who.username,issued.code)});}
  else setConnect({kind,code:issued.code,expiresAt:issued.expiresAt,message:slackClaimMessage(issued.code),who:who.user&&who.team?`${who.user} in ${who.team}`:undefined});
 }
 /** Paste the credentials; saving, checking, switching on and applying all happen here in order. */
 async function connectChat(kind:'slack'|'telegram'){
  setConnect(null);
  setProgress('Saving the credentials…');unwrap(await connectDoor({name:p.name,kind,secret:tokens[kind],...(kind==='slack'?{signingSecret:signing}:{})}));
  setTokens(t=>({...t,[kind]:''}));setSigning('');
  setProgress(`Checking the bot with ${LABEL[kind]}…`);unwrap(await verifyDoor(p.name,kind));
  let current=await refresh();
  if(!current.find(r=>r.kind===kind)?.enabled){
   setProgress('Switching the door on…');const saved=unwrap(await setDoorEnabled(p.name,kind,true));
   latestHash.current=saved.hash;p.onDefinitionChanged?.(saved.hash);if(saved.messagesFollow)setFollows(messagesFollowText(saved.messagesFollow));current=await refresh();
  }
  if(current.some(r=>r.pending))await applyNow('Applying (restarts the agent, about a minute)…');
  if(!p.owner){
   if(kind==='telegram'){setProgress('Registering the Telegram webhook…');unwrap(await registerTelegram(p.name));}
   setMessage(OWNER_LAST_STEP);return;
  }
  await showConnectStep(kind);
 }
 const copy=(text:string,note:string)=>{void (async()=>{try{await navigator.clipboard.writeText(text);setMessage(note);}catch{setError('Could not copy; select the text and copy it by hand.');}})();};
 let createUrl='',manifestText='';try{const m=slackManifest({name:p.name,display:p.display,role:p.role,...(p.description?{description:p.description}:{})},p.origin);createUrl=m.createUrl;manifestText=JSON.stringify(m.manifest,null,2);}catch{}
 const expiredAt=connect?Date.parse(connect.expiresAt):NaN;
 const touchedPending=rows.some(r=>doorTouched(r)&&r.pending);
 const expired=Number.isFinite(expiredAt)&&expiredAt<Date.now()?' (it has expired; ask for a new one above)':'';
 return <section aria-label="Door setup" className="lares-stack"><h2 className="lares-section-title">Connect doors</h2>
 <p className="lares-muted">Paste your bot's credentials and press Connect. Saving, switching the door on, applying it to this agent and checking it all happen by themselves; at the end you confirm it is you with one tap or one message.</p>
 <SaveEndsConversations running={p.running} ends/>
 {!createUrl&&<Notice error>Set the public HTTPS address for incoming messages before creating new apps or connecting a chat door.</Notice>}
 {busy&&<Notice tone="working"><strong>{progress}</strong> Keep this page open.</Notice>}
 {/* A failed Apply's reason is the error below (and the Failed line in Status), so it is not said twice here. */}
 {!busy&&p.applyStatus&&p.applyStatus.state!=='failed'&&<RunStatus label="The agent" state={p.applyStatus.state} when={p.applyStatus.when} why={p.applyStatus.why}/>}
 {!busy&&touchedPending&&<Notice tone="needs-you"><strong>Changes are waiting to be applied.</strong> The agent restarts when you apply them.</Notice>}
 {SUPPORTED[p.role]?.map(kind=>{const row=rows.find(r=>r.kind===kind);const touched=doorTouched(row);const step=connect?.kind===kind?connect:null;return <Card key={kind}>
 <CardHeader><CardTitle role="heading" aria-level={3}>{LABEL[kind]}</CardTitle><CardDescription>{doorStateText(row)}</CardDescription></CardHeader>
 <CardContent><FieldGroup legend={<span className="sr-only">{LABEL[kind]}</span>} disabled={busy||unknown}>
 <div className="lares-stack">
 {kind==='slack'&&<><ol><li>Create the Slack app from the manifest below: pick your workspace and confirm.</li><li>Install the app into your workspace. Copy its Bot User OAuth Token (OAuth &amp; Permissions) and its Signing Secret (Basic Information).</li><li>Paste both here and press Connect.</li><li>Then send the app one direct message, <code>claim</code> followed by the code shown here. That is the only manual step.</li></ol>
  <p>{SLACK_ICON_STEP}</p>
  <details><summary>Already have this Slack app (it shows as an app, not an agent)?</summary><ol>{slackExistingAppSteps.map(t=><li key={t}>{t}</li>)}</ol></details>
  {(createUrl||manifestText)&&<div className="lares-actions">{createUrl&&<a href={createUrl} target="_blank" rel="noreferrer">Create this Slack app from its manifest</a>}{manifestText&&<Button variant="outline" type="button" onClick={()=>copy(manifestText,'Manifest copied. In Slack, choose Create new app, From a manifest, and paste it.')}>Copy manifest</Button>}</div>}
  <Field label="Bot token"><Input type="password" autoComplete="off" value={tokens.slack??''} onChange={e=>setTokens({...tokens,slack:e.target.value})}/></Field><Field label="Signing secret"><Input type="password" autoComplete="off" value={signing} onChange={e=>setSigning(e.target.value)}/></Field>
  </>}
 {kind==='telegram'&&<><ol>{telegramSteps(p.display).map(s=><li key={s.step}>{s.text}</li>)}</ol><Field label="Bot token"><Input type="password" autoComplete="off" value={tokens.telegram??''} onChange={e=>setTokens({...tokens,telegram:e.target.value})}/></Field></>}
 <div className="lares-actions">
 <Button variant="outline" type="button" disabled={!tokens[kind]||(kind==='slack'&&!signing)||(kind==='telegram'&&!createUrl)||(kind==='slack'&&!createUrl)} onClick={()=>void run(()=>connectChat(kind))}>{touched?'Replace credentials and connect':'Connect'}</Button>
 {p.owner&&!step&&row?.enabled&&!row.claimed&&!row.pending&&<Button variant="outline" type="button" onClick={()=>void run(()=>showConnectStep(kind))}>{kind==='telegram'?'Show the tap-to-connect link':'Show the one-time code'}</Button>}
 {p.owner&&testsBrief&&doorStateText(row)==='Connected'&&<Button variant="outline" type="button" disabled={asking||Boolean(brief?.view?.waiting)} onClick={()=>void askTestBrief(kind)}>{`Send a test brief to ${LABEL[kind]}`}</Button>}
 {kind==='telegram'&&row?.enabled&&!row.pending&&createUrl&&<Button variant="outline" type="button" onClick={()=>void run(async()=>{unwrap(await registerTelegram(p.name));setMessage('Telegram is set to send messages here.');})}>Register Telegram webhook</Button>}
 {touched&&<Button variant="outline" type="button" onClick={()=>void run(async()=>{const result=unwrap(await setDoorEnabled(p.name,kind,!row?.enabled));latestHash.current=result.hash;p.onDefinitionChanged?.(result.hash);if(result.messagesFollow)setFollows(messagesFollowText(result.messagesFollow));setMessage(`Door ${row?.enabled?'disabled':'enabled'} in the saved definition.${result.backup.ok?'':` ${result.backup.message??'Git backup failed; definition remains saved.'}`} Apply connection changes for this to take effect.`);})}>{row?.enabled?'Disable door':'Enable door'}</Button>}
 </div>
 {!p.owner&&row?.enabled&&!row.claimed&&!row.pending&&<p className="lares-muted">{OWNER_LAST_STEP}</p>}
 {testsBrief&&doorStateText(row)==='Connected'&&<>
  {briefRefusal?.kind===kind?<Notice error>{briefRefusal.text}</Notice>:brief?.view?.door===kind&&<Notice>{brief.view.text}</Notice>}
  {brief?.dnd&&<p className="lares-muted">Do-not-disturb is on; this test still goes out because you asked.</p>}
 </>}
 {step?.link&&<Notice tone="needs-you"><p><strong>Last step:</strong> open Telegram with this link and press Start.</p><p><Button asChild><a href={step.link} target="_blank" rel="noreferrer">Tap to connect</a></Button></p><p>This page notices by itself and finishes applying. The link works once, for 10 minutes{expired}.</p></Notice>}
 {step?.message&&<Notice tone="needs-you"><p><strong>Last step:</strong> {step.who?`open a direct message with ${step.who}`:'open a direct message with the app'} in Slack and send exactly:</p><p><code>{step.message}</code> <Button variant="outline" type="button" onClick={()=>copy(step.message!,'Copied. Paste it into the direct message with the app.')}>Copy</Button></p><p>This page notices by itself and finishes applying. The code works once, for 10 minutes{expired}.</p></Notice>}
 {kind==='slack'&&<p className="lares-muted">To use the agent in a channel, invite the app to that channel and mention it there. {p.role==='chief-of-staff'?'Once you have mentioned it in a channel, other people there can ask it too, by mentioning it, and you pay for those answers within your monthly limit. The switch Others may ask here is on by default for each channel, under Settings, Connections, Slack: switch it off and other people get no answer in that channel. Others get answers from general knowledge, the public Lares pages, public transport and outside tools set as Public lookup. You can also look up your contacts (when contacts are connected), deadlines and reminders there, read-only, and everyone in the channel can read what it finds.':'In a channel it answers only the people it answers in a direct message (usually just you); everyone else in the channel can read its answers but cannot ask it anything. Others may ask here, on the Slack connection page, is for a chief of staff and changes nothing for this agent. In a channel it answers from general knowledge and the public Lares pages.'} It is not given your mail, calendar, notes or what you asked it to remember. When you ask it for something it can only do in a direct message, it tells you to write to it there, and anything that needs your approval has to be asked for in a direct message, never in the channel. A private channel counts as a channel here too. {p.role==='chief-of-staff'?'A conversation in a channel is stored. What you say there is learned from the same way a direct message is; what other people say there is never learned from.':'A conversation in a channel is stored and learned from the same way a direct message is.'}</p>}
 </div>
 </FieldGroup></CardContent></Card>;})}
 {touchedPending&&<Button variant="outline" type="button" disabled={busy||unknown} onClick={()=>void run(()=>applyNow('Applying (restarts the agent, about a minute)…'))}>Apply connection changes (restarts agent)</Button>}
 {follows&&<Notice>{follows}</Notice>}
 {message&&<Notice tone="success">{message}</Notice>}{error&&<Notice error>{error}{unknown?' Some changes may already have taken effect. Reload and check before trying again.':''}</Notice>}
 {unknown&&<p><a href={`/settings/personality/${encodeURIComponent(p.name)}/edit`}>Reload this agent’s current state</a> before trying again.</p>}
 </section>;
}
