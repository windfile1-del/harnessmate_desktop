import { spawn } from 'node:child_process';
import { readFile,writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { createDriver } from '../index.mjs';
const statePath=process.argv[2],command=statePath.replace(/\.json$/,'.command');
const ctx={runtime:{async spawnCli({command,args}) {
  assert.equal(command,'python3');const p=spawn(command,args,{env:process.env,stdio:['pipe','pipe','pipe']});
  const exited=new Promise(resolve=>p.once('exit',(code,signal)=>resolve({code,signal})));
  p.stdout.setEncoding('utf8');p.stderr.setEncoding('utf8');
  return {onStdout(fn){p.stdout.on('data',fn);},onStderr(fn){p.stderr.on('data',fn);},onExit(fn){p.on('exit',(code,signal)=>fn({code,signal}));},
    wait(){return exited;},async closeStdin(){p.stdin.end();},async kill(sig){p.kill(sig);},
    writeStdin(s){return new Promise((resolve,reject)=>p.stdin.write(s,e=>e?reject(e):resolve()));}};
}}};
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const state=async()=>JSON.parse(await readFile(statePath,'utf8'));
const list=createDriver({ctx,workspaceId:'test'});const targets=await list.listWindows();
console.log('targets',targets);
const win=targets.find(t=>t.title==='Skydive Safe Fixture'),other=targets.find(t=>t.title==='Skydive Other Fixture');assert(win&&other);assert.equal(win.foreground,true);
assert.equal((await list.dispose()).ok,true);
const d=createDriver({ctx,workspaceId:'test'});
const capture=async(options)=>{const f=await d.capture(win,options);assert.equal(f.targetId,win.id);assert.equal(f.width,f.bounds.width);assert.equal(f.height,f.bounds.height);assert.equal(Buffer.from(f.dataUrl.split(',')[1],'base64').subarray(0,8).toString('hex'),'89504e470d0a1a0a');return f;};
try{
  let f=await capture();console.log('frame',f.width,f.height,f.dataUrl.length);
  await assert.rejects(()=>d.execute(other,{kind:'click',x:1,y:1}),/TARGET_CHANGED/);
  await assert.rejects(()=>d.execute(win,{kind:'click',x:9999,y:1}),/OUT_OF_BOUNDS/);
  let result=await d.execute(win,{kind:'click',x:145,y:52,expectedBounds:f.bounds});assert.equal(result.ok,true);await pause(150);assert.equal((await state()).clicks,1);
  await capture();await d.execute(win,{kind:'click',x:180,y:125});
  await capture();await d.execute(win,{kind:'type',text:'Skydive 246!',});await pause(150);assert.equal((await state()).text,'Skydive 246!');
  await capture();await d.execute(win,{kind:'key',key:'backspace'});await pause(100);assert.equal((await state()).text,'Skydive 246');
  await capture();await d.execute(win,{kind:'scroll',x:150,y:235,dx:0,dy:-2});await pause(100);assert((await state()).scrolled>=2);
  await capture();await d.execute(win,{kind:'drag',x:150,y:235,endX:220,endY:245,button:'left'});await pause(100);assert((await state()).dragged>=1);
  f=await capture({markModel:true});await writeFile(command,'pointer-move');await pause(250);await capture();await assert.rejects(()=>capture({verifyPreviousPointer:true}),/TAKEOVER_INPUT/);assert.equal((await state()).clicks,1);
  f=await capture();await writeFile(command,'resize');await pause(200);await assert.rejects(()=>d.execute(win,{kind:'click',x:145,y:52,expectedBounds:f.bounds}),/STALE_FRAME/);assert.equal((await state()).clicks,1);
  await capture();await writeFile(command,'focus-other');await pause(200);await assert.rejects(()=>d.execute(win,{kind:'click',x:145,y:52}),/TAKEOVER_FOCUS/);assert.equal((await state()).otherInput,0);
  assert.equal((await d.stop()).ok,true);await assert.rejects(()=>d.capture(win),/STOPPED/);
  console.log('PASS real fixture:',await state());
  // Revoking while a bounded action is in flight must confirm helper exit.
  await writeFile(command,'focus-main');await pause(200);
  const busyDriver=createDriver({ctx,workspaceId:'test'});
  try {
    let bf=await busyDriver.capture(win);await busyDriver.execute(win,{kind:'click',x:180,y:125,expectedBounds:bf.bounds});
    await busyDriver.capture(win);
    const action=busyDriver.execute(win,{kind:'type',text:'A'.repeat(1000)}).catch(e=>({error:e.message}));
    await pause(2);assert.equal((await busyDriver.stop()).ok,true);
    await action;await pause(200);const text=(await state()).text;await pause(150);assert.equal((await state()).text,text);
    assert.equal((await state()).otherInput,0);await assert.rejects(()=>busyDriver.capture(win),/STOPPED/);
    console.log('PASS in-flight stop: helper exited, fixture text stable, unrelated window untouched');
  }finally{await busyDriver.dispose();}
}finally{await d.dispose();}
