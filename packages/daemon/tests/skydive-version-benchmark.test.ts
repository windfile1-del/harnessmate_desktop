/** Opt-in real daemon→isolated installed plugin→MCP→native X11 benchmark.
 * No model login; a deterministic synthetic consumer verifies actual PNG pixels.
 * Requires self-authored benchmark-gui.py on an isolated authenticated Xvfb. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createDaemon } from '../src/server/app.js';
import type { AdapterSessionConfig, NormalizedAdapterEvent, TurnInput } from '../src/harnesses/types.js';
import { readPixel, color } from '../../../plugins/examples/windfile.skydive/tests/benchmark-png.mjs';
const baseline=process.env.SKYDIVE_BENCH_V10, previous=process.env.SKYDIVE_BENCH_V11, display=process.env.SKYDIVE_TEST_DISPLAY, auth=process.env.SKYDIVE_TEST_XAUTHORITY, statePath=process.env.SKYDIVE_TEST_STATE;
const enabled=!!(baseline&&previous&&display&&/^127\.0\.0\.1:\d+$/.test(display)&&auth&&statePath);
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));const round=(x:number)=>Math.round(x*10)/10;
const current=path.resolve(import.meta.dirname,'../../../plugins/examples/windfile.skydive');
type D=ReturnType<typeof createDaemon>;
type Fake={config:AdapterSessionConfig,emit?:(e:NormalizedAdapterEvent)=>void,turn?:TurnInput};
function fakeEngine(d:D){const a=d.registry.get('codex')!;const records:Fake[]=[];
  a.createSession=async config=>{const r:Fake={config};records.push(r);return{nativeSessionId:'benchmark-isolated-'+records.length,pluginMcpAvailable:!!config.pluginMcp,onEvent(fn){r.emit=fn;return()=>{r.emit=undefined;}},async sendTurn(turn){r.turn=turn;r.emit?.({type:'turn.started',turnId:turn.turnId});},async interrupt(){if(r.turn)r.emit?.({type:'turn.cancelled',turnId:r.turn.turnId});},async resolveApproval(){},async dispose(){}};};return records;
}
async function rpc(d:D,token:string,sessionId:string,method:string,params?:object){
  const p=d.app.inject({method:'POST',url:'/api/v1/plugin-tools',headers:{authorization:'Bearer '+token},payload:{jsonrpc:'2.0',id:1,method,params}});
  let done=false;void p.then(()=>{done=true},()=>{done=true});
  for(let i=0;i<200&&!done;i++){for(const a of d.sessionManager.listPendingApprovals(sessionId))if(a.kind==='mcp_tool_approval'&&a.toolName.includes('skydive_'))await d.sessionManager.resolveApproval(a.id,'allow_once','desktop','approved isolated benchmark fixture').catch(()=>{});await sleep(20);}
  const r=await p;expect(r.statusCode,r.body.slice(0,300)).toBe(200);return {result:r.json().result,bytes:Buffer.byteLength(r.body)};
}
const fixtureState=()=>JSON.parse(fs.readFileSync(statePath!,'utf8'));
async function reset(mode:string){const before=fixtureState().reset;const p=statePath!.replace(/\.json$/,'.command');fs.writeFileSync(p,'reset:'+mode);for(let i=0;i<100;i++){if(fixtureState().reset!==before&&fixtureState().mode===mode){await sleep(80);return;}await sleep(20);}throw Error('fixture reset timeout');}
it.skipIf(!enabled)('compares archived 1.0 / 1.1 and current plugin through actual installed daemon MCP with real GUI-visible results',{timeout:240000},async()=>{
 const summaries:any[]=[];
 for(const dirPath of [baseline!,previous!,current]){
  const version=JSON.parse(fs.readFileSync(path.join(dirPath,'harnessmate-plugin.json'),'utf8')).version;
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-skydive-bench-')),work=fs.mkdtempSync(path.join(os.tmpdir(),'hm-skydive-benchws-'));
  const d=createDaemon({dataDir,port:0,host:'127.0.0.1'});
  try{await d.start();const engines=fakeEngine(d),ws=await d.sessionManager.addWorkspace(work,'Safe isolated benchmark'),sid=(await d.sessionManager.createSession({workspaceId:ws.id,harnessId:'codex',permissionMode:'auto'})).id;
   const p=d.pluginManager.previewInstall({mode:'local_dir',dirPath});await d.pluginManager.installPlugin({mode:'local_dir',dirPath,trustCode:true,expectedDigest:p.digest,expectedInstalledDigest:p.installedDigest});
   for(const cap of ['tools:model','session:read','events:turn','process:spawn:python3']){const r=await d.app.inject({method:'PUT',url:'/api/v1/plugins/windfile.skydive/permissions',payload:{workspaceId:ws.id,digest:p.digest,capability:cap,granted:true}});expect(r.statusCode,r.body).toBe(200);}
   const cfg=await d.app.inject({method:'PUT',url:'/api/v1/plugins/windfile.skydive/settings',payload:{schemaVersion:1,expectedVersion:version,config:{linuxDisplay:display,linuxXauthority:auth}}});expect(cfg.statusCode,cfg.body).toBe(200);
   const ui=async(payload:object)=>{const info=d.pluginManager.listInstalled().find(x=>x.id==='windfile.skydive')!;const r=await d.app.inject({method:'POST',url:'/api/v1/plugins/windfile.skydive/ui-message',payload:{slotId:'skydive',slot:'inspector.tabs',runId:info.runId,sessionId:sid,payload}});expect(r.statusCode,r.body.slice(0,300)).toBe(200);return r.json().result;};
   await d.sessionManager.sendTurn(sid,'Safe synthetic model fixture; no provider call');const token=engines[0].config.pluginMcp!.token;
   const tools=(await rpc(d,token,sid,'tools/list')).result.tools;
   const observe=tools.find((t:any)=>t.name.includes('skydive_observe')).name,action=tools.find((t:any)=>t.name.includes('skydive_action')).name;
   const delta=tools.some((t:any)=>t.description?.startsWith('Wait briefly (1–5 seconds)'));
   for(const mode of ['static','instant','slow']){
    await reset(mode);const list=await ui({op:'list'});expect(list.ok,JSON.stringify(list)).toBe(true);const window=list.targets.find((x:any)=>x.title==='Skydive A/B Fixture');expect(window).toBeTruthy();expect((await ui({op:'start',targetId:window.id,mode:'control'})).ok).toBe(true);
    const metric={version,mode,decisionDelay:mode==='static'?40:750,toolCalls:0,bytes:0,images:0,imageBytes:0,toolMs:[] as number[],extraConfirmation:0,applied:0,elapsedMs:0};
    const call=async(name:string,args:object={})=>{await ui({op:'status'});const start=performance.now();const {result,bytes}=await rpc(d,token,sid,'tools/call',{name,arguments:args});metric.toolMs.push(round(performance.now()-start));metric.toolCalls++;metric.bytes+=bytes;const img=result.content?.find((b:any)=>b.type==='image');if(img){metric.images++;metric.imageBytes+=Buffer.from(img.data,'base64').length;}return{body:JSON.parse(result.content[0].text),img};};
    try{const begin=performance.now();let o=await call(observe);expect(o.body.ok).toBe(true);expect(o.img?.type).toBe('image');let frame=o.body.frame.id,visible=o.img;
      if(mode==='static'){for(let i=0;i<8;i++){await sleep(metric.decisionDelay);o=await call(observe,delta?{sinceFrameId:frame}:{});expect(o.body.ok,JSON.stringify(o.body)).toBe(true);if(o.img){frame=o.body.frame.id;visible=o.img;}else expect(o.body.unchanged&&o.body.frameId===frame).toBe(true);expect(readPixel(visible)).toBe(color(0));}}
      else{for(let i=1;i<=3;i++){await sleep(metric.decisionDelay);const result=await call(action,{actionId:`${mode}-${i}`,frameId:frame,kind:'click',x:145,y:52});expect(result.body.receipt?.state,JSON.stringify(result.body)).toBe('applied');metric.applied++;
        if(result.img){visible=result.img;frame=result.body.frame.id;}else{o=await call(observe);expect(o.img).toBeTruthy();visible=o.img;frame=o.body.frame.id;}
        let checks=0;while(readPixel(visible)!==color(i)&&checks++<4){metric.extraConfirmation++;await sleep(metric.decisionDelay);o=await call(observe);expect(o.body.ok).toBe(true);expect(o.img).toBeTruthy();visible=o.img;frame=o.body.frame.id;}
        expect(readPixel(visible)).toBe(color(i));}}
      metric.elapsedMs=round(performance.now()-begin);const actual=fixtureState();expect(actual.clicks).toBe(metric.applied);expect(actual.otherInput).toBe(0);const status=await ui({op:'status'});summaries.push({...metric,broker:status.metrics??null});console.log('SKYDIVE_HM_VERSION_BENCH',JSON.stringify({...metric,broker:status.metrics??null}));
    }finally{expect((await ui({op:'stop'})).ok).toBe(true);}
   }
  }finally{await d.stop().catch(()=>{});fs.rmSync(dataDir,{recursive:true,force:true});fs.rmSync(work,{recursive:true,force:true});}
 }
 expect(summaries.length).toBe(9);console.log('SKYDIVE_HM_VERSION_BENCH_COMPLETE',JSON.stringify(summaries));
});
