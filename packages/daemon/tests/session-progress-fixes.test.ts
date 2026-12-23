import { it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ApprovalRequest } from '@harnessmate/protocol';
import { EditGrants } from '../src/plugins/requests-default/edit-grants.js';
import { readTaskLog, tailLog, logPaths } from '../src/plugins/legacy-compat/task-log.js';
import { nonzeroExit, workspacePath } from '../src/core/tool-outcome.js';
import { requireAgyProfileLogin,runAgyCommand } from '../src/harnesses/agy-commands.js';
import { extractLastHandoffReceiptFromEvents } from '../src/core/context-compiler.js';
import { registerPanel } from '../src/plugins/interaction/provider.js';

const dirs:string[]=[];
function temporary(){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-session-progress-'));
  dirs.push(dir);return dir;
}
afterEach(()=>{for(const dir of dirs.splice(0))fs.rmSync(dir,{recursive:true,force:true});});

it('tails only internal files, preserving split UTF-8, UTF-16 and truncated logs',async()=>{
  const cwd=temporary();
  const file=path.join(cwd,'one two.log');
  expect(logPaths('p -LogPath "'+file+'" 2>> errors.txt | Tee-Object -FilePath out.log')).toEqual([file,'errors.txt','out.log']);
  const first=Buffer.from('第一行');
  fs.writeFileSync(file,first.subarray(0,7));
  const chunk=await tailLog(cwd,file);
  expect(chunk?.text).toBe('第一');
  fs.appendFileSync(file,first.subarray(7));
  const next=await tailLog(cwd,file,chunk?.cursor);
  expect(next?.text).toBe('行');
  fs.writeFileSync(file,'\ufeff测试','utf16le');
  expect(await tailLog(cwd,file,next?.cursor)).toMatchObject({reset:true,text:'测试'});
  const other=temporary();
  fs.writeFileSync(path.join(other,'one.log'),'unrelated');
  expect(await tailLog(cwd,path.join(other,'one.log'))).toBeUndefined();
  fs.symlinkSync(other,path.join(cwd,'link'),'junction');
  expect(await tailLog(cwd,'link/one.log')).toBeUndefined();
  const tasks=path.join(other,'brain','abc','.system_generated','tasks');
  fs.mkdirSync(tasks,{recursive:true});
  for(const n of [1,2])fs.writeFileSync(path.join(tasks,'task-'+n+'.log'),String(n));
  const opts={cwd,command:'script',startedAt:Date.now(),agy:{appDataPath:other,nativeSessionId:'abc'}};
  expect(await readTaskLog(opts)).toBeUndefined();
  expect(await readTaskLog({...opts,command:'task-2.log'})).toMatchObject({source:'agy',text:'2'});
});

it('persists a grant only for the chosen session and rechecks paths on each edit',()=>{
  const root=temporary(),cwd=temporary(),other=temporary();
  const kv=new Map();
  const store={getPluginStorageValue:(s:string)=>kv.get(s),setPluginStorageValue:(s:string,_id:string,_k:string,v:unknown)=>kv.set(s,v)};
  new EditGrants(store as never,'owner').change('s',cwd,root,false);
  const grants=new EditGrants(store as never,'owner');
  const edit={sessionId:'s',toolName:'edit_file',toolKind:'file_edit',input:{path:path.join(root,'one.ts')}} as ApprovalRequest;
  expect(grants.covers(edit)).toBe(true);
  expect(grants.covers({...edit,sessionId:'s2'})).toBe(false);
  expect(grants.covers({...edit,toolKind:'shell'})).toBe(false);
  expect(grants.covers({...edit,input:{path:path.join(root,'.env')}})).toBe(false);
  fs.symlinkSync(other,path.join(root,'redirect'),'junction');
  expect(grants.covers({...edit,input:{path:path.join(root,'redirect','test.ts')}})).toBe(false);
  grants.change('s',cwd,root,true);
  expect(grants.covers(edit)).toBe(false);
});

it('blocks missing isolated personal login before auxiliary CLI invocation',async()=>{
  const ctx={authMethod:'oauth-personal',isolationMode:'profile_isolated',hasLocalTokenFile:vi.fn(()=>false)} as const;
  expect(()=>requireAgyProfileLogin(ctx as never)).toThrow('尚未登录');
  await expect(runAgyCommand('unused.exe',{} as never,'/compact',null,new AbortController().signal,{launchContext:ctx as never})).rejects.toThrow('尚未登录');
  expect(()=>requireAgyProfileLogin({...ctx,isolationMode:'official_default'} as never)).not.toThrow();
});

it('honors explicit shell exits and ignores cancelled handoff receipts',()=>{
  expect(nonzeroExit({},'Command exited with code 1.')).toBe(true);
  expect(nonzeroExit({exitCode:0},'')).toBe(false);
  expect(nonzeroExit({},'{"exit_code":-1}')).toBe(true);
  expect(nonzeroExit({},'{"output":"Command exited with code 1.","exit_code":1}')).toBe(true);
  expect(nonzeroExit({},'{"output":"hello","exit_code":1}')).toBe(true);
  expect(nonzeroExit({},'{"output":"Command exited with code 1.","exit_code":0}')).toBe(false);
  expect(nonzeroExit({},'Command exited with code 0.\nexit_code: 1')).toBe(true);
  expect(workspacePath('/D:/test/name.ts','D:\\test')).toBe('name.ts');
  const receipt=(id:string)=>({turnId:id,type:'handoff.snapshot_delivered',payload:{snapshotId:id,sectionHashes:{ledger:'h'},targetHarnessId:'target',nativeSessionId:'thread'}});
  const result=extractLastHandoffReceiptFromEvents([receipt('old'),receipt('bad'),{type:'turn.cancelled',turnId:'bad',payload:{}}],'target','thread');
  expect(result?.snapshotId).toBe('old');
});

it('delivers a web batch once, rejects unsafe navigation up front and stops after revocation',async()=>{
  let cleanup=()=>{};
  const services=new Map();
  registerPanel({provide:(k:string,v:unknown)=>services.set(k,v),effect:(fn:()=>()=>void)=>{cleanup=fn();}} as never);
  const ui=services.get('interaction.web.v1');
  const tools=services.get('session.interaction.internal');
  const {token}=ui.connect('s');
  const {generation}=tools.describe('s');
  const run=(steps:object[])=>tools.execute('s',generation,{action:'batch',steps,afterSnapshot:true},()=>true);
  const click={action:'click',x:10,y:20};
  await expect(run([click,{action:'navigate',url:'file:///example'}])).rejects.toThrow();
  const result=run([click,{action:'text',text:'test'},{action:'key',key:'Enter'}]);
  const next=ui.poll(token);
  expect(next.action.steps).toHaveLength(3);
  expect(ui.poll(token).action).toBeUndefined();
  ui.report(token,next.id,{text:'done'});
  await expect(result).resolves.toMatchObject({text:'done'});
  const pending=run([click]);
  ui.disconnect(token);
  await expect(pending).rejects.toThrow();
  cleanup();
});
