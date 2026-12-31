/** Run exact archived plugin versions against one real, self-authored X11 GUI.
 * Tool handlers/driver/broker are actual version code. The driver is invoked
 * with managed-runtime-shaped local fixture, and model deliberation is simulated.
 * Never uses real model credentials, application content, or real desktop. */
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { readPixel, color } from './benchmark-png.mjs';
import assert from 'node:assert/strict';
const [statePath,...versions]=process.argv.slice(2);assert(statePath&&versions.length>=2,'state and plugin directories required');
assert(/^127\.0\.0\.1:\d+$/.test(process.env.DISPLAY||'') && process.env.XAUTHORITY,'isolated authenticated loopback Xvfb required');
const command=statePath.replace(/\.json$/,'.command'), state=async()=>JSON.parse(await readFile(statePath,'utf8'));
const wait=ms=>new Promise(r=>setTimeout(r,ms));const ms=n=>Math.round(n*10)/10;
const sid='fixture-session', meta={sessionId:sid,workspaceId:'fixture-workspace'};
const load=async dir=>{const p=resolve(dir);return {dir:p,version:JSON.parse(await readFile(resolve(p,'harnessmate-plugin.json'),'utf8')).version,
 ...(await import(pathToFileURL(resolve(p,'driver/index.mjs')).href)),...(await import(pathToFileURL(resolve(p,'broker.mjs')).href)),...(await import(pathToFileURL(resolve(p,'tools.mjs')).href))};};
