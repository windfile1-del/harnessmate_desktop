import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { expect, it } from 'vitest';
import { createDaemon } from '../src/server/app.js';
import type { AdapterSessionConfig, NormalizedAdapterEvent, TurnInput } from '../src/harnesses/types.js';

const pluginId='windfile.skydive';
const packageDir=path.resolve(import.meta.dirname,'../../../plugins/examples/windfile.skydive');
const safeDisplay=process.env.SKYDIVE_TEST_DISPLAY;
const authPath=process.env.SKYDIVE_TEST_XAUTHORITY;
const statePath=process.env.SKYDIVE_TEST_STATE;
const physicalFixture=!!(safeDisplay && /^127\.0\.0\.1:\d+$/.test(safeDisplay) && authPath && statePath);
const sleep=(n:number)=>new Promise(r=>setTimeout(r,n));
type D=ReturnType<typeof createDaemon>;
async function install(d:D,dir:string){
  const p=d.pluginManager.previewInstall({mode:'local_dir',dirPath:dir});
  await d.pluginManager.installPlugin({mode:'local_dir',dirPath:dir,trustCode:true,expectedDigest:p.digest,expectedInstalledDigest:p.installedDigest});
  return p;
}
async function grant(d:D,id:string,digest:string,workspaceId:string,capability:string,granted=true){
  const r=await d.app.inject({method:'PUT',url:'/api/v1/plugins/'+id+'/permissions',payload:{workspaceId,digest,capability,granted}});
  expect(r.statusCode,r.body).toBe(200);
}
type Fake={config:AdapterSessionConfig, emit?:(e:NormalizedAdapterEvent)=>void, turn?:TurnInput};
function fakeEngine(d:D,id:string){
  const a=d.registry.get(id)!;expect(a).toBeTruthy();
  const list:Fake[]=[];
  a.createSession=async config=>{
    const r:Fake={config};list.push(r);
    return {nativeSessionId:'fixture-'+id+'-'+list.length,pluginMcpAvailable:!!config.pluginMcp,
      onEvent(fn){r.emit=fn;return()=>{r.emit=undefined;}},
      async sendTurn(turn){r.turn=turn;r.emit?.({type:'turn.started',turnId:turn.turnId});},
      async interrupt(){if(r.turn)r.emit?.({type:'turn.cancelled',turnId:r.turn.turnId});},
      async resolveApproval(){},async dispose(){}};
  };
  return list;
}
async function callMcp(d:D,token:string,sessionId:string,method:string,params?:object) {
  const pending=d.app.inject({method:'POST',url:'/api/v1/plugin-tools',headers:{authorization:'Bearer '+token},payload:{jsonrpc:'2.0',id:1,method,params}});
  let settled=false;void pending.then(()=>{settled=true},()=>{settled=true});
  // Simulated explicitly approved fixture interaction through the real host
  // request broker; no real user approval or account is touched.
  for(let i=0;i<120&&!settled;i++){
    for(const a of d.sessionManager.listPendingApprovals(sessionId)){
      if(a.kind==='mcp_tool_approval' && a.toolName.includes('skydive_'))await d.sessionManager.resolveApproval(a.id,'allow_once','desktop','isolated fixture').catch(()=>{});
    }
    await sleep(25);
  }
  const res=await pending;expect(res.statusCode,res.body).toBe(200);return res.json().result;
}
const parsed=(r:any)=>JSON.parse(r.content[0].text);
const decisionDelay=1250; // identical deterministic synthetic deliberation in A/B, not commercial model speed
async function providerFixture(){
  const server=new WebSocketServer({host:'127.0.0.1',port:0});await once(server,'listening');
  const addr=server.address();if(!addr||typeof addr==='string')throw Error('fixture address missing');
  const records={opens:0,frames:0,framesDuringDeliberation:0,actions:0,setup:false,toolResponses:0,invalidImages:0};
  const timers=new Set<ReturnType<typeof setTimeout>>();
  server.on('connection',peer=>{
    let pending=false,finished=false,i=0;
    peer.on('message',raw=>{
      const data=JSON.parse(String(raw));
      if(data.setup){
        records.setup=data.setup.model==='models/gemini-live-1'&&data.setup.proactivity?.proactiveVideo===true&&data.setup.tools?.[0]?.functionDeclarations?.some((f:any)=>f.name==='computer_action');
        peer.send(JSON.stringify({setupComplete:{}}));return;
      }
      if(data.realtimeInput?.video){
        records.frames++;if(pending)records.framesDuringDeliberation++;
        const image=data.realtimeInput.video;const buf=Buffer.from(image.data||'','base64');
        if(!['image/png','image/jpeg'].includes(image.mimeType)||buf.length<100)records.invalidImages++;
        return;
      }
      if(data.realtimeInput?.text&&!pending&&!finished&&i<2){
        const m=/ACTION FRAME ([a-zA-Z0-9_.:-]+) /m.exec(data.realtimeInput.text);
        if(!m)return;
        const frameId=m[1];pending=true;
        const timer=setTimeout(()=>{timers.delete(timer);
          if(peer.readyState===WebSocket.OPEN)peer.send(JSON.stringify({toolCall:{functionCalls:[{id:'wire-click-'+i,name:'computer_action',args:{frameId,kind:'click',x:145,y:52}}]}}));
        },decisionDelay);timers.add(timer);return;
      }
      if(data.toolResponse){
        const response=data.toolResponse.functionResponses?.[0];
        if(response?.name==='computer_action'){
          records.toolResponses++;
          if(response.response?.receipt?.state==='applied'){records.actions++;i++;}
          pending=false;
          if(i===2&&!finished){
            finished=true;
            peer.send(JSON.stringify({toolCall:{functionCalls:[{id:'wire-finish',name:'finish',args:{summary:'Two fixture click receipts applied; actual fixture checked separately.'}}]}}));
          }else{
            peer.send(JSON.stringify({serverContent:{turnComplete:true}}));
          }
        }
      }
    });
  });
  return {records,connect(url:URL){
    // This test-only programmatic factory maps the official URI to a local
    // loopback protocol fixture; the actual external provider is NEVER called.
    expect(url.protocol).toBe('wss:');expect(url.hostname).toBe('generativelanguage.googleapis.com');
    expect(url.pathname).toBe('/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent');
    expect(url.searchParams.has('key')).toBe(true);
    records.opens++;return new WebSocket('ws://127.0.0.1:'+addr.port);
  },async close(){for(const t of timers)clearTimeout(t);for(const p of server.clients)p.terminate();await new Promise<void>(r=>server.close(()=>r()));}};
}

