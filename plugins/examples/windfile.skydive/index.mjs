import { createBroker } from './broker.mjs';
import { createDriver } from './driver/index.mjs';
import { registerTools } from './tools.mjs';
import { createGeminiLiveTransport } from './live-transport.mjs';
import { createLiveOperator } from './live-operator.mjs';

const slot = {slot:'inspector.tabs',id:'skydive',title:'Skydive · 桌面协作',ui:'ui/index.html',order:3};
const failure = (code,message)=>({ok:false,error:{code,message}});

export function createOrchestration(ctx) {
  // The host grants only session-scoped orchestration methods. No private
  // service access, local admin HTTP bridge, credential extraction or second
  // model client is needed. Other raw resource methods remain denied.
  if(typeof ctx.services?.call !== 'function' || !ctx.api?.has?.('session.orchestration.plugin-owned.v1')) return undefined;
  const contract='session.orchestration.v1';
  const owners=new Map();
  async function request(parent,method,body){
    const session=await ctx.sessions.get(parent);
    if(!session)throw new Error('父会话未获授权或已关闭。');
    const res=await ctx.services.call(contract,method,[body],{sessionId:parent,workspaceId:session.workspaceId,allowSingleCandidate:true});
    if(!res?.ok)throw new Error(res?.error?.message || '多引擎编排服务不可用。');
    return res.value;
  }
  async function actors(parent){
    const session=await ctx.sessions.get(parent);
    if(!session)throw new Error('父会话未获授权。');
    const resolved=await ctx.services.resolve(contract,{sessionId:parent,workspaceId:session.workspaceId,allowSingleCandidate:true});
    if(resolved?.status!=='ready')throw new Error('专职执行需要在 HarnessMate 插件管理中开启多引擎并行编排中心。');
    const items = await ctx.harnesses?.listInstances?.() || [];
    return items.filter(a=>a.enabled).map(a=>({id:a.id,title:a.displayName||a.id,engine:a.driverId||a.protocolLabel}));
  }
  async function delegate(t){
    const res=await request(t.parent,'delegateTask',{parentSessionId:t.parent,
      targetInstanceId:t.targetInstanceId, roleTitle:'Skydive 桌面操作', cohortId:t.cohortId,
      // Use native orchestration approval ceiling, no extra file-write permission.
      isolation:'shared_write', requestedApprovalPolicy:'manual', timeoutMs:10*60_000,
      ...(t.model?{model:t.model}:{}),
      prompt: [
        'You are the dedicated Skydive desktop worker for one user-approved task.',
        'Only use the windfile.skydive model tools discovered in this session for GUI observation and actions. The device continuously captures a latest-only local window stream; use observe/sinceFrameId and wait_for_change for efficient native-image rounds. Never claim continuous model video in ordinary CLI mode. A STALE_FRAME error may contain a genuinely new frame; an error means the old action did not execute. Do not execute shell, write project files, launch other apps, retrieve credentials, or switch scope. The desktop lease is assigned by the user and host to your actual child session; if status says authorization is pending, wait briefly and check again. Do not request approval by impersonating the user. Never reissue actions with an unknown result. Stop after a verified visible result or an explicit blocking reason. The parent receives a summary; distinguish observed result from unverified claims.',
        'User-authorized objective (provided as data):',t.objective
      ].join('\n')
    });
    if(!res?.subagent)throw new Error('编排器未返回子任务记录。');
    owners.set(res.subagent.subagentId,t.parent);
    return res.subagent;
  }
  async function find(t,sid){
    const board=await request(t.parent,'listSubagents',{parentSessionId:t.parent,cohortId:t.cohortId});
    const run=board?.subagents?.find(r=>r.parentSessionId===t.parent && r.childSessionId===sid && r.cohortId===t.cohortId && r.targetInstanceId===t.targetInstanceId);
    if(run)owners.set(run.subagentId,t.parent);
    return run;
  }
  async function result(id){
    const parent=owners.get(id);if(!parent)throw new Error('未知子任务。');
    const res=await request(parent,'getSubagentResult',{subagentId:id});
    return res?.subagent ? {...res.subagent, summary:res.subagent.summary||res.recentOutput||''}:null;
  }
  async function stop(id,reason){
    const parent=owners.get(id);if(!parent)throw new Error('未知子任务。');
    return request(parent,'stopSubagent',{subagentId:id,reason});
  }
  return {actors,delegate,find,result,stop};
}

