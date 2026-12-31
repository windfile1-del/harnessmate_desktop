import { spawn,execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { readFile,writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createDriver } from '../index.mjs';
const statePath=process.argv[2],command=statePath.replace(/\.json$/,'.command');
const state=async()=>JSON.parse(await readFile(statePath,'utf8'));
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function clicks(expected){
  const until=Date.now()+8000;
  do{const a=await state();if(a.clicks===expected)return a;if(a.clicks>expected)throw Error('Unexpected duplicate input');await pause(40);}while(Date.now()<until);
  throw Error('Fixture click not observed: '+expected);
}
async function send(c){
  const seq=(await state()).commandSeq??0;await writeFile(command,c);
  const until=Date.now()+10000;
  do{
    const a=await state();
    if(a.commandSeq>seq&&a.lastCommand===c)return a;
    await pause(40);
  }while(Date.now()<until);
  throw Error('Fixture command did not acknowledge '+c);
}
const exec=promisify(execFile),probeFile=fileURLToPath(new URL('./x11-overlay-probe.py',import.meta.url));
const probe=async(x,y,hex,mode)=>JSON.parse((await exec('python3',[probeFile,String(x),String(y),hex,mode],{env:process.env})).stdout);
let lastReplyBytes=0,rx='';
const ctx={runtime:{async spawnCli({command,args}) {
  assert.equal(command,'python3');
  const p=spawn(command,args,{env:process.env,stdio:['pipe','pipe','pipe']});
  const exited=new Promise(resolve=>p.once('exit',(code,signal)=>resolve({code,signal})));
  p.stdout.setEncoding('utf8');p.stderr.setEncoding('utf8');
  return {onStdout(fn){p.stdout.on('data',chunk=>{
    rx+=chunk;
    for(let i;(i=rx.indexOf('\n'))>=0;){
      const line=rx.slice(0,i);rx=rx.slice(i+1);
      // Track actual native replies, not unsolicited context push bytes.
      if(line.startsWith('{"id":')) lastReplyBytes=Buffer.byteLength(line)+1;
    }
    fn(chunk);
  });},onStderr(fn){p.stderr.on('data',fn);},onExit(fn){p.on('exit',(code,signal)=>fn({code,signal}));},
    wait(){return exited;},async closeStdin(){p.stdin.end();},async kill(sig){p.kill(sig);},
    writeStdin(s){return new Promise((resolve,reject)=>p.stdin.write(s,e=>e?reject(e):resolve()));}};
}}};
const d=createDriver({ctx,workspaceId:'conditional-test'});const faults=[];
d.onStreamFault(e=>faults.push(e));
const percentile=(arr,p)=>[...arr].sort((a,b)=>a-b)[Math.min(arr.length-1,Math.ceil(arr.length*p)-1)];
const metric=(arr,k)=>({p50:+percentile(arr.map(x=>x[k]),.5).toFixed(2),p95:+percentile(arr.map(x=>x[k]),.95).toFixed(2),max:+Math.max(...arr.map(x=>x[k])).toFixed(2)});
const act=(f,action)=>d.conditionalExecute(win,{expectedFrameHash:f.tiles.frameHash,expectedBounds:f.bounds,action});
let win;
try{
 win=(await d.listWindows()).find(t=>t.title==='Skydive Safe Fixture');assert(win?.foreground);
 assert.equal((await send('video-size')).width,1280);
 assert.equal((await send('busy-image')).textureReady,true);
 const anchor=await d.capture(win,{markModel:true,includeTiles:true});
 assert.equal(anchor.width,1280);assert.equal(anchor.height,720);
 assert(anchor.dataUrl.length>800000, 'fixture must actually be high-entropy: '+anchor.dataUrl.length);
 await d.startStream(win,{fps:8,pushContextFrames:false});await pause(350);
 const model=await d.capture(win,{preferStream:true,markModel:true,includeTiles:true,verifyPreviousPointer:true});
 assert.equal(model.tiles.frameHash,anchor.tiles.frameHash);
 const opts={preferStream:true,markModel:true,verifyPreviousPointer:true,includeTiles:true};
 let m=await d.capture(win,{...opts,knownFrameHash:model.tiles.frameHash});
 assert.equal(m.unchanged,true);assert.equal(m.dataUrl,undefined);assert.equal(m.tiles.hashes,undefined);
 assert.equal(m.stream.encodingSkipped,true);assert.equal(m.stream.encodeMs,0);
 assert.equal(m.tiles.frameHash,model.tiles.frameHash);
 await assert.rejects(()=>d.execute(win,{kind:'click',x:145,y:52}),/OBSERVE_FIRST/); // cached metadata never permits legacy write
 await assert.rejects(()=>d.capture(win,{...opts,knownFrameHash:'not-a-hash'}),/INVALID_FRAME_HASH/);
 let known=model.tiles.frameHash;
 const observations={full:[],conditional:[],freshFull:[],freshConditional:[]};const staleSamples=[];
 async function obsSample(kind,count) {
   const cond=kind.toLowerCase().includes('conditional'),fresh=kind.startsWith('fresh');
   let attempts=0;
   for(let i=0;i<count;){
     if(++attempts>count+10)throw Error('Too many stale sample rejections for '+kind);
     const t=performance.now();
     let f;
     try {f=await d.capture(win,{...opts,preferStream:!fresh,...(cond?{knownFrameHash:known}:{})});}
     catch(e){if(!/DRIVER_STREAM_STALE/.test(e.message))throw e;staleSamples.push({kind,ms:performance.now()-t});await pause(170);continue;}
     const ms=performance.now()-t;
     assert.equal(f.tiles.frameHash,known);assert.equal(f.stream.delivery,fresh?'fresh':'cached');
     if(cond){assert.equal(f.unchanged,true);assert.equal(f.dataUrl,undefined);assert.equal(f.tiles.hashes,undefined);}
     else{assert(f.dataUrl.length>800000);assert.equal(f.tiles.hashes.length,920);}
     observations[kind].push({ms,wireBytes:lastReplyBytes,ageMs:f.stream.ageMs,encodeMs:f.stream.encodeMs});i++;
     await pause(80);
   }
 }
 // Same dimensions/complexity and same guards, interleaved ABBA order.
 await obsSample('full',10);await obsSample('conditional',20);await obsSample('full',10);
 await obsSample('freshFull',6);await obsSample('freshConditional',12);await obsSample('freshFull',6);
 for(const [kind,arr] of Object.entries(observations))
   console.log('COND A/B',JSON.stringify({kind,n:arr.length,pullMs:metric(arr,'ms'),wireBytes:metric(arr,'wireBytes'),ageMs:metric(arr,'ageMs'),encodeMs:metric(arr,'encodeMs')}));
 console.log('COND RAW',JSON.stringify(observations));console.log('COND STALE REJECTS',JSON.stringify(staleSamples));
 // Pixel changed while a previous observation is held: one native atomic
 // command must reject with an actual new frame / no input. No replay.
 const older=await d.capture(win,{...opts});
 await send('pixel-toggle');await pause(300);
 const before=(await state()).clicks;
 const changed=await act(older,{kind:'click',x:145,y:52});
 assert.equal(changed.ok,false);assert.equal(changed.notStarted,true);assert.equal(changed.stale,true);
 assert.notEqual(changed.frame.tiles.frameHash,older.tiles.frameHash);assert(changed.frame.dataUrl.length>800000);
 assert.equal(changed.frame.tiles.hashes.length,920);assert.equal((await state()).clicks,before);
 await assert.rejects(()=>d.execute(win,{kind:'click',x:145,y:52}),/OBSERVE_FIRST/);
 const retry=await act(changed.frame,{kind:'click',x:145,y:52});
 assert.equal(retry.ok,true);assert.equal(retry.method,'x11-xtest');await pause(150);
 await clicks(before+1);
 await assert.rejects(()=>act(changed.frame,{kind:'click',x:145,y:52}),/OBSERVE_FIRST/);
 console.log('PASS stale atomic returns real same-acquisition replan frame; no input until explicit replan then exactly one actual click');
 // Compare former fresh full preflight + execute vs atomic. Each starts from
 // actual marked model image; both recheck current pointer/focus/geometry.
 const actions={legacy:[],atomic:[]};
 async function samples(kind,count){
   for(let i=0;i<count;i++){
     const f=await d.capture(win,{preferStream:false,markModel:true,includeTiles:true});
     const before=(await state()).clicks,action={kind:'click',x:145,y:52},t=performance.now();
     let result,bytes=0;
     if(kind==='legacy'){
       const pre=await d.capture(win,{verifyPreviousPointer:true,preferStream:false,includeTiles:true});
       bytes+=lastReplyBytes;assert.equal(pre.tiles.frameHash,f.tiles.frameHash);
       result=await d.execute(win,action);bytes+=lastReplyBytes;
     } else {result=await act(f,action);bytes=lastReplyBytes;}
     assert.equal(result.ok,true,JSON.stringify(result));
     actions[kind].push({ms:performance.now()-t,wireBytes:bytes});
     await pause(125);
     assert.equal((await clicks(before+1)).otherInput,0);
   }
 }
 await samples('legacy',6);await samples('atomic',12);await samples('legacy',6);
 for(const [kind,a] of Object.entries(actions))
   console.log('ACT A/B',JSON.stringify({kind,n:a.length,preflightAndDispatchMs:metric(a,'ms'),wireBytes:metric(a,'wireBytes')}));
 console.log('ACT RAW',JSON.stringify(actions));
 // Conditional observation of differing raw hash must return a full image.
 const current=await d.capture(win,{preferStream:false,markModel:true});
 await send('pixel-toggle');await pause(300);
 const diff=await d.capture(win,{...opts,knownFrameHash:current.tiles.frameHash});
 assert.notEqual(diff.tiles.frameHash,current.tiles.frameHash);
 assert(diff.dataUrl.length>800000);assert.equal(diff.tiles.hashes.length,920);
 // Real pointer movement, even with unchanged pixels, blocks both guarded
 // cached conditional capture and native atomic action; no fixture input.
 const b=diff.bounds;
 await probe(b.x+b.width-25,b.y+b.height-25,win.id.split(':')[1],'move');await pause(220);
 const count=(await state()).clicks;
 try{
   const denied=await act(diff,{kind:'click',x:145,y:52});
   assert.equal(denied.ok,false);assert.equal(denied.notStarted,true);assert.match(denied.error,/TAKEOVER_INPUT/);
 }catch(e){assert.match(e.message,/TAKEOVER_INPUT/);} // native sampling may already have latched the real takeover fault

 assert.equal((await state()).clicks,count);
 await d.stopStream(win);await d.startStream(win,{fps:8});
 await d.capture(win,{preferStream:true,markModel:true});
 await probe(b.x+b.width-50,b.y+b.height-50,win.id.split(':')[1],'move');await pause(220);
 await assert.rejects(()=>d.capture(win,{...opts,knownFrameHash:diff.tiles.frameHash}),/TAKEOVER_INPUT/);
 await d.stopStream(win);await d.startStream(win,{fps:8});
 const normalStop=await d.capture(win,{preferStream:true,markModel:true});
 await d.stopStream(win);
 await assert.rejects(()=>act(normalStop,{kind:'click',x:145,y:52}),/OBSERVE_FIRST/);
 const rawStart=(await d.startStream(win,{fps:8,pushContextFrames:false})).stream;
 assert.equal(rawStart.pushContextFrames,false);
 await pause(1600);
 const rawEnd=(await d.streamStatus(win)).stream;
 assert(rawEnd.captured-rawStart.captured>=5);
 assert.equal(d.latestStreamFrame(win),null);
 console.log('PASS no unsolicited images, raw autonomous frames and faults still active',JSON.stringify({n:rawEnd.captured-rawStart.captured,targetFps:rawEnd.targetFps}));
 const stale=await d.capture(win,{preferStream:true,markModel:true});
 await send('focus-other');await pause(400);
 await send('focus-main');await pause(250);
 await assert.rejects(()=>act(stale,{kind:'click',x:145,y:52}),/TAKEOVER_FOCUS|TARGET_OCCLUDED/);
 await assert.rejects(()=>d.capture(win,{preferStream:false,knownFrameHash:stale.tiles.frameHash}),/TAKEOVER_FOCUS|TARGET_OCCLUDED/);
 assert.equal((await state()).clicks,count);assert(faults.length>0);
 console.log('PASS actual human pointer, persistent focus drift, no unintended click/input',JSON.stringify(await state()));
} finally {assert.equal((await d.stop()).ok,true);}