it('independent package install, user UI bridge, real multi-CLI MCP and scoped orchestration (isolated X11 fixture if configured)',{timeout:120000},async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-skydive-e2e-'));
  const wsDir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-skydive-workspace-'));
  const unownedDir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-skydive-other-'));
  const provider=await providerFixture();
  const d=createDaemon({dataDir:dir,port:0,host:'127.0.0.1',testWebSocketConnect:url=>provider.connect(url)});
  try{
    await d.start();
    await d.pluginManager.togglePlugin('hm.plugin.multi-harness-orchestrator',true);
    const before=d.pluginManager.listInstalled().find(p=>p.id==='hm.plugin.computer-use');
    const codex=fakeEngine(d,'codex'),claude=fakeEngine(d,'claude');
    const ws=await d.sessionManager.addWorkspace(wsDir,'Safe fixture');
    const other=await d.sessionManager.addWorkspace(unownedDir,'Other fixture');
    const parent=await d.sessionManager.createSession({workspaceId:ws.id,harnessId:'codex',permissionMode:'auto'});
    const foreign=await d.sessionManager.createSession({workspaceId:other.id,harnessId:'codex',permissionMode:'manual'});
    const preview=await install(d,packageDir);
    let installed=d.pluginManager.listInstalled().find(p=>p.id===pluginId)!;
    expect(installed?.runtimeState,JSON.stringify(installed)).toBe('ACTIVE');
    const installedRoot=d.pluginManager.getInstancePackageRoot(pluginId)!.packageRoot;
    const dll='driver/SkydiveWindowDriver.dll';
    expect(fs.readFileSync(path.join(installedRoot,dll)).equals(fs.readFileSync(path.join(packageDir,dll)))).toBe(true);
    expect(installed.runtimeSlots).toEqual(expect.arrayContaining([expect.objectContaining({slot:'inspector.tabs',id:'skydive'})]));
    const after=d.pluginManager.listInstalled().find(p=>p.id==='hm.plugin.computer-use');
    expect(before?.id).toBe('hm.plugin.computer-use');expect(after?.digest).toBe(before?.digest);
    const doc=await d.app.inject({method:'GET',url:'/api/v1/plugins/'+pluginId+'/ui-doc?path=ui/index.html'});
    expect(doc.statusCode,doc.body.slice(0,300)).toBe(200);expect(doc.json().html).toContain('Skydive');expect(doc.json().csp).toContain("connect-src 'none'");
    if(physicalFixture){
      const cfg=await d.app.inject({method:'PUT',url:'/api/v1/plugins/'+pluginId+'/settings',payload:{
        schemaVersion:1,expectedVersion:'1.2.0',config:{linuxDisplay:safeDisplay,linuxXauthority:authPath}}});
      expect(cfg.statusCode,cfg.body).toBe(200);
    }
    const ui=async(payload:object,sid=parent.id)=>{
      installed=d.pluginManager.listInstalled().find(p=>p.id===pluginId)!;
      const res=await d.app.inject({method:'POST',url:'/api/v1/plugins/'+pluginId+'/ui-message',
        payload:{slotId:'skydive',slot:'inspector.tabs',runId:installed.runId,sessionId:sid,payload}});
      expect(res.statusCode,res.body).toBe(200);return res.json().result;
    };
    // The real permission panel API describes the *new*, separate, high-risk
    // model-dispatch grant and leaves it denied by default.
    const permissionPanel=await d.app.inject({method:'GET',url:'/api/v1/plugins/'+pluginId+'/permissions?workspaceId='+ws.id});
    expect(permissionPanel.statusCode).toBe(200);
    const declared=permissionPanel.json().permissions.find((x:any)=>x.capability==='session:delegate');
    expect(declared).toMatchObject({granted:false,risk:'high',scope:'workspace'});
    expect(declared.description).toContain('模型额度');
    // An installed package has no desktop permission just by existing.
    const beforeGrant=await ui({op:'list'});expect(beforeGrant.ok).toBe(false);
    for(const p of ['tools:model','session:read','session:orchestrate','session:send','session:delegate','events:turn','process:spawn:python3']){
      await grant(d,pluginId,preview.digest!,ws.id,p);
    }
    expect((await ui({op:'status'})).active).toBe(false);
    expect((await ui({op:'actors'})).targets.some((t:any)=>t.id==='claude')).toBe(true);
    await d.sessionManager.sendTurn(parent.id,'Synthetic model test; no provider account');
    let token=codex[0].config.pluginMcp!.token;expect(token).toBeTruthy();
    const mcp=(method:string,p?:object)=>callMcp(d,token,parent.id,method,p);
    const tools=(await mcp('tools/list')).tools;
    const observe=tools.find((t:any)=>t.name.includes('skydive_observe'))?.name;
    const action=tools.find((t:any)=>t.name.includes('skydive_action'))?.name;
    const waitChange=tools.find((t:any)=>t.description?.startsWith('Wait briefly (1–5 seconds)'))?.name;
    expect(observe).toBeTruthy();expect(action).toBeTruthy();expect(waitChange).toBeTruthy();
    const blocked=await mcp('tools/call',{name:observe,arguments:{}});
    expect(parsed(blocked).ok).toBe(false);
    expect(blocked.content.every((b:any)=>b.type==='text')).toBe(true);
    if(!physicalFixture){
      console.log('SKYDIVE: real package, old plugin coexistence, UI document and authenticated MCP no-lease denial passed; X11 test skipped without private fixture environment.');
      return;
    }
    const targets=await ui({op:'list'});expect(targets.ok,JSON.stringify(targets)).toBe(true);
    const win=targets.targets.find((t:any)=>t.title==='Skydive Safe Fixture');
    expect(win?.id,JSON.stringify(targets)).toBeTruthy();
    expect((await ui({op:'start',targetId:win.id,mode:'control'})).ok).toBe(true);
    const pv=await ui({op:'observe'});expect(pv.frame?.dataUrl).toMatch(/^data:image\/(png|jpeg);base64,/);
    expect((await ui({op:'status'})).session.modelFrameId).toBeNull();
    const model=await mcp('tools/call',{name:observe,arguments:{}});
    expect(parsed(model).ok,JSON.stringify(model.content[0])).toBe(true);
    expect(model.content[1].type).toBe('image');expect(model.content[1].data.length).toBeGreaterThan(100);
    const frameId=parsed(model).frame.id;
    const delta=await mcp('tools/call',{name:observe,arguments:{sinceFrameId:frameId}});
    expect(parsed(delta).unchanged,JSON.stringify(delta.content[0])).toBe(true);
    expect(parsed(delta).frameId).toBe(frameId);expect(delta.content.some((b:any)=>b.type==='image')).toBe(false);
    const panel=await ui({op:'status'});
    expect(panel.engineReadiness.status).toBe('connected');
    expect(panel.engineReadiness.imageResult).toBe('host_response_prepared');
    expect(panel.engineReadiness.modelImageUnderstanding).toBe('unverified');
    expect(panel.metrics.modelBytesSaved).toBeGreaterThan(100);expect(panel.metrics.nativeConditionalHits).toBeGreaterThan(0);expect(panel.session.stream.pushContextFrames).toBe(false);
    console.log('SKYDIVE actual MCP unchanged frame avoided duplicate base64 bytes:',model.content[1].data.length);
    const previewDelta=await ui({op:'observe',sinceFrameId:pv.frame.id});
    expect(previewDelta.unchanged,JSON.stringify(previewDelta)).toBe(true);expect(previewDelta.frame).toBeUndefined();
    const fixtureCommand=path.join(path.dirname(statePath!),path.basename(statePath!,path.extname(statePath!))+'.command');
    const toggleTimer=setTimeout(()=>fs.writeFileSync(fixtureCommand,'pixel-toggle'),250);
    let changed:any;try{changed=await mcp('tools/call',{name:waitChange,arguments:{frameId,timeoutMs:2200,pollMs:150,stableMs:150}});}finally{clearTimeout(toggleTimer);}
    expect(parsed(changed).ok,JSON.stringify(changed.content[0])).toBe(true);expect(parsed(changed).changed).toBe(true);expect(parsed(changed).settling).toBe('changed_stable');
    expect(changed.content[1]?.type).toBe('image');expect(parsed(changed).frame.id).not.toBe(frameId);
    console.log('SKYDIVE wait-for-change actual native pixels returned a new MCP image, waitedMs:',parsed(changed).waitedMs);
    const n0=JSON.parse(fs.readFileSync(statePath!,'utf8')).clicks;
    const clickResult=await mcp('tools/call',{name:action,arguments:{actionId:'direct-click',frameId:parsed(changed).frame.id,kind:'click',x:145,y:52}});
    expect(parsed(clickResult).ok,JSON.stringify(clickResult.content[0])).toBe(true);expect(parsed(clickResult).metrics.atomicActions).toBe(1);
    await sleep(200);expect(JSON.parse(fs.readFileSync(statePath!,'utf8')).clicks).toBe(n0+1);
    expect((await ui({op:'stop'})).ok).toBe(true);
    expect(parsed(await mcp('tools/call',{name:observe,arguments:{}})).ok).toBe(false);

    const req=await ui({op:'delegate',objective:'Click the isolated test button once, then report observation.',targetId:win.id,mode:'control',targetInstanceId:'claude'});
    expect(req.ok,JSON.stringify(req)).toBe(true);
    const child=req.task.actorSessionId,workerId=req.task.subagentId;expect(child).toBeTruthy();expect(workerId).toBeTruthy();
    expect(claude.length).toBe(1);expect(claude[0].turn?.text).toContain('isolated test button');
    // Parent retains no device observation rights.
    expect(parsed(await mcp('tools/call',{name:observe,arguments:{}})).ok).toBe(false);
    const workerToken=claude[0].config.pluginMcp?.token;expect(workerToken).toBeTruthy();
    const wMcp=(method:string,p?:object)=>callMcp(d,workerToken!,child,method,p);
    const workerTools=(await wMcp('tools/list')).tools;
    const wObserve=workerTools.find((t:any)=>t.name.includes('skydive_observe')).name;
    const wAction=workerTools.find((t:any)=>t.name.includes('skydive_action')).name;
    const wFrame=await wMcp('tools/call',{name:wObserve,arguments:{}});
    expect(wFrame.content[1]?.type,JSON.stringify(wFrame.content[0])).toBe('image');
    const clicked=await wMcp('tools/call',{name:wAction,arguments:{actionId:'worker-click',frameId:parsed(wFrame).frame.id,kind:'click',x:145,y:52}});
    expect(parsed(clicked).ok,JSON.stringify(clicked.content[0])).toBe(true);
    await sleep(200);expect(JSON.parse(fs.readFileSync(statePath!,'utf8')).clicks).toBe(n0+2);

    // A second ordinary plugin cannot query/spawn beyond explicit per-workspace
    // permissions, or impersonate this plugin's already-created child cohort.
    const probeDir=path.join(dir,'peer-probe');fs.mkdirSync(probeDir);
    fs.writeFileSync(path.join(probeDir,'harnessmate-plugin.json'),JSON.stringify({
      id:'user.skydive-peer-probe',name:'Probe',version:'1.0.0',apiVersion:4,engines:{pluginApi:'^4.0'},category:'tool',main:'index.mjs',
      description:'Isolated orchestration permission test',permissions:['session:read','session:orchestrate','session:send','session:delegate'],
      contributes:{slots:[{slot:'inspector.tabs',id:'probe',title:'Probe',ui:'ui.html'}]}}));
    fs.writeFileSync(path.join(probeDir,'ui.html'),'<!doctype html><p>Test probe');
    fs.writeFileSync(path.join(probeDir,'index.mjs'),`export function apply(ctx){ctx.slots.register({slot:'inspector.tabs',id:'probe',title:'Probe',ui:'ui.html',async onMessage(p){try{return await ctx.services.call('session.orchestration.v1',p.method,[p.body],{sessionId:p.parent,allowSingleCandidate:true})}catch(e){return {ok:false,error:{code:e.code,message:e.message}}}}})}`);
    const outsider=await install(d,probeDir);
    const probe=async(method:string,body:object,parentId=parent.id)=>{
      const info=d.pluginManager.listInstalled().find(p=>p.id==='user.skydive-peer-probe')!;
      const r=await d.app.inject({method:'POST',url:'/api/v1/plugins/user.skydive-peer-probe/ui-message',payload:{
        slotId:'probe',slot:'inspector.tabs',runId:info.runId,sessionId:parent.id,payload:{method,body,parent:parentId}}});
      expect(r.statusCode,r.body).toBe(200);return r.json().result;
    };
    expect((await probe('getSubagentResult',{subagentId:workerId})).ok).toBe(false);
    for(const p of ['session:read','session:orchestrate'])await grant(d,'user.skydive-peer-probe',outsider.digest!,ws.id,p);
    const body={parentSessionId:parent.id,targetInstanceId:'claude',roleTitle:'test',prompt:'No execution',cohortId:'probe-unapproved-scope-001',isolation:'shared_write',requestedApprovalPolicy:'manual'};
    await grant(d,'user.skydive-peer-probe',outsider.digest!,ws.id,'session:delegate');
    expect((await probe('delegateTask',body)).ok).toBe(false); // no session:send
    await grant(d,'user.skydive-peer-probe',outsider.digest!,ws.id,'session:delegate',false);
    await grant(d,'user.skydive-peer-probe',outsider.digest!,ws.id,'session:send');
    expect((await probe('delegateTask',body)).ok).toBe(false); // old grants alone do not allow actual delegation
    await grant(d,'user.skydive-peer-probe',outsider.digest!,ws.id,'session:delegate');
    expect((await probe('getSubagentResult',{subagentId:workerId})).ok).toBe(false); // other plugin
    expect((await probe('stopSubagent',{subagentId:workerId})).ok).toBe(false);
    expect((await probe('delegateTask',{...body,parentSessionId:foreign.id},foreign.id)).ok).toBe(false); // workspace denied
    expect((await probe('delegateTask',{...body,parentSessionId:foreign.id})).ok).toBe(false); // scope mismatch
    expect((await probe('mergeSubagent',{subagentId:workerId})).ok).toBe(false);
    await grant(d,'user.skydive-peer-probe',outsider.digest!,ws.id,'session:delegate',false);
    expect((await probe('delegateTask',body)).ok).toBe(false); // revoked authorization

    const turn=claude[0].turn!.turnId;
    claude[0].emit?.({type:'message.assistant.completed',turnId:turn,text:'Fixture button clicked; observed result.'});
    claude[0].emit?.({type:'turn.completed',turnId:turn});
    let task:any;
    for(let i=0;i<30;i++){task=(await ui({op:'status'})).task;if(task?.state==='completed_unverified')break;await sleep(100)}
    expect(task?.state,JSON.stringify(task)).toBe('completed_unverified');
    expect(task?.summary).toContain('Fixture button clicked');
    expect((await ui({op:'status'})).active).toBe(false);
    console.log('SKYDIVE: package/UI/MCP native image + OS click x2 under direct and actual orchestrated child + negative peer authorization checks + child result/stop passed.');

    // Comparable two-click task on the default ordinary CLI path, with the
    // exact synthetic deliberation delay used by the real loopback model.
    expect((await ui({op:'start',targetId:win.id,mode:'control'})).ok).toBe(true);
    const normalStarted=performance.now();
    const observation=await mcp('tools/call',{name:observe,arguments:{}});
    let directFirstActionMs=0,currentFrame=parsed(observation).frame.id,reused=0;
    for(let i=0;i<2;i++){
      await sleep(decisionDelay);
      const result=await mcp('tools/call',{name:action,arguments:{actionId:'ab-'+i,frameId:currentFrame,kind:'click',x:145,y:52,reuseUnchanged:true}});
      const body=parsed(result);expect(body.receipt.state,JSON.stringify(result.content[0])).toBe('applied');expect(body.metrics.atomicActions).toBe(i+1);
      if(i===0)directFirstActionMs=Math.round(performance.now()-normalStarted);
      if(body.unchanged){expect(body.frameId).toBe(currentFrame);expect(result.content.some((x:any)=>x.type==='image')).toBe(false);expect(body.imageDelivery).toBe('verified_unchanged');reused++;}
      else{expect(result.content[1]?.type).toBe('image');currentFrame=body.frame.id;}
    }
    expect(reused).toBeGreaterThan(0);console.log('SKYDIVE actual successfully applied action(s) reused verified post-input frame with no duplicate image:',reused);
    const directTotalMs=Math.round(performance.now()-normalStarted);
    await sleep(200);expect(JSON.parse(fs.readFileSync(statePath!,'utf8')).clicks).toBe(n0+4);
    expect((await ui({op:'stop'})).ok).toBe(true);

    // Live is optional. No provider connection without a key, explicit user
    // confirmation and a workspace/domain grant; no real Google API calls.
    const liveRequest={op:'startLive',provider:'gemini-live',model:'gemini-live-1',apiKey:'SYNTHETIC_FIXTURE_NOT_A_REAL_KEY',
      objective:'Click safe fixture button twice and report receipts',targetId:win.id,mode:'control',consent:true};
    expect((await ui({...liveRequest,apiKey:''})).ok).toBe(false);expect(provider.records.opens).toBe(0);
    expect((await ui({...liveRequest,consent:false})).ok).toBe(false);expect(provider.records.opens).toBe(0);
    expect((await ui(liveRequest)).ok).toBe(true);
    let noGrant:any;for(let i=0;i<45;i++){noGrant=await ui({op:'status'});if(noGrant.session?.state==='stopped'||noGrant.session?.state==='error')break;await sleep(100);}
    expect(noGrant.session?.state,JSON.stringify(noGrant.session)).toBe('stopped');expect(noGrant.active).toBe(false);expect(provider.records.opens).toBe(0);
    await grant(d,pluginId,preview.digest!,ws.id,'net:generativelanguage.googleapis.com');
    const liveStarted=performance.now();
    const live=await ui(liveRequest);expect(live.ok,JSON.stringify(live)).toBe(true);
    expect(live.session.executionMode).toBe('live');
    expect(parsed(await mcp('tools/call',{name:observe,arguments:{}})).ok).toBe(false);
    let liveState:any;
    for(let i=0;i<100;i++){
      liveState=await ui({op:'status'});
      if(['stopped','error'].includes(liveState.session?.state))break;
      await sleep(120);
    }
    const liveTotalMs=Math.round(performance.now()-liveStarted);
    expect(liveState.session?.live?.state,JSON.stringify(liveState.session?.live)).toBe('completed_unverified');
    expect(liveState.session?.state,JSON.stringify(liveState.session)).toBe('stopped');expect(liveState.active).toBe(false);
    expect(provider.records.opens).toBe(1);expect(provider.records.setup).toBe(true);
    expect(provider.records.frames).toBeGreaterThan(2);expect(provider.records.framesDuringDeliberation).toBeGreaterThan(0);
    expect(provider.records.actions).toBe(2);expect(provider.records.invalidImages).toBe(0);
    expect(JSON.parse(fs.readFileSync(statePath!,'utf8')).clicks).toBe(n0+6);
    expect(JSON.parse(fs.readFileSync(statePath!,'utf8')).otherInput).toBe(0);
    const sent=provider.records.frames;await sleep(1200);expect(provider.records.frames).toBe(sent);
    console.log('SKYDIVE same two-click fixture, synthetic decision delay '+decisionDelay+'ms/decision:',
      JSON.stringify({direct:{firstActionMs:directFirstActionMs,totalMs:directTotalMs},
        live:{firstActionMs:liveState.session.live.firstActionMs,totalMs:liveTotalMs,framesSent:provider.records.frames,
          framesDuringSyntheticDeliberation:provider.records.framesDuringDeliberation,actions:2,finalFixtureClicks:n0+6,unrelatedInput:0}}));
    console.log('SKYDIVE real installed plugin / scoped WSS SDK / local official-wire fixture / native video frames+function response / actual selected-window input: PASS. No external API or account used.');

    // Real background native acquisition sees a brief user focus excursion
    // even with no subsequent UI/model observation; returning to the former
    // target cannot silently resurrect its control authorization.
    expect((await ui({op:'start',targetId:win.id,mode:'control'})).ok).toBe(true);
    const beforeDrift=await mcp('tools/call',{name:observe,arguments:{}});
    expect(parsed(beforeDrift).ok,JSON.stringify(beforeDrift.content[0])).toBe(true);
    const cmdPath=fixtureCommand;
    const clicksBeforeDrift=JSON.parse(fs.readFileSync(statePath!,'utf8')).clicks;
    fs.writeFileSync(cmdPath,'focus-other');await sleep(550);
    fs.writeFileSync(cmdPath,'focus-main');await sleep(550);
    let drift:any;
    for(let i=0;i<40;i++){drift=await ui({op:'status'});if(['stopped','error'].includes(drift.session?.state))break;await sleep(100);}
    expect(drift.active,JSON.stringify(drift.session)).toBe(false);expect(drift.session?.state).toBe('stopped');
    const rejectedAfterDrift=await mcp('tools/call',{name:action,arguments:{actionId:'post-focus-drift',frameId:parsed(beforeDrift).frame.id,kind:'click',x:145,y:52}});
    expect(parsed(rejectedAfterDrift).ok).toBe(false);
    expect(JSON.parse(fs.readFileSync(statePath!,'utf8')).clicks).toBe(clicksBeforeDrift);
    expect(JSON.parse(fs.readFileSync(statePath!,'utf8')).otherInput).toBe(0);
    console.log('SKYDIVE: real native background focus drift and return with zero UI/model pulls revoked actual control lease; old action refused, zero extra inputs.');

  }finally{
    await d.stop().catch(()=>{});
    await provider.close();
    for(const p of [dir,wsDir,unownedDir])fs.rmSync(p,{recursive:true,force:true});
  }
});