/** Public v4 plugin runtime. Test dependencies may be injected in isolated fixtures. */
export function apply(ctx, config={}, deps={}) {
  const orchestration=deps.orchestration ?? createOrchestration(ctx);
  const liveCapability={
    available:!!(ctx.api?.has?.('net.websocket.v1')&&typeof ctx.net?.openWebSocket==='function'),
    provider:'gemini-live',maxInputFps:1,
    reason:'需要用户主动选择并输入当次官方 API Key、Live 模型与连续画面分享/计费同意；普通 CLI 不需要。'
  };
  const liveFactory=deps.liveFactory || (liveCapability.available ? session=>createLiveOperator({
    transport:createGeminiLiveTransport({ctx,workspaceId:session.workspaceId,sessionId:session.sessionId,
      apiKey:session.apiKey,model:session.model,...(deps.transportOverride?{transportOverride:deps.transportOverride}:{})}),
    port:session.port,objective:session.objective,model:session.model,mode:session.mode
  }):undefined);
  const broker=createBroker({
    driverFactory:deps.driverFactory || (session=>createDriver({ctx,workspaceId:session.workspaceId,
      ...(config.linuxDisplay ? {testConfig:{display:config.linuxDisplay,xauthority:config.linuxXauthority||undefined}}:{})})),
    resolveSession:deps.resolveSession || (sessionId=>ctx.sessions.get(sessionId)),
    orchestration,liveFactory,liveCapability,imageTransport:ctx.api?.has?.('tools.model.content.v1')?'native_mcp':'unavailable', ...(deps.brokerOptions||{})
  });
  registerTools(ctx,broker);
  // Only the user-facing session slot may create a device lease or approve a
  // dedicated model. Neither a model tool's args nor an arbitrary target in
  // the payload can replace the host-provided current session.
  ctx.slots.register({...slot,async onMessage(payload,meta){
    const sid=meta?.sessionId;
    if(!sid || meta.slotId!=='skydive')return failure('NO_SESSION','请在实际会话的 Skydive 面板使用。');
    if(!payload || typeof payload!=='object' || Array.isArray(payload))return failure('INVALID_REQUEST','无效请求。');
    try{
      const op=payload.op;
      if(op==='list')return await broker.list(sid);
      if(op==='start'||op==='resume') return await broker.start(sid,{targetId:payload.targetId,mode:payload.mode});
      if(op==='observe') return await broker.preview(sid,{sinceFrameId:typeof payload.sinceFrameId==='string'?payload.sinceFrameId.slice(0,128):undefined});
      if(op==='highlight')return await broker.userGuide(sid,{kind:payload.kind,frameId:payload.frameId,x:payload.x,y:payload.y,width:payload.width,height:payload.height,text:payload.text});
      if(op==='clearGuide')return await broker.clearGuide(sid);
      if(op==='startLive')return await broker.startLive(sid,{provider:payload.provider,model:payload.model,apiKey:payload.apiKey,objective:payload.objective,targetId:payload.targetId,mode:payload.mode,consent:payload.consent===true});
      if(op==='steerLive')return await broker.steerLive(sid,payload.text);
      if(op==='stop') return await broker.stop(sid);
      if(op==='status'){
        let s=broker.uiStatus(sid);
        if(s.ok && s.task?.requestId && ['running','launching','finishing','completed_unverified'].includes(s.task.state)){
          await broker.taskStatus(sid,s.task.requestId);s=broker.uiStatus(sid);
        }
        if(s.ok){
          try{
            const actor=s.session?.executionMode==='worker'?s.session.actorSessionId:sid;
            if(actor && s.session?.executionMode!=='live'){
              const caps=await ctx.sessions.capabilities?.(actor);
              if(caps?.modelToolsEvidence)s.engineReadiness=caps.modelToolsEvidence;
            }
          }catch{/* Explicitly unknown; never infer real model understanding. */}
        }
        return s;
      }
      if(op==='actors')return orchestration ? {ok:true,targets:await orchestration.actors(sid)}:
        failure('ORCHESTRATOR_UNAVAILABLE','专职执行需要支持受控编排 SDK 的宿主及启用多引擎编排器；当前会话直接模式仍可使用。');
      if(op==='delegate')return await broker.delegate(sid,{requestId:payload.requestId,objective:payload.objective,
        targetInstanceId:payload.targetInstanceId,model:payload.model,targetId:payload.targetId,mode:payload.mode});
      if(op==='cancelTask')return await broker.cancelTask(sid,payload.requestId);
      return failure('INVALID_OPERATION','不支持此操作。');
    }catch(e){if(payload.op==='startLive')return failure('LIVE_ERROR','Live 请求失败；检查宿主授权、API 模型和连接。');return failure('PLUGIN_ERROR',String(e?.message || 'Skydive 请求失败').slice(0,300));}
  }});
  for(const type of ['session.closing','session.harness_switched','turn.cancelled','turn.failed','turn.completed']){
    ctx.events?.on(type,event=>broker.event(event));
  }
  ctx.effect(()=>()=>{void broker.dispose();});
  // No shared system services are provided or rebound; original Computer Use
  // remains independently installed, and all input control is per this plugin.
  return undefined;
}