const builds=await Promise.all(versions.map(load));
const image=result=>result?.content?.find(x=>x.type==='image');const body=result=>JSON.parse(typeof result==='string'?result:result.content[0].text);
async function reset(mode){const before=await state();await writeFile(command,'reset:'+mode);for(let i=0;i<100;i++){const after=await state();if(after.reset!==before.reset&&after.mode===mode){await wait(80);return;}await wait(20);}throw Error('fixture reset timeout');}
const summary=[];
async function run(build,mode,decisionDelay,actions=6){
 await reset(mode);const metrics={version:build.version,mode,decisionDelay,toolCalls:0,modelImages:0,modelImageBytes:0,nativeBytes:0,nativeRequests:0,toolMs:[],modelDeliberationMs:0,staleRejects:0,visualConfirmExtraCalls:0,successfulActions:0};
 const ctx={runtime:{async spawnCli({command,args}){assert.equal(command,'python3');const p=spawn(command,args,{env:process.env,stdio:['pipe','pipe','pipe']});p.stdout.setEncoding('utf8');p.stderr.setEncoding('utf8');const done=new Promise(r=>p.once('exit',(code,signal)=>r({code,signal})));
 return {onStdout(fn){p.stdout.on('data',chunk=>{metrics.nativeBytes+=Buffer.byteLength(chunk);fn(chunk);});},onStderr(fn){p.stderr.on('data',fn);},onExit(fn){p.on('exit',(code,signal)=>fn({code,signal}));},wait:()=>done,closeStdin:async()=>p.stdin.end(),kill:async sig=>p.kill(sig),writeStdin(s){metrics.nativeRequests++;return new Promise((r,j)=>p.stdin.write(s,e=>e?j(e):r()));}};}}};
 const broker=build.createBroker({driverFactory:async()=>build.createDriver({ctx,workspaceId:meta.workspaceId}),resolveSession:async()=>meta});
 const tools=new Map();const dispose=build.registerTools({api:{has:n=>n==='tools.model.content.v1'},tools:{register:t=>{tools.set(t.name,t);return()=>tools.delete(t.name);}}},broker);
 async function call(name,args={}){broker.uiStatus(sid);const began=performance.now();const r=await tools.get('skydive_'+name).handler(args,meta);metrics.toolMs.push(ms(performance.now()-began));metrics.toolCalls++;const img=image(r);if(img){metrics.modelImages++;metrics.modelImageBytes+=Buffer.from(img.data,'base64').length;}return {body:body(r),img};}
 async function think(){if(!decisionDelay)return;const s=performance.now();await wait(decisionDelay);metrics.modelDeliberationMs+=performance.now()-s;}
 try{const listed=await broker.list(sid);assert(listed.ok);const target=listed.targets.find(x=>x.title==='Skydive A/B Fixture');assert(target);assert((await broker.start(sid,{targetId:target.id,mode:'control'})).ok);
 const start=performance.now();let o=await call('observe');assert(o.body.ok&&o.img);const observationStart=performance.now();let frame=o.body.frame.id, visible=o.img;
 if(mode==='inspection'){throw Error('unexpected mode');}
 if(mode==='static'){
   for(let i=0;i<12;i++){await think();o=await call('observe',tools.has('skydive_wait_for_change')?{sinceFrameId:frame}:{});assert(o.body.ok);if(o.img){visible=o.img;frame=o.body.frame.id;}else assert(o.body.unchanged&&o.body.frameId===frame);assert.equal(readPixel(visible),color(0));}
 }else{
   for(let i=1;i<=actions;i++){
     await think();const r=await call('action',{actionId:`${mode}-${i}`,frameId:frame,kind:'click',x:145,y:52});
     if(!r.body.ok){if(r.body.error?.code==='STALE_FRAME'){metrics.staleRejects++;if(r.img&&r.body.frame){frame=r.body.frame.id;visible=r.img;}else{o=await call('observe');assert(o.body.ok&&o.img);frame=o.body.frame.id;visible=o.img;}if(mode==='animated')continue;}throw Error('unexpected action failure '+JSON.stringify(r.body));}
     assert.equal(r.body.receipt.state,'applied');metrics.successfulActions++;
     if(r.img){frame=r.body.frame.id;visible=r.img;}else{o=await call('observe');assert(o.body.ok&&o.img);frame=o.body.frame.id;visible=o.img;}
     if(mode==='animated')continue;
     let check=readPixel(visible);let count=0;
     // A simple correct synthetic consumer will not click again until actual
     // image pixels confirm the previous state. Model wait uses same fixed delay.
     while(check!==color(i)&&count++<5){metrics.visualConfirmExtraCalls++;await think();o=await call('observe');assert(o.body.ok&&o.img);frame=o.body.frame.id;visible=o.img;check=readPixel(visible);}
     assert.equal(check,color(i),'actual visible pixels did not confirm input');
   }
 }
 metrics.totalMs=ms(performance.now()-start);metrics.firstObservationMs=ms(observationStart-start);metrics.toolTotalMs=ms(metrics.toolMs.reduce((a,b)=>a+b,0));metrics.modelDeliberationMs=ms(metrics.modelDeliberationMs);
 const s=await state();metrics.fixtureClicks=s.clicks;metrics.foreignInputs=s.otherInput;assert.equal(s.otherInput,0);assert.equal(s.clicks,metrics.successfulActions);if(mode==='instant'||mode==='slow')assert.equal(s.clicks,actions);
 summary.push(metrics);console.log('VERSION_BENCH',JSON.stringify(metrics));
 }finally{dispose();await broker.dispose();}
}
// Same display and tasks, alternating order to reduce fixed warm-up bias. Full
// baseline/new plugin packages loaded byte-for-byte, no replacement of test code.
const modelDelay=Number(process.env.BENCH_MODEL_DELAY_MS||200);assert(Number.isFinite(modelDelay)&&modelDelay>=0&&modelDelay<=1500);
const scenarios=(process.env.BENCH_SCENARIOS||'static,instant,slow,animated').split(',');
const repeats=process.env.BENCH_REPEATS==='1'?1:2;const steps=Math.max(1,Math.min(8,Number(process.env.BENCH_STEPS||5)));
for(const scenario of scenarios){assert(['static','instant','slow','animated'].includes(scenario));
  for(const b of builds)await run(b,scenario,scenario==='static'?40:modelDelay,scenario==='animated'?4:steps);
  if(repeats===2&&scenario!=='animated')for(const b of [...builds].reverse())await run(b,scenario,scenario==='static'?40:modelDelay,steps);
}
console.log('VERSION_BENCH_COMPLETE',JSON.stringify(summary));
