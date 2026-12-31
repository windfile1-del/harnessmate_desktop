/** Narrow window-only device API. Broker authorizes the selected target separately. */
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
const py = fileURLToPath(new URL('./x11_driver.py', import.meta.url));
const ps = fileURLToPath(new URL('./RunWindowDriver.ps1', import.meta.url));
const MAX_MESSAGE = 24 * 1024 * 1024;
const keyAliases = {enter:'Enter',return:'Enter',tab:'Tab',escape:'Escape',esc:'Escape',backspace:'Backspace',delete:'Delete',space:'Space',left:'Left',right:'Right',up:'Up',down:'Down',home:'Home',end:'End',pageup:'PageUp',pagedown:'PageDown','ctrl+a':'Ctrl+A','ctrl+l':'Ctrl+L','ctrl+f':'Ctrl+F','ctrl+s':'Ctrl+S','ctrl+z':'Ctrl+Z','ctrl+y':'Ctrl+Y','shift+tab':'Shift+Tab'};
const kinds = new Set(['click','doubleClick','move','scroll','type','key','drag']);
function boundsEqual(a,b) { return !!a && !!b && ['x','y','width','height'].every(k=>Number.isSafeInteger(a[k])&&a[k]===b[k]); }
function checkBounds(b) {
  if (!b || !['x','y','width','height'].every(k=>Number.isSafeInteger(b[k])) ||
      b.width<1 || b.height<1 || b.width*b.height>20_000_000) throw Error('DRIVER_INVALID_BOUNDS');
  return { x:b.x, y:b.y, width:b.width, height:b.height };
}
function targetId(t) {
  if (!t || typeof t.id!=='string' || !/^(win|x11):[a-fA-F0-9]+:[0-9]+:[a-fA-F0-9]+$/.test(t.id)) throw Error('DRIVER_INVALID_TARGET');
  return t.id;
}
function prepareAction(action, b) {
  if(!action||!kinds.has(action.kind))throw Error('DRIVER_INVALID_ACTION');
  const {kind}=action;
  const clean={kind};
  const point=(x,y)=>{if(!Number.isSafeInteger(x)||!Number.isSafeInteger(y)||x<0||y<0||x>=b.width||y>=b.height)throw Error('DRIVER_COORDINATES_OUT_OF_BOUNDS');};
  if(!['type','key'].includes(kind)){point(action.x,action.y); clean.x=action.x;clean.y=action.y;}
  if(kind==='drag'){const x=action.endX??action.toX,y=action.endY??action.toY;point(x,y);clean.toX=x;clean.toY=y;}
  if(kind==='click'||kind==='doubleClick'||kind==='drag'){const button=action.button??'left';if(!['left','right','middle'].includes(button))throw Error('DRIVER_INVALID_BUTTON');clean.button=button;}
  if(kind==='scroll'){const dx=action.dx??0,dy=action.dy??(action.deltaY===undefined?0:Math.sign(action.deltaY)*Math.ceil(Math.abs(action.deltaY)/120));if(!Number.isSafeInteger(dx)||!Number.isSafeInteger(dy)||(!dx&&!dy)||Math.max(Math.abs(dx),Math.abs(dy))>30)throw Error('DRIVER_INVALID_SCROLL');clean.dx=dx;clean.dy=dy;}
  if(kind==='type'){if(typeof action.text!=='string'||!action.text.length||action.text.length>2000||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(action.text))throw Error('DRIVER_INVALID_TEXT');clean.text=action.text;}
  if(kind==='key'){const key=typeof action.key==='string'?action.key.toLowerCase():'';if(!Object.hasOwn(keyAliases,key))throw Error('DRIVER_INVALID_KEY');clean.key=keyAliases[key];}
  return clean;
}
function prepareGuide(annotation,b) {
  if(!annotation||!['point','rect','text'].includes(annotation.kind))throw Error('DRIVER_INVALID_GUIDE');
  const kind=annotation.kind, ttlMs=annotation.ttlMs??10000;
  if(!Number.isSafeInteger(ttlMs)||ttlMs<500||ttlMs>15000)throw Error('DRIVER_INVALID_GUIDE_TTL');
  const x=annotation.x??Math.min(12,b.width-1),y=annotation.y??Math.min(12,b.height-1);
  if(!Number.isSafeInteger(x)||!Number.isSafeInteger(y)||x<0||y<0||x>=b.width||y>=b.height)throw Error('DRIVER_COORDINATES_OUT_OF_BOUNDS');
  const clean={kind,x,y,ttlMs};
  if(kind==='rect'){
    const {width,height}=annotation;
    if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<1||height<1||x+width>b.width||y+height>b.height)throw Error('DRIVER_COORDINATES_OUT_OF_BOUNDS');
    clean.width=width;clean.height=height;
  }
  if(annotation.text!==undefined){
    if(typeof annotation.text!=='string'||annotation.text.length>160||/[\x00-\x1f\x7f]/.test(annotation.text))throw Error('DRIVER_INVALID_GUIDE_TEXT');
    clean.text=annotation.text;
  }
  if(kind==='text'&&!clean.text?.trim())throw Error('DRIVER_INVALID_GUIDE_TEXT');
  return clean;
}
function validateTiles(t,b,includeTiles) {
  if(!t||t.algorithm!=='sha256-rgb-tiles-v1'||t.tileSize!==32||t.columns!==Math.ceil(b.width/32)||t.rows!==Math.ceil(b.height/32)||!/^([0-9a-f]{64})$/.test(t.frameHash))throw Error('DRIVER_INVALID_TILE_METADATA');
  if(includeTiles&&(!Array.isArray(t.hashes)||t.hashes.length!==t.columns*t.rows||!t.hashes.every(h=>typeof h==='string'&&/^[0-9a-f]{64}$/.test(h))))throw Error('DRIVER_INVALID_TILE_METADATA');
  return {algorithm:t.algorithm,tileSize:t.tileSize,columns:t.columns,rows:t.rows,frameHash:t.frameHash,...(includeTiles?{hashes:t.hashes}: {})};
}
const hexFrameHash=h=>typeof h==='string'&&/^[0-9a-f]{64}$/.test(h);
function validateFrame(r,id,includeTiles,knownFrameHash) {
  const unchanged=r?.unchanged===true;
  if(r?.targetId!==id||
      (unchanged?(!hexFrameHash(knownFrameHash)||r.dataUrl!==undefined||r.tiles?.frameHash!==knownFrameHash||
        r.stream?.encodingSkipped!==true||r.stream?.encodeMs!==0):
        (typeof r.dataUrl!=='string'||!/^data:image\/(png|jpeg);base64,/.test(r.dataUrl)||r.dataUrl.length>2_796_260)))
      throw Error('DRIVER_INVALID_FRAME');
  const bounds=checkBounds(r.bounds);
  if(r.width!==bounds.width||r.height!==bounds.height||r.foreground!==true)throw Error('DRIVER_INVALID_FRAME_GEOMETRY');
  const {pointer,tiles,...result}=r;
  if(!pointer||!Number.isSafeInteger(pointer.x)||!Number.isSafeInteger(pointer.y))throw Error('DRIVER_INVALID_POINTER_STATE');
  return {frame:{...result,bounds,tiles:validateTiles(tiles,bounds,includeTiles&&!unchanged)},pointer};
}
export function createDriver({ctx,workspaceId,platform=process.platform,testConfig,timeoutMs=20000}={}) {
  if(platform!==process.platform||!['win32','linux'].includes(platform))throw Error('DRIVER_UNSUPPORTED_PLATFORM');
  if(!ctx?.runtime?.spawnCli||!workspaceId)throw Error('DRIVER_MANAGED_PROCESS_REQUIRED');
  const command=platform==='win32'?'powershell.exe':'python3';
  const args=platform==='win32'?['-NoLogo','-NoProfile','-Mta','-NonInteractive','-File',ps]:['-u',py];
  if(platform==='linux'&&testConfig?.display) {
    if(!/^(?:127\.0\.0\.1)?:\d{1,4}(\.\d+)?$/.test(testConfig.display))throw Error('DRIVER_INVALID_TEST_DISPLAY');
    args.push('--display',testConfig.display);
    if(testConfig.xauthority) {
      if(typeof testConfig.xauthority!=='string'||!testConfig.xauthority.startsWith('/')||/[\r\n\x00]/.test(testConfig.xauthority))throw Error('DRIVER_INVALID_TEST_AUTH');
      args.push('--xauthority',testConfig.xauthority);
    }
  }
  let proc,starting,closed=false,pending,buffer='',bound,latest,modelPointer,atomicAnchor=false,lastError,cleanup,exited=false,terminating,activeStream,pushedFrame,streamFault;
  const streamFaultListeners=new Set();
  function bounded(p,ms) {
    let timer;
    return Promise.race([p,new Promise(resolve=>{timer=setTimeout(()=>resolve(false),ms);})]).finally(()=>clearTimeout(timer));
  }
  async function terminateNative() {
    if(!proc)return true;
    if(exited)return true;
    if(terminating)return terminating;
    terminating=(async()=>{
      // Subscribe to wait before kill; a transport may remove the native handle
      // immediately upon exit, but the SDK's wait/onExit confirms termination.
      const waited=Promise.resolve().then(()=>proc.wait()).then(()=>{exited=true;return true;},()=>false);
      void Promise.resolve().then(()=>proc.closeStdin()).catch(()=>{});
      // Give the current bounded input sequence a short chance to release
      // its own paired key/button events and leave on EOF. No further input
      // request can be admitted once closed.
      if(exited||await bounded(waited,350))return true;
      const killed=Promise.resolve().then(()=>proc.kill('SIGTERM')).then(()=>true,()=>false);
      await bounded(killed,4500);
      const confirmed=exited||await bounded(waited,4500);
      return !!confirmed||exited;
    })();
    const result=await terminating;if(!result)terminating=undefined;return result;
  }
  async function finalize() {
    // A late managed spawn cannot escape revocation: after acquisition the
    // start path below immediately terminates it if closed.
    if(starting) {
      const settled=await bounded(starting.then(()=>true,()=>true),4500);
      if(!settled&&!proc)return {ok:false,error:'DRIVER_START_STOP_UNCONFIRMED'};
    }
    const done=await terminateNative();
    return done?{ok:true}:{ok:false,error:'DRIVER_EXIT_UNCONFIRMED'};
  }
  function fail(e) {
    if(!closed)lastError=e instanceof Error?e:Error(String(e));
    closed=true;latest=undefined;modelPointer=undefined;atomicAnchor=false;activeStream=undefined;pushedFrame=undefined;
    if(pending){clearTimeout(pending.timer);pending.reject(lastError);pending=null;}
    if(!cleanup)cleanup=finalize().catch(()=>({ok:false,error:'DRIVER_EXIT_UNCONFIRMED'}));
    return cleanup;
  }
  async function start() {
    if(closed)throw lastError??Error('DRIVER_STOPPED');
    if(proc)return;
    if(starting)return starting;
    starting=(async()=>{
      const p=await ctx.runtime.spawnCli({command,args,cwdWorkspaceId:workspaceId});
      proc=p;
      // Only structured replies are logged by the parent; never log raw frame or text.
      p.onStderr(()=>{});
      p.onExit(()=>{exited=true;void fail(Error('DRIVER_HELPER_EXITED'));});
      if(closed){await terminateNative();throw Error('DRIVER_STOPPED');}
      p.onStdout(chunk=>{
        if(closed)return;
        buffer+=String(chunk);
        if(buffer.length>MAX_MESSAGE){void fail(Error('DRIVER_RESPONSE_TOO_LARGE'));return;}
        for(let i;(i=buffer.indexOf('\n'))>=0;){
          const line=buffer.slice(0,i);buffer=buffer.slice(i+1);
          if(!line.trim())continue;
          try{
            const msg=JSON.parse(line);
            if(msg.fatal){void fail(Error(String(msg.fatal).slice(0,500)));return;}
            if(msg.event==='streamFrame'||msg.event==='streamState'){
              // The native stream never grants an action frame. It sends one
              // low-rate image at most per second; stale stream generations
              // and all messages after revoke are dropped.
              if(!activeStream||msg.streamId!==activeStream.id)continue;
              if(msg.event==='streamState'){
                if(msg.stream?.active!==true){
                  activeStream=undefined;pushedFrame=undefined;
                  if(typeof msg.stream?.error==='string'&&msg.stream.error){
                    streamFault=msg.stream.error.slice(0,300);latest=undefined;modelPointer=undefined;atomicAnchor=false;
                    for(const listener of streamFaultListeners)try{listener(streamFault);}catch{}
                  }
                }
                continue;
              }
              if(!activeStream.pushContextFrames)throw Error('DRIVER_UNEXPECTED_STREAM_IMAGE');
              const {frame}=validateFrame(msg.frame,activeStream.target,false);
              if(frame.stream?.active!==true||!Number.isSafeInteger(frame.stream?.sequence)||!Number.isFinite(frame.stream?.capturedAt))throw Error('DRIVER_INVALID_STREAM_FRAME');
              if(!pushedFrame||frame.stream.sequence>pushedFrame.stream.sequence)pushedFrame=frame;
              continue;
            }
            if(!pending||msg.id!==pending.id){void fail(Error('DRIVER_RESPONSE_MISMATCH'));return;}
            const p=pending;pending=null;clearTimeout(p.timer);
            if(msg.error)p.reject(Error(String(msg.error).slice(0,500)));else p.resolve(msg.result);
          }catch(e){void fail(Error('DRIVER_INVALID_RESPONSE'));return;}
        }
      });
    })().catch(e=>{void fail(e);throw e;});
    return starting;
  }
  async function request(op,data={}) {
    await start();
    if(closed)throw lastError??Error('DRIVER_STOPPED');
    if(pending)throw Error('DRIVER_BUSY');
    const id=randomUUID();
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>fail(Error('DRIVER_TIMEOUT')),Math.max(1000,Math.min(60000,timeoutMs)));
      pending={id,resolve,reject,timer};
      void Promise.resolve(proc.writeStdin(JSON.stringify({id,op,...data})+'\n')).catch(e=>fail(e));
    });
  }
  function bind(t) {const id=targetId(t);if(bound&&bound!==id)throw Error('DRIVER_TARGET_CHANGED');bound=id;return id;}
  return {
    async listWindows(){const r=await request('list');if(!Array.isArray(r))throw Error('DRIVER_INVALID_WINDOW_LIST');return r.slice(0,200).filter(t=>{try{targetId(t);checkBounds(t.bounds);return typeof t.title==='string';}catch{return false;}});},
    async capture(target,{markModel=false,verifyPreviousPointer=false,includeTiles=false,preferStream=false,knownFrameHash}={}){
      const id=bind(target);latest=undefined;const priorAnchor=atomicAnchor;atomicAnchor=false;
      if(streamFault)throw Error(streamFault);
      if(verifyPreviousPointer&&!modelPointer)throw Error('DRIVER_OBSERVE_FIRST');
      if(knownFrameHash!==undefined&&!hexFrameHash(knownFrameHash))throw Error('DRIVER_INVALID_FRAME_HASH');
      const r=await request('capture',{targetId:id,includeTiles:includeTiles===true,markModel:markModel===true,includeElements:markModel===true&&!verifyPreviousPointer,preferStream:preferStream===true,...(verifyPreviousPointer?{expectedPointer:modelPointer}:{}),...(knownFrameHash!==undefined?{knownFrameHash}:{})});
      const {frame,pointer}=validateFrame(r,id,includeTiles===true,knownFrameHash);
      if(frame.unchanged===true&&(!Number.isFinite(frame.stream?.capturedAt)||frame.stream.delivery!==(preferStream?'cached':'fresh')))throw Error('DRIVER_INVALID_FRAME_TIME');
      if(preferStream&&frame.stream?.delivery==='cached'){
        const age=Date.now()-frame.stream.capturedAt;
        if(!Number.isFinite(age)||age>500||age< -1000)throw Error('DRIVER_STREAM_STALE');
      }
      if(markModel)modelPointer=pointer;atomicAnchor=markModel===true||priorAnchor;
      // A cached conditional observation carries no new image and cannot
      // authorize the legacy execute path without a real fresh preflight.
      latest=frame.unchanged===true&&preferStream?undefined:frame.bounds;
      return frame;
    },
    async startStream(target,{fps=8,pushContextFrames=true}={}){
      const id=bind(target);
      if(!Number.isSafeInteger(fps)||fps<1||fps>12)throw Error('DRIVER_INVALID_STREAM_FPS');
      if(typeof pushContextFrames!=='boolean')throw Error('DRIVER_INVALID_STREAM_PUSH_MODE');
      const streamId=randomUUID();atomicAnchor=false;activeStream={id:streamId,target:id,pushContextFrames};pushedFrame=undefined;
      try {
        const r=await request('streamStart',{targetId:id,fps,streamId,pushContextFrames});
        if(r?.ok!==true||r.stream?.active!==true||r.stream.pushContextFrames!==pushContextFrames||activeStream?.id!==streamId)throw Error(streamFault||'DRIVER_STREAM_NOT_READY');
        streamFault=undefined;return r;
      }catch(e){activeStream=undefined;pushedFrame=undefined;throw e;}
    },
    latestStreamFrame(target){
      const id=targetId(target);
      if(closed||streamFault||!activeStream||activeStream.target!==id||!pushedFrame)return null;
      const ageMs=Math.max(0,Date.now()-pushedFrame.stream.capturedAt);
      // Context only. Model actions must use an explicit markModel capture
      // and a fresh preflight, not this asynchronously delivered frame.
      if(ageMs>1500)return null;
      return {...pushedFrame,contextOnly:true,stream:{...pushedFrame.stream,ageMs}};
    },
    onStreamFault(listener){
      if(typeof listener!=='function')throw Error('DRIVER_INVALID_FAULT_LISTENER');
      streamFaultListeners.add(listener);
      if(streamFault)try{listener(streamFault);}catch{}
      return ()=>streamFaultListeners.delete(listener);
    },
    async streamStatus(target){
      const id=bind(target);
      const r=await request('streamStatus',{targetId:id});
      if(r?.ok!==true)throw Error('DRIVER_STREAM_UNAVAILABLE');
      return r;
    },
    async stopStream(target){
      const id=bind(target);
      if(closed)return {ok:exited||!proc,stream:{active:false},...(proc&&!exited?{error:'DRIVER_EXIT_UNCONFIRMED'}:{})};
      activeStream=undefined;pushedFrame=undefined;latest=undefined;atomicAnchor=false;
      const r=await request('streamStop',{targetId:id});
      return r?.ok===true?r:{ok:false,error:'DRIVER_STREAM_STOP_UNCONFIRMED'};
    },
    async guide(target,annotation){
      try{
        const id=bind(target);
        if(streamFault)throw Error(streamFault);
        if(!latest)throw Error('DRIVER_OBSERVE_FIRST');
        const clean=prepareGuide(annotation,latest);
        const r=await request('guide',{targetId:id,bounds:latest,annotation:clean});
        if(r?.ok!==true||r.visible!==true)throw Error('DRIVER_OVERLAY_UNAVAILABLE');
        return {ok:true,visible:true,platform:r.platform||platform};
      }catch(e){return {ok:false,visible:false,error:String(e?.message??e).slice(0,300)};}
    },
    async clearGuide(target){
      try{
        if(closed)return {ok:exited||!proc,visible:false,...(proc&&!exited?{error:'DRIVER_EXIT_UNCONFIRMED'}:{})};
        if(!proc&&!starting)return {ok:true,visible:false};
        const id=targetId(target);
        if(bound&&bound!==id)throw Error('DRIVER_TARGET_CHANGED');
        const r=await request('clearGuide',{targetId:id});
        return r?.ok===true?{ok:true,visible:false}:{ok:false,visible:false,error:'DRIVER_OVERLAY_CLEAR_UNCONFIRMED'};
      }catch(e){return {ok:false,error:String(e?.message??e).slice(0,300)};}
    },
    /** Read-and-compare the real pixels and dispatch in one native command.
     * No repeat on timeout/unknown input effect. The broker owns the model's
     * acknowledged image hash and lease; native always acquires fresh pixels.
     */
    async conditionalExecute(target,{expectedFrameHash,expectedBounds,action}={}){
      const id=bind(target);
      if(streamFault)throw Error(streamFault);
      if(!modelPointer||!atomicAnchor)throw Error('DRIVER_OBSERVE_FIRST');
      if(!hexFrameHash(expectedFrameHash))throw Error('DRIVER_INVALID_FRAME_HASH');
      const b=checkBounds(expectedBounds);
      if(action?.expectedBounds&&!boundsEqual(action.expectedBounds,b))throw Error('DRIVER_STALE_FRAME');
      const clean=prepareAction(action,b),expectedPointer=modelPointer;
      latest=undefined;modelPointer=undefined;atomicAnchor=false;
      const r=await request('conditionalExecute',{targetId:id,bounds:b,expectedFrameHash,expectedPointer,action:clean});
      if(r?.ok===true&&r.targetId===id&&Number.isFinite(r.preflightMs)&&Number.isFinite(r.actionMs)&&Number.isFinite(r.verifiedAt))return r;
      if(r?.ok===false&&r.notStarted===true&&Number.isFinite(r.preflightMs)){
        if(r.stale===true){
          const {frame,pointer}=validateFrame(r.frame,id,true);
          if(!boundsEqual(frame.bounds,b)||frame.tiles.frameHash===expectedFrameHash||
             !Number.isFinite(frame.stream?.capturedAt)||Date.now()-frame.stream.capturedAt>2000||
             frame.stream.delivery!=='fresh')throw Error('DRIVER_INVALID_STALE_ACTION_FRAME');
          modelPointer=pointer;atomicAnchor=true;
          // The stale result is a genuine replan image, not authorization
          // for the old two-request legacy execute route.
          return {...r,frame};
        }
        if(typeof r.error==='string'&&r.error.startsWith('DRIVER_'))return {...r,error:r.error.slice(0,300)};
      }
      throw Error('DRIVER_UNCERTAIN_RESULT');
    },
    async execute(target,action){
      const id=bind(target);
      if(streamFault)throw Error(streamFault);
      if(!latest)throw Error('DRIVER_OBSERVE_FIRST');
      if(action.expectedBounds&&!boundsEqual(action.expectedBounds,latest))throw Error('DRIVER_STALE_FRAME');
      const b=latest;
      const clean=prepareAction(action,b);
      latest=undefined;modelPointer=undefined;atomicAnchor=false; // Always require another observation after a write, including uncertain failures.
      const result=await request('execute',{targetId:id,bounds:b,action:clean});
      if(result?.ok!==true||result.targetId!==id)throw Error('DRIVER_UNCERTAIN_RESULT');
      return result;
    },
    async stop(){const prior=!!cleanup;const result=await fail(Error('DRIVER_STOPPED'));return result.ok||!prior?result:exited?{ok:true}:finalize();},
    async dispose(){const prior=!!cleanup;const result=await fail(Error('DRIVER_DISPOSED'));return result.ok||!prior?result:exited?{ok:true}:finalize();}
  };
}
