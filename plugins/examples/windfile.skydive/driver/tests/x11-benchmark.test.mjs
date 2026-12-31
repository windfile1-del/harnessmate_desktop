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
const exec=promisify(execFile);
const probeFile=fileURLToPath(new URL('./x11-overlay-probe.py',import.meta.url));
const probe=async(x,y,hex)=>JSON.parse((await exec('python3',[probeFile,String(x),String(y),...(hex?[hex]:[])],{env:process.env})).stdout);
const ctx={runtime:{async spawnCli({command,args}) {
  assert.equal(command,'python3');const p=spawn(command,args,{env:process.env,stdio:['pipe','pipe','pipe']});
  const exited=new Promise(resolve=>p.once('exit',(code,signal)=>resolve({code,signal})));
  p.stdout.setEncoding('utf8');p.stderr.setEncoding('utf8');
  return {onStdout(fn){p.stdout.on('data',fn);},onStderr(fn){p.stderr.on('data',fn);},onExit(fn){p.on('exit',(code,signal)=>fn({code,signal}));},
    wait(){return exited;},async closeStdin(){p.stdin.end();},async kill(sig){p.kill(sig);},
    writeStdin(s){return new Promise((resolve,reject)=>p.stdin.write(s,e=>e?reject(e):resolve()));}};
}}};
const d=createDriver({ctx,workspaceId:'stream-test'});
const pct=(arr,p)=>[...arr].sort((a,b)=>a-b)[Math.min(arr.length-1,Math.ceil(arr.length*p)-1)];
try{
 const startWindow=(await d.listWindows()).find(t=>t.title==='Skydive Safe Fixture');assert(startWindow?.foreground);
 await writeFile(command,'video-size');await pause(250);await writeFile(command,'animate');await pause(300);
 const fixed=await d.capture(startWindow,{markModel:true});assert.equal(fixed.width,1280);assert.equal(fixed.height,720);
 const measurements={fresh:[],cached:[]};
 async function sample(kind,count) {
   for(let i=0;i<count;i++){
     const begin=performance.now();
     const f=await d.capture(startWindow,{preferStream:kind==='cached',markModel:true,verifyPreviousPointer:true,includeTiles:false});
     const pullMs=performance.now()-begin;
     assert.equal(f.width,1280);assert.equal(f.height,720);assert.equal(f.targetId,startWindow.id);assert.equal(f.stream.delivery,kind);
     measurements[kind].push({pullMs:Number(pullMs.toFixed(2)),ageMs:f.stream.ageMs,captureMs:f.stream.captureMs,encodeMs:f.stream.encodeMs,encodeReused:f.stream.encodeReused,encodedBytes:Buffer.from(f.dataUrl.split(',')[1],'base64').length,mime:f.dataUrl.slice(5,f.dataUrl.indexOf(';')),hash:f.tiles.frameHash,sequence:f.stream.sequence});
     await pause(80);
   }
 }
 // ABBA schedule on the same continuously changing scene/target/pixel dimensions.
 await sample('fresh',10);
 await d.startStream(startWindow,{fps:8});await pause(250);
 await sample('cached',20);
 const streamState=(await d.streamStatus(startWindow)).stream;
 const context=d.latestStreamFrame(startWindow);
 assert(context?.contextOnly&&context.width===1280&&context.height===720&&context.targetId===startWindow.id&&context.tiles.algorithm==='sha256-rgb-tiles-v1');
 assert(context.stream.capturedAt<=Date.now()&&context.stream.ageMs<=1500);
 await d.stopStream(startWindow);assert.equal(d.latestStreamFrame(startWindow),null);
 await sample('fresh',10);
 console.log('A/B both paths re-check model pointer; fresh preflight mode remains separate');
 function metric(a,k){const v=a.map(x=>x[k]);return {p50:Number(pct(v,.5).toFixed(2)),p95:Number(pct(v,.95).toFixed(2)),max:Number(Math.max(...v).toFixed(2))}}
 for(const kind of ['fresh','cached']){
   const a=measurements[kind];assert.equal(a.length,20);assert(a.every(x=>x.mime==='image/png'));
   console.log('A/B SAMPLE',JSON.stringify({kind,n:a.length,window:'1280x720',pullMs:metric(a,'pullMs'),actualAgeMs:metric(a,'ageMs'),nativeCaptureMs:metric(a,'captureMs'),encodingMs:metric(a,'encodeMs'),encodedBytes:metric(a,'encodedBytes'),encodingReuse:a.filter(x=>x.encodeReused).length,distinctPixelHashes:new Set(a.map(x=>x.hash)).size,distinctStreamSequences:new Set(a.map(x=>x.sequence)).size,mime:a[0].mime}));
 }
 console.log('A/B STREAM',JSON.stringify({captured:streamState.captured,dropped:streamState.dropped,changed:streamState.changed,targetFps:streamState.targetFps,contextSequence:context.stream.sequence,contextAgeMs:context.stream.ageMs}));
 console.log('A/B RAW',JSON.stringify(measurements));
} finally {assert.equal((await d.stop()).ok,true);}
