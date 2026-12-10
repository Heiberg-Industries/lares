import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

// python3, bash, age and tar run in every test, so the 5 s default is too short on a loaded runner.
vi.setConfig({testTimeout:30_000});

const roots:string[]=[];
afterEach(()=>roots.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true})));
function fixture(encrypted:boolean){
 const root=mkdtempSync(join(tmpdir(),'lares-backup-'));roots.push(root);
 execFileSync('python3',[resolve('ops/maintenance-custody.py'),'prepare-fresh',root,'172.30.0.0/24','--confirm-fresh','--test-owner'],{env:{...process.env,LARES_MAINTENANCE_TESTING:'1'},stdio:'pipe'});
 for(const p of ['bin','etc/agent-box','etc/lares/secrets','etc/lares/operator','opt/agent-box','opt/lares','srv/lares/agents/example','srv/lares/retired','srv/lares/backup','srv/lares/egress','srv/lares/secrets','srv/taste','var/backups','var/lib/lares/budget-native','var/lib/docker/volumes/fixture_workflow/_data'])mkdirSync(join(root,p),{recursive:true});
 writeFileSync(join(root,'etc/lares/operator/database-password'),'fixture-operator-password-value-0001',{mode:0o600});
 writeFileSync(join(root,'opt/agent-box/.env'),'OLD_TEST_SECRET=old-secret');
 writeFileSync(join(root,'opt/lares/compose.yaml'),'services: {}\n');
 writeFileSync(join(root,'srv/lares/compose.lares-agents.yaml'),'services: {}\n');
 writeFileSync(join(root,'etc/lares/keeper.json'),'{"privateConfig":"test-only"}');
 writeFileSync(join(root,'etc/lares/secrets/key'),'NEW_TEST_SECRET');
 writeFileSync(join(root,'srv/lares/secrets/example-telegram-token'),'AGENT_TOKEN_SECRET');
 writeFileSync(join(root,'var/lib/lares/budget-native/snapshot.json'),'NATIVE_CUSTODY_SECRET');
 writeFileSync(join(root,'srv/lares/agents/example/agent.json'),'{"name":"example"}');
 const key=join(root,'identity');
 execFileSync('age-keygen',['-o',key],{stdio:'pipe'});
 const recipient=execFileSync('age-keygen',['-y',key],{encoding:'utf8'}).trim();
 const envFile=join(root,'backup.env');
 writeFileSync(envFile,`RESTIC_PASSWORD_FILE=/dev/null\nSTORAGEBOX_SSH_KEY=/dev/null\nSTORAGEBOX_USER=test\nSTORAGEBOX_HOST=example.invalid\nRESTIC_REPO_PATH=test\nAWS_ACCESS_KEY_ID=TESTACCESSKEY\nAWS_SECRET_ACCESS_KEY=TESTSECRETKEY\nLARES_WORKFLOW_VOLUMES=fixture_workflow\n${encrypted?`AGE_SECRETS_RECIPIENT=${recipient}\n`:''}`);
 writeFileSync(join(root,'bin/docker'),`#!/usr/bin/env python3
import sys,os
a=sys.argv
if 'config' in a and '--format' in a:
 print('{"services":{"db":{"image":"postgres:16"}}}')
elif 'volume' in a:
 if os.environ.get('MISSING_WORKFLOW'): sys.exit(1)
 print(os.environ['FIXTURE_ROOT']+'/var/lib/docker/volumes/fixture_workflow/_data')
elif 'psql' in a:
 print('fixture_db')
 if "datname<>'postgres'" not in ' '.join(a): print('postgres')
elif 'pg_dump' in a: print('x'*2048)
elif 'pg_dumpall' in a: print('-- fixture roles')
`,{mode:0o755});
 writeFileSync(join(root,'bin/stat'),`#!/usr/bin/env python3
import os,sys
if '-c' in sys.argv:
 print(os.stat(sys.argv[-1]).st_size if sys.argv[sys.argv.index('-c')+1]=='%s' else '0:600')
 sys.exit(0)
print(os.stat(sys.argv[-1]).st_size)
`,{mode:0o755});
 writeFileSync(join(root,'bin/restic'),`#!/usr/bin/env python3
import json,os,pathlib,shutil,sys
r=pathlib.Path(os.environ['FIXTURE_ROOT'])
(r/'restic-args.json').write_text(json.dumps(sys.argv[1:]))
(r/'restic-credential-shapes.json').write_text(json.dumps([bool(os.environ.get('AWS_ACCESS_KEY_ID')),bool(os.environ.get('AWS_SECRET_ACCESS_KEY'))]))
shutil.copytree(r/'var/backups/pg',r/'captured-dumps')
`,{mode:0o755});
 // Relocate only filesystem roots into this disposable fixture. The actual dump,
 // path selection, encryption pipeline, restic invocation and failure gates run.
 let script=readFileSync(resolve('ops/backup.sh'),'utf8');
 writeFileSync(join(root,'engine-run.sh'),readFileSync(resolve('ops/engine-run.sh')));
 for(const prefix of ['/etc/','/opt/','/srv/','/var/backups/','/var/lib/docker/'])script=script.replaceAll(prefix,root+prefix);
 script=script.replace('tar -C / -cf -',`tar -C '${root}' -cf -`);
 const file=join(root,'backup.sh');writeFileSync(file,script);
 execFileSync('cp',[resolve('ops/maintenance-custody.py'),join(root,'maintenance-custody.py')]);
 return {root,key,file,env:{...process.env,PATH:join(root,'bin')+':'+process.env.PATH,AGENT_BOX_BACKUP_ENV:envFile,FIXTURE_ROOT:root,LARES_OPERATOR_PASSWORD_FILE:join(root,'etc/lares/operator/database-password'),LARES_MAINTENANCE_TESTING:'1',LARES_MAINTENANCE_TEST_PREFIX:root}};
}
it('backs up Lares definitions and encrypts new keeper configuration/secrets with the existing escrow key',()=>{
 const f=fixture(true);execFileSync('bash',[f.file],{env:f.env,stdio:'pipe'});
 const args=JSON.parse(readFileSync(join(f.root,'restic-args.json'),'utf8'));
 expect(args).toContain(join(f.root,'srv/lares'));expect(args).not.toContain(join(f.root,'etc/lares'));
 expect(args).toContain('--exclude');expect(args).toContain('/var/lib/lares/budget-native');
 expect(args).toContain(join(f.root,'var/lib/docker/volumes/fixture_workflow/_data'));
 const encrypted=join(f.root,'captured-dumps/secrets/agent-box-secrets.tar.age');
 expect(readFileSync(encrypted).includes(Buffer.from('NEW_TEST_SECRET'))).toBe(false);
 const archive=execFileSync('age',['-d','-i',f.key,encrypted]);
 const entries=execFileSync('tar',['-tf','-'],{input:archive,encoding:'utf8'});
 expect(entries).toContain('etc/lares/keeper.json');expect(entries).toContain('etc/lares/secrets/key');expect(entries).toContain('opt/agent-box/.env');
 expect(entries).not.toContain('var/lib/lares/budget-native/snapshot.json');
 expect(entries.split('\n').some((entry:string)=>entry.includes('lares-maintenance'))).toBe(false);
 expect(execFileSync('tar',['-xOf','-','etc/lares/secrets/key'],{input:archive,encoding:'utf8'})).toBe('NEW_TEST_SECRET');
});
it('says backups are not set up, in plain words, when no backup settings file exists',()=>{
 const f=fixture(true);const env:Record<string,string|undefined>={...f.env};delete env.AGENT_BOX_BACKUP_ENV;
 const result=spawnSync('bash',[f.file],{env,encoding:'utf8'});
 expect(result.status).toBe(78);
 expect(result.stderr).toContain('backups are not set up on this server yet');
 expect(result.stderr).toContain('sudo lares backups');
 expect(result.stderr).not.toMatch(/No such file or directory/);
 expect(()=>readFileSync(join(f.root,'restic-args.json'))).toThrow();
});
it('refuses an incomplete backup when a required workflow file volume is unavailable',()=>{
 const f=fixture(true);const result=spawnSync('bash',[f.file],{env:{...f.env,MISSING_WORKFLOW:'1'},encoding:'utf8'});
 expect(result.status).not.toBe(0);expect(()=>readFileSync(join(f.root,'restic-args.json'))).toThrow();
});
it('fails before recording a snapshot if Lares exists without encrypted-secret escrow',()=>{
 const f=fixture(false);const result=spawnSync('bash',[f.file],{env:f.env,encoding:'utf8'});
 expect(result.status).not.toBe(0);expect(result.stderr).toContain('secrets encryption is not configured');
 expect(()=>readFileSync(join(f.root,'restic-args.json'))).toThrow();
});
// Without RESTIC_REPOSITORY, backup.sh must keep talking to restic exactly
// as it always has — that form is a real, deployed consumer, not a
// fallback to delete later.
it('keeps the rclone form when RESTIC_REPOSITORY is not set',()=>{
 const f=fixture(true);execFileSync('bash',[f.file],{env:f.env,stdio:'pipe'});
 const args=JSON.parse(readFileSync(join(f.root,'restic-args.json'),'utf8'));
 expect(args).toContain('-o');expect(args.some((a:string)=>a.startsWith('rclone.program='))).toBe(true);
 expect(args).toContain('-r');expect(args).toContain('rclone:test');
});
// When RESTIC_REPOSITORY is set, restic is pointed at it directly (any
// repository restic supports: sftp:, s3:, a local path) and the rclone-over-SSH form
// disappears entirely — no '-o'/'rclone.program' at all.
it('uses RESTIC_REPOSITORY directly and drops the rclone option when it is set',()=>{
 const f=fixture(true);
 execFileSync('bash',[f.file],{env:{...f.env,RESTIC_REPOSITORY:'s3:https://key:secret@example.invalid/bucket'},stdio:'pipe'});
 const args=JSON.parse(readFileSync(join(f.root,'restic-args.json'),'utf8'));
 expect(args).toContain('-r');expect(args).toContain('s3:https://key:secret@example.invalid/bucket');
 expect(args).not.toContain('-o');
 expect(args.some((a:string)=>String(a).includes('rclone.program'))).toBe(false);
});
it('backs up only portable current-layout stores and an encrypted configuration bundle',()=>{
 const f=fixture(true);
 execFileSync('bash',[f.file],{env:{...f.env,LARES_CURRENT_LAYOUT:'1'},stdio:'pipe'});
 const args=JSON.parse(readFileSync(join(f.root,'restic-args.json'),'utf8'));
 for(const path of ['srv/lares/agents','srv/lares/retired','srv/taste'])
   expect(args).toContain(join(f.root,path));
 for(const path of ['srv/lares','srv/lares/secrets','etc/lares','opt/agent-box','var/lib/lares-maintenance'])
   expect(args).not.toContain(join(f.root,path));
 expect(JSON.parse(readFileSync(join(f.root,'restic-credential-shapes.json'),'utf8'))).toEqual([true,true]);
 const encrypted=join(f.root,'captured-dumps/secrets/agent-box-secrets.tar.age');
 expect(readFileSync(join(f.root,'captured-dumps/postgres.dump')).length).toBeGreaterThan(1024);
 const archive=execFileSync('age',['-d','-i',f.key,encrypted]);
 const entries=execFileSync('tar',['-tf','-'],{input:archive,encoding:'utf8'});
 expect(entries).toContain('etc/lares/secrets/key');
 expect(entries).not.toContain('var/lib/lares/budget-native/snapshot.json');
 expect(entries).not.toContain('opt/agent-box/.env');
});
it('classifies the installation folder and backs it up when it exists',()=>{
 const f=fixture(true);mkdirSync(join(f.root,'srv/lares/installation'));
 writeFileSync(join(f.root,'srv/lares/installation/calendar.json'),'{}');
 execFileSync('bash',[f.file],{env:{...f.env,LARES_CURRENT_LAYOUT:'1'},stdio:'pipe'});
 const args=JSON.parse(readFileSync(join(f.root,'restic-args.json'),'utf8'));
 expect(args).toContain(join(f.root,'srv/lares/installation'));
});
it('does not refuse the folder of live sockets a fresh install creates, and does not back it up',()=>{
 const f=fixture(true);mkdirSync(join(f.root,'srv/lares/run'));
 const result=spawnSync('bash',[f.file],{env:{...f.env,LARES_CURRENT_LAYOUT:'1'},encoding:'utf8'});
 expect(result.stderr).not.toContain('unclassified Lares store');
 expect(readFileSync(join(f.root,'restic-args.json'),'utf8')).not.toContain('lares/run');
});
it('refuses an unclassified current-layout store before taking a snapshot',()=>{
 const f=fixture(true);mkdirSync(join(f.root,'srv/lares/new-store'));
 const result=spawnSync('bash',[f.file],{env:{...f.env,LARES_CURRENT_LAYOUT:'1'},encoding:'utf8'});
 expect(result.status).not.toBe(0);
 expect(result.stderr).toContain('unclassified Lares store');
 expect(()=>readFileSync(join(f.root,'restic-args.json'),'utf8')).toThrow();
});
it('refuses a nested plaintext key in a current-layout portable store',()=>{
 const f=fixture(true);
 writeFileSync(join(f.root,'srv/lares/agents/example/gateway-key'),'test-only-secret');
 const result=spawnSync('bash',[f.file],{env:{...f.env,LARES_CURRENT_LAYOUT:'1'},encoding:'utf8'});
 expect(result.status).not.toBe(0);
 expect(result.stderr).toContain('portable store contains a secret path');
 expect(()=>readFileSync(join(f.root,'restic-args.json'),'utf8')).toThrow();
});
it('puts the agent token folder in the encrypted bundle only, never in a plain restic path',()=>{
 const f=fixture(true);
 execFileSync('bash',[f.file],{env:{...f.env,LARES_CURRENT_LAYOUT:'1'},stdio:'pipe'});
 const args=JSON.parse(readFileSync(join(f.root,'restic-args.json'),'utf8')) as string[];
 // No restic source path is the token folder, a parent of it, or inside it.
 const tokens=join(f.root,'srv/lares/secrets');
 for(const a of args.filter(a=>a.startsWith('/'))){
   expect(a).not.toBe(tokens);
   expect(tokens.startsWith(a.replace(/\/$/,'')+'/')).toBe(false);
   expect(a.startsWith(tokens+'/')).toBe(false);
 }
 // What restic is handed (the dump folder) holds the token only as ciphertext.
 const captured=join(f.root,'captured-dumps');
 const listing=execFileSync('find',[captured,'-type','f'],{encoding:'utf8'});
 for(const file of listing.trim().split('\n'))
   expect(readFileSync(file).includes(Buffer.from('AGENT_TOKEN_SECRET'))).toBe(false);
 const archive=execFileSync('age',['-d','-i',f.key,join(captured,'secrets/agent-box-secrets.tar.age')]);
 const entries=execFileSync('tar',['-tf','-'],{input:archive,encoding:'utf8'});
 expect(entries).toContain('srv/lares/secrets/example-telegram-token');
 expect(execFileSync('tar',['-xOf','-','srv/lares/secrets/example-telegram-token'],{input:archive,encoding:'utf8'})).toBe('AGENT_TOKEN_SECRET');
});
it('leaves the older-layout bundle without the token folder',()=>{
 const f=fixture(true);
 execFileSync('bash',[f.file],{env:f.env,stdio:'pipe'});
 const archive=execFileSync('age',['-d','-i',f.key,join(f.root,'captured-dumps/secrets/agent-box-secrets.tar.age')]);
 const entries=execFileSync('tar',['-tf','-'],{input:archive,encoding:'utf8'});
 expect(entries).not.toContain('srv/lares/secrets');
});
