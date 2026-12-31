// A selected-window lease and action broker. No model-facing endpoint can grant a lease.
import { randomUUID, createHash } from 'node:crypto';

const fail = (code, message) => ({ ok: false, error: { code, message } });
const good = (value = {}) => ({ ok: true, ...value });
const short = (value, max = 160) => typeof value === 'string' ? value.slice(0, max) : '';
const token = (value) => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value);
const safeFrame = (value) => value && typeof value.dataUrl === 'string' &&
  /^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(value.dataUrl) &&
  value.dataUrl.length <= 2_796_280 &&
  Number.isInteger(value.width) && value.width > 1 && value.width <= 16384 &&
  Number.isInteger(value.height) && value.height > 1 && value.height <= 16384 &&
  ['x', 'y', 'width', 'height'].every(k => Number.isInteger(value.bounds?.[k])) &&
  value.bounds.width > 0 && value.bounds.height > 0;
const sameBounds = (a, b) => ['x', 'y', 'width', 'height'].every(k => a?.[k] === b?.[k]);
const digest = (frame) => createHash('sha256').update(frame.dataUrl).digest('hex');
const hexHash = x => typeof x==='string' && /^[a-f0-9]{64}$/i.test(x);
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
const clock = () => performance.now();
const roundMs = n => Math.max(0,Math.round(n*10)/10);
const geometryMatches = (a,b) => !!a && !!b && a.targetId===b.targetId && a.width===b.width &&
  a.height===b.height && sameBounds(a.bounds,b.bounds);
function signature(raw){
  const t=raw.tiles;
  if(t?.algorithm==='sha256-rgb-tiles-v1' && hexHash(t.frameHash) && t.tileSize===32 &&
      Number.isInteger(t.columns) && Number.isInteger(t.rows) && t.columns===Math.ceil(raw.width/32) && t.rows===Math.ceil(raw.height/32)){
    const count=t.columns*t.rows;
    const hashes=Array.isArray(t.hashes) && t.hashes.length===count && count<=32768 && t.hashes.every(hexHash) ? t.hashes : undefined;
    return {kind:'pixels',hash:t.frameHash.toLowerCase(),columns:t.columns,rows:t.rows,tileSize:32,hashes};
  }
  return {kind:'encoded',hash:digest(raw)};
}
function equalFrame(a,b){return geometryMatches(a,b) && a._signature.kind===b._signature.kind && a._signature.hash===b._signature.hash;}
function changeBetween(a,b){
  if(!geometryMatches(a,b))return {geometryChanged:true};
  const x=a._signature,y=b._signature;
  if(x.kind===y.kind && x.hash===y.hash)return {changedTiles:0,totalTiles:x.columns*x.rows||null,ratio:0};
  if(x.kind!=='pixels'||y.kind!=='pixels'||!x.hashes||!y.hashes||x.hashes.length!==y.hashes.length)return {changed:true};
  let n=0,x0=Infinity,y0=Infinity,x1=0,y1=0;
  for(let i=0;i<x.hashes.length;i++)if(x.hashes[i]!==y.hashes[i]){
    n++;const px=(i%x.columns)*x.tileSize,py=Math.floor(i/x.columns)*x.tileSize;
    x0=Math.min(x0,px);y0=Math.min(y0,py);x1=Math.max(x1,px+x.tileSize);y1=Math.max(y1,py+x.tileSize);
  }
  return {changedTiles:n,totalTiles:x.hashes.length,ratio:n/x.hashes.length,
    ...(n?{bounds:{x:x0,y:y0,width:Math.min(b.width,x1)-x0,height:Math.min(b.height,y1)-y0}}:{})};
}
function publicFrame(frame){
  if(!frame)return null;
  const {_signature,_sequence,_capturedSource,...visible}=frame;
  return visible;
}
function freshMetrics(){return {previewCaptures:0,previewImages:0,previewUnchanged:0,previewCached:0,previewCaptureMs:0,
  modelObservations:0,modelImages:0,modelUnchanged:0,modelCaptureMs:0,lastPreflightMs:0,lastSettleMs:0,
  lastActionMs:0,lastNativeActionMs:0,actions:0,staleActionRejects:0,previewBytesSaved:0,modelBytesSaved:0,
  nativeConditionalHits:0,nativeImageBytesAvoided:0,atomicActions:0,atomicStaleRejects:0};}
function streamMetrics(raw,previous){
  const t=raw?.stream;
  if(!t)return previous;
  const out={active:!!t.active};
  for(const k of ['sequence','captured','dropped','captureMs','encodeMs','capturedAt','ageMs','targetFps'])
    if(Number.isFinite(t[k]))out[k]=Math.max(0,t[k]);
  if(['fresh','cached','push'].includes(t.delivery))out.delivery=t.delivery;
  if(typeof t.encodeReused==='boolean')out.encodeReused=t.encodeReused;
  if(typeof t.encodingSkipped==='boolean')out.encodingSkipped=t.encodingSkipped;
  if(typeof t.pushContextFrames==='boolean')out.pushContextFrames=t.pushContextFrames;
  return out;
}
// Native stream/capture drift invalidates a control lease; never silently restart an
// authorization after a human changes foreground, pointer, geometry or occlusion.
const controlDrift = e => /TAKEOVER|STALE_OR_USER_INPUT|FOCUS|POINTER|OCCLUDED|GEOMETRY_CHANGED|TARGET_CHANGED|TARGET_DRIFT|TARGET_(?:GONE|MISSING|INVALID|NOT_FULLY_VISIBLE|SPANS_DISPLAYS)|UNCERTAIN_TARGET|INVALID_TARGET|PASSWORD_CONTROL|SECURE_OR_LOCKED_DESKTOP/i.test(String(e?.message||e||''));
const terminal = (state) => ['completed_unverified','completed_verified','failed','stopped','unknown'].includes(state);

function describeTarget(t) {
  return { id: String(t.id), title: short(t.title || '未命名窗口'), app: short(t.app || t.processName || ''), bounds: t.bounds,
    ...(Number.isInteger(t.pid) ? { pid: t.pid } : {}) };
}

function validateAction(input, frame) {
  const kind = input.kind;
  if (!['click','doubleClick','move','scroll','type','key','drag'].includes(kind)) {
    return fail('ACTION_UNSUPPORTED','不支持该动作；禁止 shell、任意脚本、快捷系统指令。');
  }
  const pixel = (x,y) => Number.isInteger(x) && x >= 0 && x < frame.width && Number.isInteger(y) && y >= 0 && y < frame.height;
  const action = { kind, expectedBounds: frame.bounds };
  // Driver uses original window-local physical pixels. A scaled image is
  // observation-only unless the driver explicitly supplies a valid transform.
  if (['click','doubleClick','move','drag','scroll'].includes(kind)) {
    if (!pixel(input.x,input.y)) return fail('OUT_OF_BOUNDS','坐标超出模型实际看到的截图。');
    if (frame.width !== frame.bounds.width || frame.height !== frame.bounds.height) {
      return fail('FRAME_TRANSFORM_UNSUPPORTED','当前截图缩放与输入坐标系不一致，请重新选择可实操窗口。');
    }
    Object.assign(action,{x:input.x,y:input.y});
  }
  if (['click','doubleClick','drag'].includes(kind)) {
    if (input.button !== undefined && !['left','right','middle'].includes(input.button)) return fail('INVALID_BUTTON','鼠标按键无效。');
    action.button = input.button || 'left';
  }
  if (kind === 'drag') {
    if (!pixel(input.endX,input.endY)) return fail('OUT_OF_BOUNDS','拖动终点超出截图。');
    Object.assign(action,{endX: input.endX, endY: input.endY, durationMs: 250});
  }
  if (kind === 'scroll') {
    if (!Number.isInteger(input.dx) || !Number.isInteger(input.dy) || Math.max(Math.abs(input.dx),Math.abs(input.dy)) > 30 || (!input.dx && !input.dy)) return fail('INVALID_SCROLL','滚动量须是 -30 至 30 的整数步数。');
    Object.assign(action,{dx:input.dx,dy:input.dy});
  }
  if (kind === 'type') {
    if (typeof input.text !== 'string' || input.text.length > 2000 || !input.text.length || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(input.text)) return fail('INVALID_TEXT','输入文本为空、过长或含控制字符。');
    action.text = input.text;
  }
  if (kind === 'key') {
    // Fixed allowlist; no desktop/workspace switching, process launch, shell,
    // OS secure attention, or clipboard hotkeys. Keys may still commit within
    // the authorized window, as clearly indicated to the user at activation.
    const key = short(input.key,40).toLowerCase();
    if (!/^(?:enter|return|escape|esc|tab|backspace|delete|space|up|down|left|right|home|end|pageup|pagedown|ctrl\+[acsvzxy]|shift\+tab)$/.test(key) || ['ctrl+v','ctrl+c','ctrl+x'].includes(key)) return fail('KEY_NOT_ALLOWED','该按键或系统/剪贴板快捷键未开放。');
    action.key = key;
  }
  return good({ action });
}

