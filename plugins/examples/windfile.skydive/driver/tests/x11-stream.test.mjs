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
const probe=async(x,y,hex,mode)=>JSON.parse((await exec('python3',[probeFile,String(x),String(y),...(hex?[hex]:[]),...(mode?[mode]:[])],{env:process.env})).stdout);
const ctx={runtime:{async spawnCli({command,args}) {
  assert.equal(command,'python3');const p=spawn(command,args,{env:process.env,stdio:['pipe','pipe','pipe']});
  const exited=new Promise(resolve=>p.once('exit',(code,signal)=>resolve({code,signal})));
  p.stdout.setEncoding('utf8');p.stderr.setEncoding('utf8');
  return {onStdout(fn){p.stdout.on('data',fn);},onStderr(fn){p.stderr.on('data',fn);},onExit(fn){p.on('exit',(code,signal)=>fn({code,signal}));},
    wait(){return exited;},async closeStdin(){p.stdin.end();},async kill(sig){p.kill(sig);},
    writeStdin(s){return new Promise((resolve,reject)=>p.stdin.write(s,e=>e?reject(e):resolve()));}};
}}};
const d=createDriver({ctx,workspaceId:'stream-test'});const faults=[];const unsubscribe=d.onStreamFault(code=>faults.push(code));
const pct=(arr,p)=>[...arr].sort((a,b)=>a-b)[Math.min(arr.length-1,Math.ceil(arr.length*p)-1)];
try{
 let windows=await d.listWindows(),win=windows.find(t=>t.title==='Skydive Safe Fixture');assert(win?.foreground);
 let f=await d.capture(win,{includeTiles:true,markModel:true});assert.equal(f.tiles.hashes.length,Math.ceil(f.width/32)*Math.ceil(f.height/32));
 const green=await d.guide(win,{kind:'point',x:145,y:52,text:'Click fixture',ttlMs:10000});assert.equal(green.ok,true,JSON.stringify(green));
 const screen=await probe(f.bounds.x+145,f.bounds.y+52);assert.equal(screen.pixel,'0x24efd3');console.log('Overlay visible on actual desktop:',screen);
 const clean=await d.capture(win,{includeTiles:true});
 if(clean.tiles.frameHash!==f.tiles.frameHash){
   const regions=clean.tiles.hashes.flatMap((h,i)=>h===f.tiles.hashes[i]?[]:[{x:i%f.tiles.columns*32,y:Math.floor(i/f.tiles.columns)*32}]);
   console.log('OVERLAY pixel mismatch tiles',JSON.stringify(regions));
 }
 assert.equal(clean.tiles.frameHash,f.tiles.frameHash,'overlay must not contaminate captured pixels');
 // Physical X11 hit-testing/click passes through the actual overlay to our fixture.
 const hit=await probe(f.bounds.x+145,f.bounds.y+52,win.id.split(':')[1]);assert.equal(hit.clicked,true);await pause(150);assert.equal((await state()).clicks,1);
 assert.equal((await d.clearGuide(win)).ok,true);assert.notEqual((await probe(f.bounds.x+145,f.bounds.y+52)).pixel,'0x24efd3');
 f=await d.capture(win);assert.equal((await d.guide(win,{kind:'rect',x:100,y:40,width:100,height:40,text:'TTL marker',ttlMs:600})).ok,true);assert.equal((await probe(f.bounds.x+100,f.bounds.y+40)).pixel,'0x24efd3');await pause(850);assert.notEqual((await probe(f.bounds.x+100,f.bounds.y+40)).pixel,'0x24efd3');
 f=await d.capture(win);assert.equal((await d.guide(win,{kind:'point',x:145,y:52,ttlMs:10000})).ok,true);
 await writeFile(command,'focus-other');await pause(420);assert.notEqual((await probe(f.bounds.x+145,f.bounds.y+52)).pixel,'0x24efd3');
 await writeFile(command,'focus-main');await pause(210);
 console.log('PASS real click-through, capture exclusion, clear, TTL and focus-drift clear while idle');
 // Larger 1280x720 fixture tests actual sustained video-region acquisition.
 await writeFile(command,'video-size');await pause(220);
 f=await d.capture(win,{includeTiles:true});assert.equal(f.width,1280);assert.equal(f.height,720);
 const before=f;
 await writeFile(command,'pixel-toggle');await pause(200);
 const after=await d.capture(win,{includeTiles:true});
 const changedTiles=after.tiles.hashes.filter((h,i)=>h!==before.tiles.hashes[i]).length;
 assert(changedTiles>0&&changedTiles<after.tiles.hashes.length/8);console.log('PIXEL change tiles',changedTiles,'/',after.tiles.hashes.length);
 // Start continuous native sampling, make the fixture visibly animate, then
 // deliberately do not call capture() for 2.4 s.
 await writeFile(command,'animate');await pause(120);
 const initial=await d.startStream(win,{fps:8});const first=initial.stream.sequence;const start=performance.now();
 await pause(2400);
 const pushed=d.latestStreamFrame(win);assert(pushed?.contextOnly);assert(pushed.stream.sequence>first);
 const st=(await d.streamStatus(win)).stream;const seconds=(performance.now()-start)/1000;
 console.log('stream snapshot',st,'fixture animation',await state());assert(st.active&&st.captured-first>=8,JSON.stringify(st));assert(st.dropped>=4&&st.changed>=4,JSON.stringify(st));
 const rate=(st.captured-first)/seconds;
 console.log('NATIVE idle acquisition',JSON.stringify({window:'1280x720',seconds:Number(seconds.toFixed(2)),captured:st.captured-first,actualFps:Number(rate.toFixed(2)),targetFps:st.targetFps,changed:st.changed,dropped:st.dropped,pushSequence:pushed.stream.sequence,pushAgeMs:pushed.stream.ageMs}));
 const lat=[],ages=[],captureMs=[],seqs=new Set(),enc=[];
 for(let i=0;i<12;i++){
   const t=performance.now();const latest=await d.capture(win,{preferStream:true,includeTiles:i%4===0});lat.push(performance.now()-t);ages.push(latest.stream.ageMs);captureMs.push(latest.stream.captureMs);enc.push(latest.stream.encodeMs);seqs.add(latest.stream.sequence);assert(latest.stream.ageMs<=500);await pause(45);
 }
 console.log('LATEST read latency',JSON.stringify({samples:lat.length,distinctFrames:seqs.size,p50Ms:Number(pct(lat,.5).toFixed(2)),p95Ms:Number(pct(lat,.95).toFixed(2)),maxAgeMs:Math.max(...ages),nativeCaptureP50Ms:pct(captureMs,.5),encodeP50Ms:pct(enc,.5)}));
 await writeFile(command,'freeze');await pause(350);
 const model=await d.capture(win,{preferStream:true,markModel:true,includeTiles:true});
 const pre=await d.capture(win,{preferStream:false,verifyPreviousPointer:true,includeTiles:true});
 assert.equal(pre.tiles.frameHash,model.tiles.frameHash,'consistent raw preflight source');
 // Cached observer performs current pointer/focus check without a fresh capture.
 const guarded=await d.capture(win,{preferStream:true,markModel:true,verifyPreviousPointer:true,includeTiles:true});
 assert(guarded.stream.sequence>0);
 const newPointer=[guarded.bounds.x+guarded.width-30,guarded.bounds.y+guarded.height-30];
 const moved=await probe(newPointer[0],newPointer[1],win.id.split(':')[1],'move');assert.deepEqual(moved.pointer,newPointer);assert.equal(moved.clicked,false);assert.equal(moved.hit,'0x'+win.id.split(':')[1]);await pause(200);
 try{await d.capture(win,{preferStream:true,markModel:true,verifyPreviousPointer:true});assert.fail('cached pointer guard accepted user movement');}
 catch(e){assert.match(e.message,/TAKEOVER_INPUT|STALE_OR_USER_INPUT|STREAM_CAPTURE_FAILED/);}
 console.log('PASS cached model observation checks live pointer, user movement blocks');
 // Start explicit new stream for the focus-drift test after the user movement.
 await d.stopStream(win);await d.startStream(win,{fps:8});await d.capture(win,{preferStream:true,markModel:true});
 await writeFile(command,'resize');await pause(420);
 const resized=(await d.streamStatus(win)).stream;assert.equal(resized.active,false);assert.match(resized.error,/GEOMETRY_CHANGED|STALE_FRAME/);assert.equal(d.latestStreamFrame(win),null);assert(faults.some(x=>/GEOMETRY_CHANGED|STALE_FRAME/.test(x)));await assert.rejects(()=>d.capture(win,{preferStream:false}),/GEOMETRY_CHANGED|STALE_FRAME/);
 console.log('PASS stream geometry change stops acquisition and discards context frame');
 await d.stopStream(win);await d.startStream(win,{fps:8});await d.capture(win,{preferStream:true,markModel:true});
 // Focus drift must stop native stream and drop asynchronous latest data.
 await writeFile(command,'focus-other');await pause(400);assert.equal(d.latestStreamFrame(win),null);
 const stopped=(await d.streamStatus(win)).stream;assert.equal(stopped.active,false);assert.match(stopped.error,/TAKEOVER_FOCUS|TARGET_OCCLUDED/);assert(faults.some(x=>/TAKEOVER_FOCUS|TARGET_OCCLUDED/.test(x)));
 await assert.rejects(()=>d.capture(win,{preferStream:true}),/TAKEOVER_FOCUS|TARGET_OCCLUDED/);
 assert.equal((await d.stopStream(win)).ok,true);
 console.log('PASS stream focus drift stops native sampling and clears cache');
 await writeFile(command,'focus-main');await pause(220);
 await assert.rejects(()=>d.capture(win,{preferStream:false}),/TAKEOVER_FOCUS|TARGET_OCCLUDED/);
 await assert.rejects(()=>d.execute(win,{kind:'click',x:20,y:20}),/TAKEOVER_FOCUS|TARGET_OCCLUDED/);
 await d.startStream(win,{fps:8});f=await d.capture(win);assert.equal((await d.guide(win,{kind:'point',x:145,y:52,ttlMs:10000})).ok,true);
 const at={x:f.bounds.x+145,y:f.bounds.y+52};
 // Active native capture deliberately hides the overlay during its read.
 // A root probe can land inside that interval. Verify the real marker
 // is visible at least once before stop, rather than depending on phase.
 let sawGuide=false;
 const until=Date.now()+3000;
 do{if((await probe(at.x,at.y)).pixel==='0x24efd3'){sawGuide=true;break;}await pause(30);}while(Date.now()<until);
 assert.equal(sawGuide,true,'real active-stream overlay not observed outside capture intervals');
 assert.equal((await d.stop()).ok,true);assert.notEqual((await probe(at.x,at.y)).pixel,'0x24efd3');console.log('PASS graceful stop removes actual native overlay');
}catch(e){console.error(e);throw e;}finally{unsubscribe();await d.dispose();}
