/** Run only with HM_SKYDIVE_WINDOWS_TEST=1 in an authorized, interactive Windows
 * test desktop. This moves the real keyboard and mouse inside two self-created
 * fixture windows. It never uses a pre-existing application or account. */
import { spawn } from 'node:child_process';
import { readFile,writeFile,mkdtemp,rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createDriver } from '../index.mjs';
if(process.platform!=='win32'||process.env.HM_SKYDIVE_WINDOWS_TEST!=='1')throw Error('Explicit isolated Windows acceptance required: HM_SKYDIVE_WINDOWS_TEST=1');
const t=await mkdtemp(path.join(tmpdir(),'hm-skydive-win-fixture-'));
const statePath=path.join(t,'fixture.json'),command=path.join(t,'fixture.command');
const compiler=path.join(process.env.SystemRoot||'C:\\Windows','Microsoft.NET','Framework64','v4.0.30319','csc.exe');
const fixtureExe=path.join(t,'SkydiveWinFixture.exe');
await new Promise((resolve,reject)=>{
  const c=spawn(compiler,['/nologo','/target:winexe','/codepage:65001','/out:'+fixtureExe,
   '/r:System.dll','/r:System.Core.dll','/r:System.Drawing.dll','/r:System.Windows.Forms.dll','/r:System.Web.Extensions.dll',
   fileURLToPath(new URL('./WinFixture.cs',import.meta.url))],{stdio:'inherit',windowsHide:true});
  c.on('error',reject);c.on('close',code=>code===0?resolve():reject(Error('Fixture compiler failed: '+code)));
});
const fixture=spawn(fixtureExe,[statePath],{stdio:['ignore','ignore','inherit'],windowsHide:false});
const fixtureExited=new Promise(resolve=>fixture.once('close',resolve));
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const state=async()=>JSON.parse(await readFile(statePath,'utf8'));
const ctx={runtime:{async spawnCli({command,args}) {
  assert.equal(command,'powershell.exe');
  const p=spawn(command,args,{env:process.env,stdio:['pipe','pipe','pipe'],windowsHide:true});
  const exited=new Promise(resolve=>p.once('close',(code,signal)=>resolve({code,signal})));
  p.stdout.setEncoding('utf8');p.stderr.setEncoding('utf8');
  return {onStdout(fn){p.stdout.on('data',fn);},onStderr(fn){p.stderr.on('data',fn);},onExit(fn){p.on('close',(code,signal)=>fn({code,signal}));},
    wait(){return exited;},async closeStdin(){p.stdin.end();},async kill(sig){p.kill(sig);},
    writeStdin(s){return new Promise((res,rej)=>p.stdin.write(s,e=>e?rej(e):res()));}};
}}};
const d=createDriver({ctx,workspaceId:'windows-fixture'});
const eventually=async(fn,ms=5000)=>{const end=Date.now()+ms;do{try{const a=await fn();if(a)return a;}catch{}await pause(150);}while(Date.now()<end);throw Error('Fixture timed out');};
try{
  await eventually(()=>state(),25000);
  console.log('If necessary focus the newly launched “Skydive Safe Fixture”, then do not touch the pointer until the checks finish.');
  const windows=await eventually(async()=>{const w=await d.listWindows();return w.some(x=>x.title==='Skydive Safe Fixture'&&x.foreground)?w:null;},20000);
  const win=windows.find(x=>x.title==='Skydive Safe Fixture'),other=windows.find(x=>x.title==='Skydive Other Fixture');
  assert(win&&other);
  const cap=async(ops)=>{const f=await d.capture(win,ops);assert.equal(f.targetId,win.id);assert.equal(f.width,f.bounds.width);assert(/^data:image\/(png|jpeg);base64,/.test(f.dataUrl));return f;};
  const point=(f,p)=>({x:p[0]-f.bounds.x,y:p[1]-f.bounds.y});
  let frame=await cap({includeTiles:true,markModel:true});assert(frame.tiles.hashes.length===frame.tiles.columns*frame.tiles.rows);
  // Real native stream fixture check: independent samples while the caller waits.
  await writeFile(command,'animate');await pause(250);const began=await d.startStream(win,{fps:8});await pause(1800);
  const live=(await d.streamStatus(win)).stream;assert(live.active&&live.captured>began.stream.captured&&live.changed>1);
  const contextual=d.latestStreamFrame(win);assert(contextual?.contextOnly&&contextual.targetId===win.id);
  await writeFile(command,'freeze');await pause(400);
  const model=await d.capture(win,{preferStream:true,includeTiles:true,markModel:true});
  const pre=await d.capture(win,{preferStream:false,includeTiles:true,verifyPreviousPointer:true});
  assert.equal(model.tiles.frameHash,pre.tiles.frameHash);
  console.log('Windows native stream stats',live);
  const conditional=await d.capture(win,{preferStream:true,markModel:true,verifyPreviousPointer:true,knownFrameHash:model.tiles.frameHash,includeTiles:true});
  assert.equal(conditional.unchanged,true);assert.equal(conditional.dataUrl,undefined);assert.equal(conditional.stream.encodingSkipped,true);
  assert.equal(conditional.tiles.hashes,undefined);
  const initial=await state();await writeFile(command,'pixel-toggle');
  await eventually(async()=>(await state()).visualTick!==initial.visualTick);
  const atomic=(f)=>d.conditionalExecute(win,{expectedBounds:f.bounds,expectedFrameHash:f.tiles.frameHash,action:{kind:'click',...point(f,initial.button)}});
  const stale=await atomic(model);
  assert.equal(stale.notStarted,true);assert.equal(stale.stale,true);assert.equal(stale.ok,false);
  assert.notEqual(stale.frame.tiles.frameHash,model.tiles.frameHash);assert.equal((await state()).clicks,initial.clicks);
  assert.equal((await atomic(stale.frame)).ok,true);
  await eventually(async()=>(await state()).clicks===initial.clicks+1);
  assert.equal((await d.stopStream(win)).ok,true);
  const rawStart=(await d.startStream(win,{fps:8,pushContextFrames:false})).stream;assert.equal(rawStart.pushContextFrames,false);
  await pause(1200);const rawEnd=(await d.streamStatus(win)).stream;assert(rawEnd.captured>rawStart.captured);assert.equal(d.latestStreamFrame(win),null);
  const rawModel=await d.capture(win,{preferStream:true,markModel:true});assert.equal((await d.stopStream(win)).ok,true);
  await assert.rejects(()=>atomic(rawModel),/OBSERVE_FIRST/);
  const baseClicks=(await state()).clicks;
  frame=await cap({includeTiles:true});const p=(await state()).button;
  assert.equal((await d.guide(win,{kind:'point',...point(frame,p),text:'fixture',ttlMs:10000})).ok,true);
  const noOverlay=await cap({includeTiles:true});assert.equal(frame.tiles.frameHash,noOverlay.tiles.frameHash);
  await writeFile(command,'probe-guide:'+p[0]+':'+p[1]+':click');await pause(450);
  const guideState=await state();assert(guideState.guideVisible&&guideState.guideClickThrough&&guideState.guideForegroundSafe);
  await eventually(async()=>(await state()).clicks===baseClicks+1);
  assert.equal((await d.clearGuide(win)).ok,true);
  await writeFile(command,'probe-guide:'+p[0]+':'+p[1]+':noclick');await pause(300);assert.equal((await state()).guideVisible,false);
  frame=await cap();
  await assert.rejects(()=>d.execute(other,{kind:'click',x:1,y:1}),/TARGET_CHANGED/);
  await assert.rejects(()=>d.execute(win,{kind:'click',x:99999,y:1}),/OUT_OF_BOUNDS/);
  await d.execute(win,{kind:'click',...point(frame,(await state()).button)});
  await eventually(async()=>(await state()).clicks===baseClicks+2);
  frame=await cap();await d.execute(win,{kind:'click',...point(frame,(await state()).entry)});
  await cap();await d.execute(win,{kind:'type',text:'Skydive 中文🙂 246!'});
  await eventually(async()=>(await state()).text==='Skydive 中文🙂 246!');
  await cap();await d.execute(win,{kind:'key',key:'backspace'});
  await eventually(async()=>(await state()).text==='Skydive 中文🙂 246');
  frame=await cap({markModel:true});await writeFile(command,'pointer-move');await pause(500);
  await cap();await assert.rejects(()=>cap({verifyPreviousPointer:true}),/TAKEOVER_INPUT/);
  frame=await cap();await writeFile(command,'resize');await pause(500);
  await assert.rejects(async()=>d.execute(win,{kind:'click',...point(frame,(await state()).button),expectedBounds:frame.bounds}),/STALE_FRAME/);
  await cap();await writeFile(command,'focus-other');await pause(500);
  await assert.rejects(()=>d.execute(win,{kind:'click',x:20,y:20}),/TAKEOVER_FOCUS/);
  assert.equal((await state()).otherInput,0);
  assert.equal((await d.stop()).ok,true);await assert.rejects(()=>d.capture(win),/STOPPED/);
  console.log('PASS Windows real fixture:',await state());
}finally{
  await d.dispose();await writeFile(command,'quit').catch(()=>{});
  let timeout;await Promise.race([fixtureExited,new Promise(r=>{timeout=setTimeout(r,3000);})]);clearTimeout(timeout);
  if(fixture.exitCode===null)fixture.kill();
  await fixtureExited.catch(()=>{});
  await rm(t,{recursive:true,force:true});
}