export function createBroker({ driverFactory, resolveSession, orchestration, imageTransport='native_mcp', liveFactory, liveCapability={available:false,reason:'宿主未提供授权 WebSocket'}, now = Date.now,
    makeId = randomUUID, leaseMs = 10*60_000, heartbeatMs = 25_000, maxFrameAgeMs = 30_000, settleBudgetMs=450 }) {
  let current = null;
  let epoch = 0;
  let disposed = false;
  const tasks = new Map(); // scoped by parent sessionId + requestId
  const taskKey = (sid, rid) => sid + '\u0000' + rid;
  const owns = (l,sid) => l && (l.owner === sid || l.actor === sid);
  const publicTask = t => t ? ({requestId:t.requestId, objective:t.objective, targetInstanceId:t.targetInstanceId,
    model:t.model, state:t.state, actorSessionId:t.actorSessionId || null, subagentId:t.subagentId || null,
    summary:t.summary || '', verification:t.verification || 'unverified', error:t.error || null,
    receiptCount:t.receiptCount || 0}) : null;
  const ownTask = sid => [...tasks.values()].reverse().find(v => v.parent === sid);
  const publicLease = l => l ? ({id:l.owner, state:l.state, mode:l.mode, targetId:l.target?.id || '',
    targetTitle:l.target?.title || '', leaseEpoch:l.epoch, actorSessionId:l.actor || null,
    executionMode:l.executionMode||'direct',
    overlayState:l.overlayState||'unavailable',overlayNote:l.overlayNote||null,
    modelObservedAt:l.executionMode==='live'?null:l.modelFrame?.capturedAt || null,
    modelVerifiedAt:l.executionMode==='live'?l.liveLastSent?.verifiedAt||null:l.modelFrame?.verifiedAt||null,
    modelFrameId:l.executionMode==='live'?l.liveLastSent?.id||null:l.modelFrame?.id || null,
    modelBounds:l.modelFrame?.bounds || null,modelFrameWidth:l.modelFrame?.width || null,modelFrameHeight:l.modelFrame?.height || null,
    lastFrameId:l.preview?.id || l.modelFrame?.id || null, expiresAt:l.expiresAt,
    lastReceipt:l.lastReceipt || null, stream:l.stream||null, ...(l.operator?{live:{...(l.operator.status?.()||{}),...(l.liveStatus?.state==='completed_unverified'||l.liveStatus?.state==='error'?l.liveStatus:{})}}:l.liveStatus?{live:l.liveStatus}:{}), ...(l.task ? {task:publicTask(l.task)}:{})}) : null;

  function status(sid) {
    if (!sid || disposed) return fail('NO_SESSION','插件未运行或未绑定会话。');
    const l = current;
    const t = ownTask(sid);
    return good({imageTransport,liveCapability,metrics:owns(l,sid)?{...l.metrics}:null,active:!!(owns(l,sid) && ['active','awaiting_worker'].includes(l.state)),
      busy:!!(l && !owns(l,sid) && !['stopped'].includes(l.state)), session:owns(l,sid) ? publicLease(l):null,
      annotations:owns(l,sid) ? visibleAnnotations(l):[], pendingTask:t?.state === 'pending' ? publicTask(t):null,
      task:publicTask(t || (owns(l,sid) ? l.task : null))});
  }

  let stopPromise = null;
  async function revoke(l, reason = '停止', {settling=false} = {}) {
    if (!l || current !== l) return good();
    if (stopPromise) return await stopPromise;
    if (l.state === 'stopped') return good({session:publicLease(l)});
    if (l.state === 'error' && !l.driver) return fail('STOP_UNCONFIRMED','此前驱动停止未确认。请禁用插件并确认助手进程已结束后重新启用。');
    l.state = 'stopping'; l.revoked = true; l.epoch = ++epoch;
    l.modelFrame = null; l.preview = null; l.annotations = [];
    l.liveFrames?.clear();l.liveCandidates?.clear();l.liveLastSent=null;
    l.overlayState=l.driver?.guide?'available':'unavailable';
    // Revoke before closing transport. A delayed provider tool call cannot
    // regain device access; do not wait for a model reply to stop native input.
    try { Promise.resolve(l.operator?.stop?.(reason)).catch(()=>{}); } catch {}
    const task = l.task;
    if (task && !terminal(task.state) && !settling) { task.state='stopped'; task.error=reason; }
    stopPromise = (async () => {
      let error;
      try {
        if (l.driver) {
          const r = await l.driver.stop();
          if (r?.ok === false) error = short(r.error?.message || r.error || '驱动停止失败',500);
        } else if(l.creating) {
          // start() checks generation when its awaited create returns, closes it
          // before exposing authorization. Wait for that creation to settle.
          try { await l.creating; } catch {}
          if(l.driver) await l.driver.stop();
        }
      } catch(e) { error=short(e?.message || '驱动停止异常',500); }
      try { await l.driver?.dispose?.(); } catch(e) { error ||= short(e?.message || '驱动释放异常'); }
      if(!error) l.driver = null; l.state = error ? 'error':'stopped';
      l.stream={...(l.stream||{}),active:false};
      if (error && task) { task.state='unknown';task.error=error; }
      if (!settling && task?.subagentId && task.state !== 'completed_unverified' && task.state !== 'completed_verified' && task.state !== 'failed') {
        try { await orchestration?.stop?.(task.subagentId, reason); } catch { task.state='unknown'; task.error='设备已撤权，但子代理停止未确认。'; }
      }
      return error ? fail('STOP_UNCONFIRMED',error) : good({session:publicLease(l)});
    })();
    try { return await stopPromise; } finally { stopPromise=null; }
  }

  function valid(l) {
    return !disposed && l===current && !l.revoked && ['active','awaiting_worker'].includes(l.state) &&
      now() < l.expiresAt && now() - l.lastUiAt < heartbeatMs;
  }

  async function assertActor(sid) {
    let l = current;
    if (!l || !valid(l)) {
      if (l && !l.revoked && !['starting','stopping','stopped','error'].includes(l.state)) void revoke(l,'授权期限或面板心跳已失效');
      return null;
    }
    // Child can start requesting tools before delegateTask returns. Verify
    // the actual child identity against orchestrator's unique cohort, never
    // against user/model-supplied session IDs or self-reported names.
    if (l.state === 'awaiting_worker' && l.task && !l.actor && l.task.state==='launching') {
      try {
        const run = await orchestration?.find?.(l.task, sid);
        if (run && current === l && valid(l) && run.childSessionId === sid && run.parentSessionId === l.owner &&
            run.cohortId === l.task.cohortId && run.targetInstanceId === l.task.targetInstanceId) bindWorker(l,run);
      } catch {}
    }
    return valid(l) && l.actor===sid && l.state==='active' ? l : null;
  }

  async function list(sid) {
    if (!sid || disposed) return fail('NO_SESSION','请选择会话。');
    if (current && current.state!=='stopped') return fail('DEVICE_BUSY','先停止现有电脑操作，再重新选择窗口。');
    let driver;
    try {
      const session=await resolveSession(sid); if (!session) return fail('SESSION_NOT_FOUND','会话不存在或未获读取权限。');
      driver=await driverFactory(session);
      const targets=await driver.listWindows();
      return good({targets:(Array.isArray(targets)?targets:targets?.targets||[]).filter(t=>t?.id).map(describeTarget)});
    } catch(e) { return fail('DRIVER_UNAVAILABLE',short(e?.message || '无法列出可用窗口',500)); }
    finally { try { await driver?.dispose?.(); } catch {} }
  }

  async function start(sid, request, task=null, live=null) {
    if (!sid || disposed) return fail('NO_SESSION','请选择会话。');
    if(!live && request.mode==='control' && imageTransport!=='native_mcp')return fail('IMAGE_TRANSPORT_UNAVAILABLE','宿主还不支持原生 MCP 图片结果；只可文字指引，禁止模型代操。');
    if (!['guide','control'].includes(request.mode) || typeof request.targetId !== 'string' || request.targetId.length>300)
      return fail('INVALID_TARGET','必须明确选择窗口及指引/控制模式。');
    if (current && current.state!=='stopped') return fail('DEVICE_BUSY','另一个电脑操作授权仍在使用或停止未确认。');
    const l={owner:sid,actor:live?live.actorId:task?null:sid,state:'starting',mode:request.mode,target:null,executionMode:live?'live':task?'worker':'direct',
      epoch:++epoch,expiresAt:now()+leaseMs,lastUiAt:now(),driver:null,creating:null,revoked:false,
      busy:false,busyKind:null,busyDone:null,waitingModel:false,modelWaitActive:false,
      modelFrame:null,preview:null,annotations:[],receipts:new Map(),metrics:freshMetrics(),stream:null,streamTriedAt:0,
      overlayState:'unavailable',overlayNote:null,task,operator:null,liveStatus:live?.status||null,
      liveFrames:new Map(),liveCandidates:new Map(),liveLastSent:null};
    current=l;
    try {
      const session=await resolveSession(sid);
      if (!session) throw new Error('会话不存在或未获读取权限。');
      l.workspaceId=session.workspaceId;
      l.creating=Promise.resolve(driverFactory(session));
      const driver = await l.creating;
      l.creating=null;
      if (current!==l || l.revoked || disposed) { await driver.stop(); await driver.dispose?.(); return fail('STALE_LEASE','启动已取消。'); }
      l.driver=driver;
      // A background stream can detect drift before any CLI/UI pull. Its native
      // fault is sticky until explicit renewal; immediately revoke control here.
      driver.onStreamFault?.(fault=>{
        if(current===l&&!l.revoked){
          l.stream={...(l.stream||{}),active:false};
          if(l.mode==='control'&&controlDrift(fault))void revoke(l,'原生连续观察检测到安全边界变化，已撤销控制授权');
        }
      });
      const candidates=await driver.listWindows();
      const selected=(Array.isArray(candidates)?candidates:candidates?.targets||[]).find(t=>String(t.id)===request.targetId);
      if (!selected) throw new Error('所选目标窗口已关闭或变更，请重新选择。');
      if (l.revoked || current!==l || disposed) return fail('STALE_LEASE','启动已取消。');
      l.target=selected; l.overlayState=typeof driver.guide==='function'?'available':'unavailable'; l.state=task?'awaiting_worker':'active'; l.lastUiAt=now();
      return status(sid);
    } catch(e) {
      if (l.revoked) return fail('STALE_LEASE','启动已取消。');
      await revoke(l,'启动失败');
      return fail('START_FAILED',short(e?.message || '驱动启动失败',500));
    }
  }

  // The local preview is latest-only and always yields to decisions/actions.
  // A model operation may wait briefly for a single in-flight preview;
  // another preview cannot jump the queue.
  async function acquire(l,kind){
    if(l.busy){
      if(kind==='preview'||(l.busyKind!=='preview' && !(l.executionMode==='live'&&l.busyKind==='model'&&kind==='action'))||l.waitingModel)return false;
      l.waitingModel=true;
      try{await Promise.race([l.busyDone,pause(900)]);}finally{l.waitingModel=false;}
      if(l.busy||!valid(l))return false;
    }
    if(kind==='preview'&&l.waitingModel)return false;
    l.busy=true;l.busyKind=kind;l.busyDone=new Promise(r=>{l.releaseBusy=r;});
    return true;
  }
  function release(l){l.busy=false;l.busyKind=null;l.releaseBusy?.();l.releaseBusy=null;}
  function visibleAnnotations(l){return l.annotations.filter(a=>a.expiresAt>now()).map(({_signature,...a})=>a);}
  function extras(l){return {session:publicLease(l),metrics:{...l.metrics},annotations:visibleAnnotations(l)};}
  async function ensureStream(l){
    if(!l.driver?.startStream||l.stream?.active||now()-l.streamTriedAt<1000)return;
    l.streamTriedAt=now();
    try{
      const result=await l.driver.startStream(l.target,{fps:8,pushContextFrames:l.executionMode==='live'});
      if(valid(l) && result?.ok!==false)l.stream={active:true,targetFps:8,...streamMetrics(result,l.stream)};
    }catch{/* A target may not be foreground yet; normal capture remains available. */}
  }
  function makeFrame(l,raw,takenAt=now()){
    if(!valid(l)||!safeFrame(raw)||raw.foreground===false||String(raw.targetId)!==String(l.target.id))throw new Error('捕获失败、图片过大或目标窗口不符。未返回任何图像。');
    const captureTime=Number.isFinite(raw.capturedAt)?raw.capturedAt:Number.isFinite(raw.stream?.capturedAt)?raw.stream.capturedAt:takenAt;
    if(captureTime>takenAt+1000||takenAt-captureTime>2000)throw new Error('捕获时间异常或画面过期。');
    return {id:makeId(),leaseEpoch:l.epoch,dataUrl:raw.dataUrl,width:raw.width,height:raw.height,bounds:raw.bounds,
      targetId:String(raw.targetId),capturedAt:captureTime,verifiedAt:captureTime,
      _signature:signature(raw),_sequence:Number.isFinite(raw.stream?.sequence)?raw.stream.sequence:null,
      _capturedSource:raw.stream?.delivery||'fresh',
      ...(Array.isArray(raw.elements)&&raw.elements.length?{elements:raw.elements.slice(0,200)}:{}),
      ...(typeof raw.foreground==='boolean'?{foreground:raw.foreground}:{})};
  }
  async function clearNative(l){
    l.annotations=[];l.overlayNote=null;
    if(!l.driver?.clearGuide){l.overlayState='unavailable';return;}
    try{
      const r=await l.driver.clearGuide(l.target);
      if(r?.ok===false)throw Error('原生圈注清除未确认');
      l.overlayState='available';
    }catch(e){l.overlayState='error';l.overlayNote=short(e?.message||'原生圈注清除失败',180);}
  }
  async function invalidateAnnotations(l,frame){
    if(!l.annotations.length)return;
    if(l.annotations.some(a=>a.expiresAt<=now() || (a._signature && a._signature!==frame._signature.hash)))await clearNative(l);
  }
  async function capture(l,{trackModel=false,verifyPointer=false,preferStream=true,includeTiles=trackModel||verifyPointer,knownFrame}={}){
    if(!valid(l))throw Error('授权已失效');
    await ensureStream(l);
    if(!valid(l))throw Error('授权在原生连续采集启动时已撤销');
    const started=clock();
    const known=knownFrame?._signature?.kind==='pixels' && knownFrame.targetId===String(l.target.id) &&
      typeof knownFrame.dataUrl==='string' && knownFrame.dataUrl.length<=2_796_280 ? knownFrame : null;
    let raw=await l.driver.capture(l.target,{markModel:trackModel,verifyPreviousPointer:verifyPointer,preferStream,includeTiles,
      ...(known?{knownFrameHash:known._signature.hash}:{})});
    const elapsed=roundMs(clock()-started);
    if(raw?.unchanged===true){
      // This is a fresh native guard/check, not an unverified cached picture.
      // Reuse the exact already possessed PNG/JPEG only when its raw RGB hash,
      // geometry, target and actual timestamp have all been proven matching.
      // Never accept metadata-only as the first observation or from another lease.
      const rawSig=signature({...raw,dataUrl:''});
      const capturedAt=raw.capturedAt??raw.stream?.capturedAt;
      if(!known||raw.dataUrl!==undefined||raw.foreground!==true||String(raw.targetId)!==known.targetId||
        !geometryMatches(known,{...raw,targetId:String(raw.targetId)})||rawSig.kind!=='pixels'||rawSig.hash!==known._signature.hash||
        !Number.isFinite(capturedAt)||now()-capturedAt>2000||capturedAt>now()+1000)throw Error('原生差量帧身份或像素核验失败。');
      // Native omitted repeated tile hashes; the exact RGB hash permits using
      // the known tile list (not fabricating one) for later change diagnostics.
      raw={...raw,dataUrl:known.dataUrl,tiles:{...raw.tiles,...(known._signature.hashes?{hashes:known._signature.hashes}:{})}};
      l.metrics.nativeConditionalHits++;l.metrics.nativeImageBytesAvoided+=known.dataUrl.length;
    }
    const frame=makeFrame(l,raw);
    l.stream=streamMetrics(raw,l.stream);
    await invalidateAnnotations(l,frame);
    if(!valid(l))throw Error('授权在捕获期间已失效');
    return {frame,elapsed};
  }
  function storePreview(l,frame){
    const old=l.preview;
    if(old && equalFrame(old,frame))frame.id=old.id;
    l.preview=frame;
    return frame;
  }
  function storeModel(l,frame,keepId){
    const old=l.modelFrame;
    if(keepId && old && equalFrame(old,frame)){
      frame.id=old.id;
      // This model's original visible image timestamp remains unchanged.
      // verifiedAt explicitly records a real fresh matching capture, not model understanding.
      frame.capturedAt=old.capturedAt;
    }
    l.modelFrame=frame;
    if(l.executionMode==='live'){
      l.liveCandidates.set(frame.id,frame);
      while(l.liveCandidates.size>4)l.liveCandidates.delete(l.liveCandidates.keys().next().value);
    }
    return frame;
  }
  function cachedPreview(l,since){
    const f=l.preview;
    if(!f)return fail('BUSY','操作中，尚无最近画面。');
    l.metrics.previewCached++;
    if(since===f.id)return good({cached:true,unchanged:true,frameId:f.id,capturedAt:f.capturedAt,...extras(l)});
    return good({cached:true,frame:publicFrame(f),...extras(l)});
  }
  async function preview(sid,{sinceFrameId}={}){
    const l=current;
    if(!l||l.owner!==sid||!valid(l))return fail('NO_LEASE','未授权，或授权已过期；请重新开始。');
    l.lastUiAt=now();
    if(!(await acquire(l,'preview')))return cachedPreview(l,sinceFrameId);
    try{
      const old=l.preview;
      const {frame,elapsed}=await capture(l,{preferStream:true,includeTiles:false,knownFrame:old});
      const cached=!!(old && frame._sequence!==null&&old._sequence===frame._sequence&&old.verifiedAt===frame.verifiedAt);
      storePreview(l,frame);
      l.metrics.previewCaptureMs=elapsed;
      if(!cached)l.metrics.previewCaptures++;
      if(old&&sinceFrameId===old.id&&equalFrame(old,frame)){
        if(cached)l.metrics.previewCached++;
        else{l.metrics.previewUnchanged++;l.metrics.previewBytesSaved+=frame.dataUrl.length;}
        return good({unchanged:true,cached,frameId:frame.id,capturedAt:frame.capturedAt,...extras(l)});
      }
      l.metrics.previewImages++;
      return good({frame:publicFrame(frame),cached,...extras(l)});
    }catch(e){if(l.stream)l.stream={...l.stream,active:false};if(l.mode==='control'&&controlDrift(e))void revoke(l,'检测到前台目标、用户输入或窗口几何变化，已撤权');return fail('CAPTURE_FAILED',short(e?.message||'截图失败',500));}
    finally{release(l);}
  }
  async function modelObservation(l,{sinceFrameId,internalWait=false,preferStream=true,continuous=false}={}){
    if(l.modelWaitActive&&!internalWait)return fail('BUSY','已有一个模型正在等待画面变化。');
    if(!(await acquire(l,'model')))return fail('BUSY','正在获取观察或执行动作，请稍后再试。');
    try{
      const old=l.modelFrame;
      if(sinceFrameId!==undefined && (!old||sinceFrameId!==old.id))return fail('STALE_FRAME','指定观察不是当前模型已见帧。');
      const {frame,elapsed}=await capture(l,{trackModel:true,verifyPointer:l.mode==='control'&&!!old,preferStream,includeTiles:true,knownFrame:old});
      const same=!!(old&&equalFrame(old,frame));
      const change=old?changeBetween(old,frame):undefined;
      // Since a native latest-frame slot can be read twice, never count the
      // same cached sequence as a newly verified model observation.
      storeModel(l,frame,same&&(sinceFrameId!==undefined||continuous));
      storePreview(l,{...frame,id:makeId(),capturedAt:frame.verifiedAt});
      l.metrics.modelObservations++;l.metrics.modelCaptureMs=elapsed;
      if(same&&sinceFrameId!==undefined){
        l.metrics.modelUnchanged++;l.metrics.modelBytesSaved+=frame.dataUrl.length;
        return good({changed:false,unchanged:true,frameId:frame.id,verifiedAt:frame.verifiedAt,...extras(l)});
      }
      if(l.executionMode!=='live')l.metrics.modelImages++;
      return good({changed:!same,frame:publicFrame(frame),...(change?{change}:{}),...extras(l)});
    }catch(e){
      l.modelFrame=null;if(l.stream)l.stream={...l.stream,active:false};
      if(l.mode==='control'&&controlDrift(e))void revoke(l,'检测到用户接管，已撤权');
      return fail('CAPTURE_FAILED',short(e?.message||'截图失败',500));
    }finally{release(l);}
  }
  async function observe(sid,options={}){
    const l=await assertActor(sid);
    if(!l)return fail('NO_LEASE','当前模型没有此桌面控制授权。请在 Skydive 面板授权，专职任务等待实际派发。');
    return modelObservation(l,options);
  }
  async function waitForChange(sid,{frameId,timeoutMs=2500,pollMs=200,stableMs=0}={}){
    const l=await assertActor(sid);
    if(!l)return fail('NO_LEASE','当前模型没有此桌面控制授权。');
    if(l.modelWaitActive)return fail('BUSY','已存在画面变化等待。');
    if(!l.modelFrame||l.modelFrame.id!==frameId)return fail('STALE_FRAME','先观察实际图像，然后等待该帧变化。');
    if(!Number.isInteger(timeoutMs)||timeoutMs<1000||timeoutMs>5000||!Number.isInteger(pollMs)||pollMs<150||pollMs>800||!Number.isInteger(stableMs)||stableMs<0||stableMs>800)return fail('INVALID_WAIT','等待须1000–5000ms、采样间隔150–800ms、可选稳定期0–800ms。');
    if(stableMs>0)return waitForStableChange(l,{timeoutMs,pollMs,stableMs});
    l.modelWaitActive=true;
    const started=clock();
    let last;
    try{
      do{
        if(!valid(l)||l.actor!==sid)return fail('NO_LEASE','画面等待时授权已撤销。');
        const result=await modelObservation(l,{sinceFrameId:frameId,internalWait:true,preferStream:true});
        if(result.ok){
          last=result;
          if(result.frame)return {...result,changed:true,waitedMs:roundMs(clock()-started)};
        }else if(result.error.code!=='BUSY')return result;
        await pause(Math.min(pollMs,Math.max(1,timeoutMs-(clock()-started))));
      }while(clock()-started<timeoutMs);
      if(!valid(l))return fail('NO_LEASE','画面等待时授权已撤销。');
      if(!last)return fail('BUSY','等待期间没有新鲜可验证帧。');
      return {...last,timedOut:true,waitedMs:roundMs(clock()-started)};
    }finally{l.modelWaitActive=false;}
  }

  async function waitForStableChange(l,{timeoutMs,pollMs,stableMs}){
    // No domain semantics, no model callbacks. Only commit one actual final
    // observation in the model's ledger; intermediate samples are internal.
    const baseline=l.modelFrame;let last=baseline,candidate=null,started=clock(),stable=false;
    l.modelWaitActive=true;
    try{
      do{
        if(!valid(l))return fail('NO_LEASE','等待期间授权已撤销。');
        if(await acquire(l,'model')){
          try{
            const {frame,elapsed}=await capture(l,{trackModel:true,verifyPointer:l.mode==='control',preferStream:true,includeTiles:true,knownFrame:last});
            l.metrics.modelObservations++;l.metrics.modelCaptureMs=elapsed;storePreview(l,{...frame,id:makeId()});
            // Never count an older or same native acquisition as a second
            // stable observation. A matching actual pixel hash may use metadata.
            if(frame.verifiedAt>=last.verifiedAt){
              if(equalFrame(baseline,frame))candidate=null;
              else if(!candidate||!equalFrame(candidate,frame))candidate=frame;
              else if((frame._sequence===null||candidate._sequence===null||frame._sequence!==candidate._sequence||frame.verifiedAt!==candidate.verifiedAt)&&
                      frame.verifiedAt-candidate.verifiedAt>=stableMs){stable=true;last=frame;break;}
              last=frame;
            }
          }finally{release(l);}
        }
        await pause(Math.min(pollMs,Math.max(1,timeoutMs-(clock()-started))));
      }while(clock()-started<timeoutMs);
      if(!valid(l))return fail('NO_LEASE','等待期间授权已撤销。');
      if(last===baseline)return fail('NO_FRESH_FRAME','没有获取可验证的新采样。');
      const change=changeBetween(baseline,last),same=equalFrame(baseline,last);
      storeModel(l,last,same);
      if(same){l.metrics.modelUnchanged++;l.metrics.modelBytesSaved+=last.dataUrl.length;
        return good({changed:false,unchanged:true,frameId:last.id,verifiedAt:last.verifiedAt,timedOut:true,settling:'unchanged_timeout',waitedMs:roundMs(clock()-started),...extras(l)});}
      l.metrics.modelImages++;
      return good({changed:true,frame:publicFrame(last),change,timedOut:!stable,settling:stable?'changed_stable':'changed_unsettled',waitedMs:roundMs(clock()-started),...extras(l)});
    }catch(e){l.modelFrame=null;if(controlDrift(e)&&l.mode==='control')void revoke(l,'等待期间检测到目标或用户接管，已撤销控制授权');return fail('CAPTURE_FAILED',short(e?.message||'等待失败',300));}
    finally{l.modelWaitActive=false;}
  }

  // Adaptive post-action settling: no forced full model round trip when the
  // app updates quickly; sample until a changed screen is stable, otherwise
  // return the latest real state with an explicit settling note.
  async function observeAfterAction(l,pre,requestedSettleMs=0){
    const began=clock();
    let frame=null,previous=pre,changed=false,stable=false,unchangedStable=false,postSamples=0,changedSince=null,forceFresh=false,attempts=0;
    await pause(30);
    do{
      if(!valid(l))throw Error('授权已撤销');
      attempts++;
      // The first post-input acquisition is always fresh. Later observations may
      // consume a guarded, newer native sample; a repeat of the same capture
      // sequence is never counted as a second stable observation.
      const captured=await capture(l,{trackModel:true,verifyPointer:!!frame,preferStream:!!frame&&!forceFresh,includeTiles:true,knownFrame:frame});
      forceFresh=false;
      // A pending native stream sample may be older than the just-completed
      // explicit fresh post-input acquisition. Do not regress the observation.
      if(frame && captured.frame.verifiedAt<frame.verifiedAt){forceFresh=true;await pause(20);continue;}
      frame=captured.frame;postSamples++;
      const samePrevious=equalFrame(previous,frame);
      const distinct=frame._sequence===null || previous._sequence===null || frame._sequence!==previous._sequence || frame.verifiedAt!==previous.verifiedAt;
      changed=!equalFrame(pre,frame);
      storePreview(l,{...frame,id:makeId()});
      if(changed){
        if(requestedSettleMs===0)break; // real changed frame, not business confirmation
        if(!samePrevious||changedSince===null)changedSince=frame.verifiedAt;
        if(postSamples>=2&&samePrevious&&distinct&&frame.verifiedAt-changedSince>=requestedSettleMs){stable=true;break;}
      }else changedSince=null;
      // A quiet screen isn't proof of business completion. Return the actual
      // state sooner (the model can explicitly wait_for_change), instead of
      // blocking every nonvisual click/typing receipt for the whole budget.
      if(postSamples>=2&&!changed&&samePrevious&&distinct&&clock()-began>=Math.min(205,settleBudgetMs)){
        // If this latest slot is older than a recent application update could
        // be, obtain a fresh conditional capture before calling it unchanged.
        if(frame._capturedSource==='cached'&&now()-frame.verifiedAt>65&&clock()-began<settleBudgetMs){forceFresh=true;}
        else{unchangedStable=true;break;}
      }
      previous=frame;
      if(postSamples>=2&&clock()-began>=settleBudgetMs)break;
      await pause(65);
    }while(attempts<8&&(postSamples<2||clock()-began<settleBudgetMs));
    if(!frame)throw Error('未获得动作后观察');
    l.metrics.lastSettleMs=roundMs(clock()-began);
    storeModel(l,frame,false);if(l.executionMode!=='live')l.metrics.modelImages++;
    return {frame,change:changeBetween(pre,frame),settling:stable?'changed_stable':changed?'changed_unsettled':unchangedStable?'unchanged_pending':'unchanged_timeout'};
  }

  async function act(sid,input) {
    const l=await assertActor(sid);
    if(!l) return fail('NO_LEASE','模型没有当前控制授权。');
    if (l.mode!=='control') return fail('GUIDE_ONLY','当前为指引模式，不允许鼠标键盘输入。');
    if (!input || !token(input.actionId)) return fail('ACTION_ID_REQUIRED','每个动作需要唯一 actionId。');
    if (l.receipts.has(input.actionId)) return good({receipt:{...l.receipts.get(input.actionId),duplicate:true}});
    if(l.modelWaitActive)return fail('BUSY','当前正在等待画面变化。');
    const frame=l.executionMode==='live'?l.liveFrames.get(input.frameId):l.modelFrame;
    if(!frame || frame.id!==input.frameId || now()-frame.verifiedAt>maxFrameAgeMs) return fail('STALE_FRAME','先调用 observe 获取新模型图像。');
    const checked=validateAction(input,frame); if(!checked.ok)return checked;
    if(input.settleMs!==undefined&&(!Number.isInteger(input.settleMs)||input.settleMs<0||input.settleMs>400))return fail('INVALID_SETTLE','动作后的可选稳定期须为0–400ms。');
    if(l.receipts.size>=1024) return fail('ACTION_BUDGET','本次授权动作数已达上限，请用户重新授权。');
    if(!(await acquire(l,'action')))return fail('BUSY','正在获取观察或执行动作，请稍后再试。');
    let dispatched=false;
    const actStarted=clock();
    const receipt={actionId:input.actionId,frameId:frame.id,kind:input.kind,state:'not_started',createdAt:now(),
      targetId:frame.targetId,bounds:frame.bounds,frameWidth:frame.width,frameHeight:frame.height,
      ...(Number.isInteger(checked.action.x)&&Number.isInteger(checked.action.y)?{point:{x:checked.action.x,y:checked.action.y}}:{})};
    l.receipts.set(input.actionId,receipt);
    try {
      // Revalidate a fresh, *non cached* desktop observation before input.
      // Any actual pixel/geometry change is still rejected, regardless of size.
      if(l.annotations.length||l.overlayState==='active')await clearNative(l);
      if(!valid(l))return fail('STALE_LEASE','授权在派发前已失效。');
      let pre=frame,result;
      const clearModel=()=>{l.modelFrame=null;l.liveFrames.clear();l.liveCandidates.clear();};
      const staleReply=re=>{
        receipt.state='rejected';receipt.error='STALE_FRAME';l.metrics.staleActionRejects++;l.lastReceipt=receipt;
        const change=changeBetween(frame,re);storeModel(l,re,false);storePreview(l,{...re,id:makeId()});if(l.executionMode!=='live')l.metrics.modelImages++;
        return {...fail('STALE_FRAME','窗口内容、坐标或焦点已变化；未执行，请依据附带的新观察重新规划。'),
          receipt:{...receipt},frame:publicFrame(re),needsReplan:true,change,...extras(l)};
      };
      if(frame._signature.kind==='pixels' && typeof l.driver.conditionalExecute==='function'){
        // One native command: current real RGB hash, previous user pointer,
        // target/foreground/geometry checks, and input. No intermediary encoded
        // preflight image or second round trip. Native still refuses any change.
        if(!valid(l)||l.actor!==sid)return fail('STALE_LEASE','授权在派发前已失效。');
        clearModel();receipt.state='dispatching';dispatched=true;
        result=await l.driver.conditionalExecute(l.target,{expectedFrameHash:frame._signature.hash,expectedBounds:frame.bounds,action:checked.action});
        if(!valid(l)){receipt.state='unknown';return fail('ACTION_UNKNOWN','操作期间授权被撤销，不能确认是否生效；不得重复派发。');}
        if(Number.isFinite(result?.preflightMs))l.metrics.lastPreflightMs=roundMs(result.preflightMs);
        if(Number.isFinite(result?.actionMs))l.metrics.lastNativeActionMs=roundMs(result.actionMs);
        if(result?.ok===false && result.notStarted===true){
          dispatched=false;receipt.state='rejected';l.lastReceipt=receipt;
          if(result.stale===true){
            l.metrics.atomicStaleRejects++;
            try{
              const re=makeFrame(l,result.frame);l.stream=streamMetrics(result.frame,l.stream);
              if(re._signature.kind!=='pixels'||equalFrame(pre,re))throw Error('无效原生陈旧帧证据');
              return staleReply(re);
            }catch{receipt.error='STALE_FRAME';l.metrics.staleActionRejects++;return fail('STALE_FRAME','原生核验拒绝了操作；新观察未通过验证。请重新观察。');}
          }
          receipt.error=short(result.error||'原生预检拒绝',200);
          if(controlDrift(receipt.error))void revoke(l,'检测到用户接管或窗口变化，已撤权');
          return fail('ACTION_REJECTED',receipt.error);
        }
        if(result?.ok===true){l.metrics.atomicActions++;}
      }else{
        // Compatibility fallback for older drivers. Always fresh; matching
        // native metadata may omit only the redundant image owned by us.
        const started=clock();
        pre=(await capture(l,{verifyPointer:true,preferStream:false,includeTiles:true,knownFrame:frame})).frame;
        l.metrics.lastPreflightMs=roundMs(clock()-started);
        storePreview(l,{...pre,id:makeId()});
        if(!equalFrame(frame,pre)||pre.foreground===false){
          clearModel();receipt.state='rejected';receipt.error='STALE_FRAME';l.lastReceipt=receipt;
          try{
            const re=(await capture(l,{trackModel:true,verifyPointer:true,preferStream:false,includeTiles:true,knownFrame:pre})).frame;
            return staleReply(re);
          }catch(e){
            l.metrics.staleActionRejects++;
            if(controlDrift(e))void revoke(l,'用户接管或焦点变化已撤权');
            return fail('STALE_FRAME','窗口内容、坐标或焦点已变化；未执行，需要重新观察。');
          }
        }
        if(!valid(l)||l.actor!==sid)return fail('STALE_LEASE','授权在派发前已失效。');
        clearModel();receipt.state='dispatching';dispatched=true;
        const nativeStarted=clock();result=await l.driver.execute(l.target,checked.action);l.metrics.lastNativeActionMs=roundMs(clock()-nativeStarted);
      }
      if(!valid(l)) { receipt.state='unknown'; return fail('ACTION_UNKNOWN','操作期间授权被撤销，不能确认是否生效；不得重复派发。'); }
      if (result?.ok !== true) {
        // Backend error may follow partial input. Never replay.
        receipt.state='unknown';receipt.error='DRIVER_ERROR';
        l.lastReceipt=receipt;
        void revoke(l,'输入结果未确认，已撤销授权');
        return fail('ACTION_UNKNOWN','驱动错误，操作可能部分生效；已撤权，请人工检查。');
      }
      receipt.state='applied';receipt.appliedAt=now();l.lastReceipt=receipt;l.metrics.actions++;l.metrics.lastActionMs=roundMs(clock()-actStarted);
      if(l.task)l.task.receiptCount=(l.task.receiptCount||0)+1;
      if(l.executionMode==='live'){
        // A real input receipt needs no synchronous image for Live. Its
        // independent video producer will send the next permitted actual
        // actionable frame; never claim the app effect is already observed.
        receipt.settling='awaiting_live_frame';l.metrics.lastSettleMs=0;
        return good({receipt:{...receipt},settling:'awaiting_live_frame',warning:'实际输入已派发；等待连续视频的下一条动作帧锚点核验应用效果。',...extras(l)});
      }
      try {
        const settled=await observeAfterAction(l,pre,input.settleMs??0);
        receipt.observedFrameId=settled.frame.id;receipt.settling=settled.settling;
        if(input.reuseUnchanged===true&&equalFrame(frame,settled.frame)){
          // The requested actual delivered frame is still pixel-identical.
          // Native post-action markModel has a new verified pointer; only
          // preserve same ID when the prior exact image is still real.
          settled.frame.id=frame.id;settled.frame.capturedAt=frame.capturedAt;
          receipt.observedFrameId=frame.id;l.modelFrame=settled.frame;
          l.metrics.modelBytesSaved+=settled.frame.dataUrl.length;
          l.metrics.modelImages=Math.max(0,l.metrics.modelImages-1);
          return good({receipt:{...receipt},changed:false,unchanged:true,frameId:frame.id,verifiedAt:settled.frame.verifiedAt,change:settled.change,settling:settled.settling,...extras(l)});
        }
        return good({receipt:{...receipt},frame:publicFrame(settled.frame),change:settled.change,settling:settled.settling,...extras(l)});
      } catch(e) { if(controlDrift(e))void revoke(l,'动作后检测到用户接管，已撤权');return good({receipt:{...receipt},warning:'输入已派发，未确认后置观察；必须重新 observe。'}); }
    } catch(e) {
      receipt.state=dispatched?'unknown':'rejected';receipt.error=short(e?.message || '操作异常',500);l.lastReceipt=receipt;l.modelFrame=null;
      if(dispatched) void revoke(l,'输入结果未确认，已撤销授权');
      else if(controlDrift(receipt.error))void revoke(l,'检测到用户接管或窗口焦点变化，已撤权');
      return fail(dispatched?'ACTION_UNKNOWN':'ACTION_REJECTED',dispatched?'输入可能已经发生；请人工检查。':receipt.error);
    } finally { release(l); }
  }

  function annotationFrom(source,frame,input){
    if(!input||!['text','point','rect'].includes(input.kind))return fail('INVALID_ANNOTATION','指引只支持文字、指针和矩形。');
    const annotation={id:makeId(),source,kind:input.kind,createdAt:now(),expiresAt:now()+10000,
      text:short(input.text,200),frameId:frame?.id||null,_signature:frame?._signature.hash||null,
      ...(frame?{targetId:frame.targetId,bounds:frame.bounds,frameWidth:frame.width,frameHeight:frame.height}:{})};
    if(input.kind==='text'&&!annotation.text)return fail('INVALID_ANNOTATION','文字不能为空。');
    if(input.kind!=='text'){
      if(!frame||input.frameId!==frame.id||now()-frame.verifiedAt>maxFrameAgeMs)return fail('STALE_FRAME','先获取当前真实画面。');
      const {x,y}=input,w=input.kind==='rect'?input.width:1,h=input.kind==='rect'?input.height:1;
      if(![x,y,w,h].every(Number.isInteger)||x<0||y<0||w<=0||h<=0||x+w>frame.width||y+h>frame.height)return fail('OUT_OF_BOUNDS','指引超出实际画面。');
      Object.assign(annotation,{x,y,width:w,height:h});
    }
    return good({annotation});
  }
  async function publishGuide(l,source,frame,input){
    const parsed=annotationFrom(source,frame,input);if(!parsed.ok)return parsed;
    if(!(await acquire(l,'guide')))return fail('BUSY','操作中，暂不能更新圈注。');
    try{
      const a=parsed.annotation;
      if(frame&&input.kind!=='text'){
        const actual=(await capture(l,{preferStream:false,includeTiles:false})).frame;
        if(!equalFrame(frame,actual))return fail('STALE_FRAME','画面已变化，未绘制过期指引。');
      }
      if(!valid(l))return fail('NO_LEASE','授权已撤销。');
      l.annotations=[...l.annotations.filter(x=>x.expiresAt>now()).slice(-9),a]; // panel history; native overlay only latest
      if(l.driver?.guide){
        try{
          const res=await l.driver.guide(l.target,{kind:a.kind,text:a.text,ttlMs:10000,
            ...(a.kind!=='text'?{x:a.x,y:a.y,width:a.width,height:a.height}:{})});
          if(!valid(l))return fail('NO_LEASE','授权已撤销。');
          if(res?.ok===true&&res.visible===true){l.overlayState='active';l.overlayNote=null;}
          else{l.overlayState='unavailable';l.overlayNote=short(res?.error?.message||'本机悬浮指引不可用，仅显示预览标注',200);}
        }catch(e){l.overlayState='error';l.overlayNote=short(e?.message||'本机悬浮指引失败，仅显示预览标注',200);}
      }else{l.overlayState='unavailable';l.overlayNote='当前驱动不支持本机悬浮指引。';}
      const {_signature,...annotation}=a;
      return good({annotation,...extras(l)});
    }finally{release(l);}
  }
  async function guide(sid,input){
    const l=await assertActor(sid);
    if(!l)return fail('NO_LEASE','请先授权此模型进行指引。');
    const frame=l.executionMode==='live'?l.liveFrames.get(input?.frameId)||l.liveLastSent:l.modelFrame;
    return publishGuide(l,'model',frame,input);
  }
  async function userGuide(sid,input){
    const l=current;
    if(!l||l.owner!==sid||!valid(l))return fail('NO_LEASE','只有本面板的授权者可以圈注。');
    const frame=l.preview;
    return publishGuide(l,'user',frame,input);
  }
  async function clearGuide(sid){
    const l=current;
    if(!l||l.owner!==sid||!valid(l))return fail('NO_LEASE','没有当前面板授权。');
    if(!(await acquire(l,'guide')))return fail('BUSY','操作中，稍后清除。');
    try{await clearNative(l);return good(extras(l));}finally{release(l);}
  }

  async function startLive(sid,input){
    if(!liveCapability?.available||typeof liveFactory!=='function')return fail('LIVE_UNAVAILABLE','宿主尚未支持受授权的 Live API；普通 MCP 模式仍可使用。');
    const objective=short(input?.objective,3000).trim();
    const apiKey=input?.apiKey,model=short(input?.model,160).trim();
    if(input?.consent!==true||input.provider!=='gemini-live'||!objective||! /^(?:models\/)?[A-Za-z0-9_.-]{1,160}$/.test(model)||
      typeof apiKey!=='string'||! /^[A-Za-z0-9._~-]{12,256}$/.test(apiKey)){
      return fail('LIVE_CONSENT_REQUIRED','请选择官方提供方、Live 模型、任务与当次有效 API Key，并明确同意连续画面分享和计费。');
    }
    const actorId='live:'+makeId();
    const initial={provider:'gemini-live',model,state:'connecting',framesSent:0,framesSkipped:0,actions:0,modelImageUnderstanding:'unverified'};
    const granted=await start(sid,{targetId:input.targetId,mode:input.mode},null,{actorId,status:initial});
    if(!granted.ok)return granted;
    const l=current;
    const validLive=()=>valid(l)&&l.actor===actorId&&l.executionMode==='live';
    const livePort={
      async captureFrame(){
        if(!validLive())return fail('NO_LEASE','Live 授权已撤销。');
        if(l.busy && typeof l.driver?.latestStreamFrame==='function'){
          // Unsolicited latest-only native stream data can be read while the
          // action command occupies managed RPC. It is context, never a
          // coordinate authorization, and has its actual capture timestamp.
          try{
            const raw=await l.driver.latestStreamFrame(l.target);
            if(!raw)return fail('BUSY','动作进行中，暂无新流帧。');
            const frame=makeFrame(l,raw);
            if(now()-frame.capturedAt>1000)return fail('STALE_FRAME','最近流帧过期。');
            return good({frame:publicFrame(frame),contextOnly:true,stream:l.stream});
          }catch{return fail('BUSY','暂无经过验证的最新流帧。');}
        }
        if(l.busy && l.busyKind!=='preview')return fail('BUSY','动作进行中，等待下一个原生流帧。');
        // Internal observation only: no ordinary CLI session receives this.
        const result=await modelObservation(l,{preferStream:true,continuous:true});
        if(result.ok&&result.frame)result.frame={...result.frame,capturedAt:result.frame.verifiedAt};
        return result;
      },
      markSent(frame,contextOnly=false){
        if(!validLive()||!frame?.id)return false;
        l.metrics.modelImages++;
        if(contextOnly)return true;
        const candidate=l.liveCandidates.get(frame.id);
        if(!candidate)return false; // Candidate invalidated during action/stop.
        const {dataUrl,...metadata}=candidate;
        l.liveFrames.set(candidate.id,metadata);
        while(l.liveFrames.size>6)l.liveFrames.delete(l.liveFrames.keys().next().value);
        l.liveLastSent=metadata;
        return true;
      },
      async act(input){return validLive()?act(actorId,input):fail('NO_LEASE','Live 授权已撤销。');},
      async guide(input){return validLive()?guide(actorId,input):fail('NO_LEASE','Live 授权已撤销。');},
      status(){return {authorized:validLive(),mode:l.mode,stream:l.stream};},
      finish(summary){
        if(!validLive())return;
        l.liveStatus={...(l.operator?.status?.()||initial),state:'completed_unverified',summary:short(summary,2000)};
        void revoke(l,'Live 模型完成，结果待核实',{settling:true});
      },
      fatal(message){
        if(!validLive())return;
        l.liveStatus={...(l.operator?.status?.()||initial),state:'error',note:short(message,160)};
        void revoke(l,'Live 连接异常，已撤销桌面授权');
      }
    };
    try{
      // Key is passed only to the provider transport constructor, never stored
      // on the broker lease, status, or tool inputs.
      l.operator=liveFactory({workspaceId:l.workspaceId,sessionId:sid,apiKey,model,objective,mode:l.mode,port:livePort});
      if(!l.operator||typeof l.operator.start!=='function')throw Error('Live 执行器不可用。');
      Promise.resolve(l.operator.start()).catch(()=>livePort.fatal('Live 执行器启动失败；检查 API 模型和授权。'));
      return status(sid);
    }catch{
      await revoke(l,'Live 启动失败');
      return fail('LIVE_START_FAILED','Live 执行器启动失败；请检查提供方权限与配置。');
    }
  }

  async function steerLive(sid,text){
    const l=current;
    if(!l||l.owner!==sid||l.executionMode!=='live'||!valid(l)||!l.operator?.steer)return fail('NO_LEASE','没有可用的 Live 授权会话。');
    const value=short(text,1000).trim();if(!value)return fail('INVALID_TEXT','补充指令为空。');
    try{const result=await l.operator.steer(value);return result?.ok===false?result:good(extras(l));}
    catch{return fail('LIVE_SEND_FAILED','补充指令未确认；不自动重发。');}
  }

  async function stop(sid) {
    const l=current;
    const t=ownTask(sid);
    if(t && ['pending','launching'].includes(t.state) && (!l || l.owner!==sid || l.task!==t)){
      t.state='stopped';t.error='用户在派发前取消';
      return good({task:publicTask(t),session:null});
    }
    if(!l || l.owner!==sid) return fail('NO_LEASE','只有该授权的用户会话可以停止。');
    return revoke(l,'用户停止');
  }

  function requestDelegation(sid,request) {
    const objective=short(request?.objective,3000).trim();
    if (!sid || !objective || !token(request?.requestId)) return fail('INVALID_TASK','需要唯一 requestId 和明确任务目标。');
    const k=taskKey(sid,request.requestId);
    if(tasks.has(k)) return good({task:publicTask(tasks.get(k)),duplicate:true});
    if(tasks.size>=64) { for(const [key,t] of tasks) if(terminal(t.state)) tasks.delete(key); }
    if(tasks.size>=64 || [...tasks.values()].some(t=>t.parent===sid && !terminal(t.state))) return fail('TASK_BUSY','已有未结束的任务请求。');
    const t={parent:sid,requestId:request.requestId,objective,targetInstanceId:short(request.targetInstanceId,160)||null,
      model:short(request.model,160)||null,state:'pending',cohortId:'skydive-'+makeId(),receiptCount:0};
    tasks.set(k,t);
    return good({task:publicTask(t),message:'已提出请求，等待用户在 Skydive 面板选择窗口/执行者并批准。'});
  }

  function bindWorker(l,run) {
    if (!l || current!==l || !valid(l) || l.revoked || !l.task || !run?.childSessionId || !run?.subagentId ||
        run.parentSessionId!==l.owner || run.targetInstanceId!==l.task.targetInstanceId || run.cohortId!==l.task.cohortId) return false;
    if (l.actor && l.actor!==run.childSessionId) return false;
    l.actor=run.childSessionId; l.state='active';l.task.actorSessionId=l.actor;l.task.subagentId=run.subagentId;l.task.state='running';
    return true;
  }

  async function delegate(sid,input) {
    if(!orchestration) return fail('ORCHESTRATOR_UNAVAILABLE','现有多 CLI 编排服务未启用。');
    let rid=input?.requestId;
    if(!rid) { rid=makeId(); const r=requestDelegation(sid,{...input,requestId:rid});if(!r.ok)return r; }
    const t=tasks.get(taskKey(sid,rid));
    if(!t || t.state!=='pending') return fail('TASK_NOT_PENDING','任务重复或已结束。');
    // The user's UI is the sole authorization entry. A model request is a
    // proposal, not permission to send or bind a worker.
    t.targetInstanceId=short(input.targetInstanceId,160);
    t.model=short(input.model,160)||null;
    if(!t.targetInstanceId) return fail('INVALID_ACTOR','必须选择实际 CLI 实例。');
    t.state='launching';
    let l;
    try {
      const choices=await orchestration.actors(sid);
      if(!choices.some(a=>a.id===t.targetInstanceId))throw new Error('所选 CLI 实例不可用。');
      if(t.state!=='launching')return fail('TASK_CANCELLED','任务已取消。');
      const authorized=await start(sid,input,t);
      if(!authorized.ok){t.state='failed';t.error=authorized.error.message;return authorized;}
      l=current;
      if(!valid(l))throw new Error('授权已失效。');
      const run=await orchestration.delegate(t);
      if(!run || !run.childSessionId || !run.subagentId || run.parentSessionId!==sid || run.targetInstanceId!==t.targetInstanceId || run.cohortId!==t.cohortId) throw new Error('编排器返回的实际执行者不符合请求。');
      t.subagentId=run.subagentId;
      if(!bindWorker(l,run)){
        await orchestration.stop(run.subagentId,'Skydive 用户授权已被撤销').catch(()=>{});
        return fail('TASK_CANCELLED','任务在派发期间已停止。');
      }
      return good({task:publicTask(t),session:publicLease(l),active:true});
    } catch(e){
      if(t.state==='stopped')return fail('TASK_CANCELLED','派发已取消。');
      t.state='failed';t.error=short(e?.message || '派发失败',500);if(l && current===l)await revoke(l,'派发失败');
      return fail('DELEGATE_FAILED',t.error);
    }
  }

  async function taskStatus(sid,requestId) {
    const t=tasks.get(taskKey(sid,requestId));
    if(!t) return fail('TASK_NOT_FOUND','没有此会话的任务请求。');
    if(t.subagentId && ['running','launching','finishing','completed_unverified'].includes(t.state)){
      try{
        const run=await orchestration.result(t.subagentId);
        if(run && run.parentSessionId===sid && run.childSessionId===t.actorSessionId) {
          if(['completed','merged','failed','stopped','cancelled','timeout','timed_out'].includes(run.status)){
            t.state=['completed','merged'].includes(run.status)?'completed_unverified':run.status==='failed'?'failed':'stopped';
            t.summary=short(run.summary,3000);t.error=short(run.error,500)||null;
            if(current?.task===t)await revoke(current,'子任务结束',{settling:true});
          }
        }
      } catch { /* explicit task status remains pending; never report success */ }
    }
    return good({task:publicTask(t)});
  }

  async function cancelTask(sid,requestId){
    const t=tasks.get(taskKey(sid,requestId));if(!t)return fail('TASK_NOT_FOUND','任务不属于该会话。');
    if(terminal(t.state))return good({task:publicTask(t)});
    t.state='stopped';t.error='调用者取消';
    if(current?.task===t)await revoke(current,'任务取消');
    return good({task:publicTask(t)});
  }

  async function event(event) {
    const l=current;
    if(!l||!owns(l,event.sessionId))return;
    if(['session.closing','session.harness_switched','turn.cancelled','turn.failed'].includes(event.type))
      await revoke(l,'会话关闭、切换或终止');
    else if(event.type==='turn.completed' && l.task && l.actor===event.sessionId) {
      // Stop inputs, let the real orchestrator settle. We do not fabricate
      // completion from an event: taskStatus polls actual result.
      l.task.state='finishing';
      await revoke(l,'专职模型回合结束；等待真实编排结果',{settling:true});
      await taskStatus(l.owner,l.task.requestId);
    }
  }

  const timer=setInterval(()=>{
    const l=current;
    if (l && !l.revoked && ['active','awaiting_worker'].includes(l.state) && !valid(l)) void revoke(l,'授权过期或面板离开');
    else if(l&&valid(l)&&!l.busy&&l.annotations.some(a=>a.expiresAt<=now())){
      void clearGuide(l.owner);
    }
  },1000);
  timer.unref?.();
  function uiStatus(sid){if(current?.owner===sid && valid(current))current.lastUiAt=now();return status(sid);}
  async function dispose(){ disposed=true;clearInterval(timer);if(current)await revoke(current,'插件停用');tasks.clear(); }
  return {status,uiStatus,list,start,startLive,steerLive,preview,observe,waitForChange,act,guide,userGuide,clearGuide,stop,requestDelegation,delegate,taskStatus,cancelTask,event,dispose};
}
