import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createBroker} from '../broker.mjs';

const target={id:'window:fixture',title:'Fixture',pid:123,bounds:{x:10,y:20,width:160,height:90}};
const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/3ioAAAAASUVORK5CYII=';
const change='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAAXNSR0IArs4c6QAAAA1JREFUCB1j+P//PwAIAwN+3B/1iwAAAABJRU5ErkJggg==';
function fixture(options={}){
  let dataUrl=png,geometry={...target.bounds},calls=0,stops=0,now=1_000;
  let onExecute=options.execute || (async()=>{dataUrl=change;return {ok:true};});
  const d={async listWindows(){return [target]},async capture(){return {targetId:target.id,width:geometry.width,height:geometry.height,bounds:{...geometry},dataUrl,foreground:true}},
    async execute(...a){calls++;return onExecute(...a)},async stop(){stops++;return {ok:true}},async dispose(){}};
  const broker=createBroker({driverFactory:async()=>d,resolveSession:async sid=>({id:sid,workspaceId:'fixture'}),now:()=>now,...options});
  return {broker,d,setData(v){dataUrl=v},setBounds(v){geometry=v},setTime(v){now=v},get calls(){return calls},get stops(){return stops}};
}
const user='user-session',other='another-session';
const grant=(b,mode='control')=>b.start(user,{targetId:target.id,mode});
const click=(frame,id='a-1')=>({actionId:id,frameId:frame.id,kind:'click',x:42,y:20});
async function withBroker(fn,opts={}){const f=fixture(opts);try{await fn(f)}finally{await f.broker.dispose();}}

test('UI grant, one exclusive device lease, no model image before authorization',()=>withBroker(async f=>{
  assert.equal((await f.broker.observe(user)).error.code,'NO_LEASE');
  assert.equal((await f.broker.list(user)).targets[0].id,target.id);
  assert.equal((await grant(f.broker)).ok,true);
  assert.equal((await f.broker.observe(other)).error.code,'NO_LEASE');
  assert.equal((await f.broker.start(other,{targetId:target.id,mode:'control'})).error.code,'DEVICE_BUSY');
  assert.equal((await f.broker.stop(other)).error.code,'NO_LEASE');
  const a=await f.broker.preview(user);assert.equal(a.ok,true);assert.equal(f.broker.status(user).session.modelFrameId,null);
  const b=await f.broker.observe(user);assert.equal(b.ok,true);assert.equal(f.broker.status(user).session.modelFrameId,b.frame.id);
}));
test('guide-only cannot click, but can provide bounded point and text',()=>withBroker(async f=>{
  await grant(f.broker,'guide');const {frame}=await f.broker.observe(user);
  assert.equal((await f.broker.act(user,click(frame))).error.code,'GUIDE_ONLY');
  assert.equal((await f.broker.guide(user,{kind:'point',frameId:frame.id,x:20,y:3})).ok,true);
  assert.equal((await f.broker.guide(user,{kind:'rect',frameId:frame.id,x:159,y:89,width:20,height:20})).error.code,'OUT_OF_BOUNDS');
  assert.equal((await f.broker.guide(user,{kind:'text',text:'在这里'})).ok,true);
  assert.equal(f.calls,0);assert.equal(f.broker.status(user).annotations.length,2);
}));
test('preflight, actual dispatch and post-observation are separate, actionId not replayed',()=>withBroker(async f=>{
  await grant(f.broker);const {frame}=await f.broker.observe(user);
  const r=await f.broker.act(user,click(frame));assert.equal(r.ok,true);assert.equal(r.receipt.state,'applied');assert.notEqual(r.frame.id,frame.id);assert.equal(r.frame.dataUrl,change);
  assert.equal((await f.broker.act(user,click(frame))).receipt.duplicate,true);
  assert.equal((await f.broker.act(user,click(frame,'other-action'))).error.code,'STALE_FRAME');
  assert.equal(f.calls,1);
}));
test('changed pixel contents and geometry reject stale click before dispatch',()=>withBroker(async f=>{
  await grant(f.broker);const {frame}=await f.broker.observe(user); f.setData(change);
  assert.equal((await f.broker.act(user,click(frame))).error.code,'STALE_FRAME');assert.equal(f.calls,0);
  const next=await f.broker.observe(user);f.setBounds({...target.bounds,x:12});
  assert.equal((await f.broker.act(user,click(next.frame,'a2'))).error.code,'STALE_FRAME');assert.equal(f.calls,0);
}));
test('out of bounds, system shortcuts, unsupported shell all fail before injection',()=>withBroker(async f=>{
  await grant(f.broker);const {frame}=await f.broker.observe(user);
  assert.equal((await f.broker.act(user,{...click(frame),x:160})).error.code,'OUT_OF_BOUNDS');
  assert.equal((await f.broker.act(user,{...click(frame),kind:'key',key:'win+r'})).error.code,'KEY_NOT_ALLOWED');
  assert.equal((await f.broker.act(user,{...click(frame),kind:'shell',command:'nope'})).error.code,'ACTION_UNSUPPORTED');
  assert.equal(f.calls,0);
}));
test('stopping in-flight action revokes lease before pending driver reply; no replay',()=>withBroker(async f=>{
  let release,started;const ready=new Promise(r=>started=r);
  f.d.execute=async()=>{started();await new Promise(r=>release=r);return {ok:true}};
  await grant(f.broker);const {frame}=await f.broker.observe(user);
  const work=f.broker.act(user,click(frame));await ready;
  assert.equal((await f.broker.stop(user)).ok,true);
  release();assert.equal((await work).error.code,'ACTION_UNKNOWN');
  assert.equal((await f.broker.act(user,click(frame))).error.code,'NO_LEASE');
}));
test('unknown driver reply stops and subsequent attempts cannot replay',()=>withBroker(async f=>{
  f.d.execute=async()=>{throw new Error('lost ACK')};
  await grant(f.broker);const {frame}=await f.broker.observe(user);
  assert.equal((await f.broker.act(user,click(frame))).error.code,'ACTION_UNKNOWN');
  assert.equal((await f.broker.act(user,click(frame))).error.code,'NO_LEASE');
}));
test('expired heartbeat and old engine/turn invalidate model and UI frame',()=>withBroker(async f=>{
  await grant(f.broker);await f.broker.observe(user); f.setTime(30_000);
  assert.equal((await f.broker.observe(user)).error.code,'NO_LEASE');
  assert.equal((await f.broker.preview(user)).error.code,'NO_LEASE');
}));
test('stop unconfirmed blocks another window lease',()=>withBroker(async f=>{
  await grant(f.broker);f.d.stop=async()=>({ok:false,error:{message:'still running'}});
  assert.equal((await f.broker.stop(user)).error.code,'STOP_UNCONFIRMED');
  assert.equal((await grant(f.broker)).error.code,'DEVICE_BUSY');
}));
test('delegate proposal never grants; user approves exact actual child, parent cannot act',async()=>{
  let task,stopped=0;
  const orchestration={actors:async()=>[{id:'cli-b',title:'B'}],delegate:async t=>{task=t;return {subagentId:'worker-1',childSessionId:'child-1',parentSessionId:t.parent,cohortId:t.cohortId,targetInstanceId:t.targetInstanceId}},
    result:async()=>({parentSessionId:user,childSessionId:'child-1',status:'completed',summary:'Observed fixture result'}),stop:async()=>{stopped++}};
  await withBroker(async f=>{
    assert.equal(f.broker.requestDelegation(user,{requestId:'r1',objective:'点击测试按钮'}).task.state,'pending');
    assert.equal((await f.broker.observe(user)).error.code,'NO_LEASE');
    const r=await f.broker.delegate(user,{requestId:'r1',targetInstanceId:'cli-b',targetId:target.id,mode:'control'});
    assert.equal(r.ok,true);assert.equal(task.targetInstanceId,'cli-b');assert.equal(r.task.actorSessionId,'child-1');
    assert.equal((await f.broker.observe(user)).error.code,'NO_LEASE');
    assert.equal((await f.broker.observe(other)).error.code,'NO_LEASE');
    assert.equal((await f.broker.observe('child-1')).ok,true);
    assert.equal((await f.broker.taskStatus(other,'r1')).error.code,'TASK_NOT_FOUND');
    const settled=await f.broker.taskStatus(user,'r1');assert.equal(settled.task.state,'completed_unverified');assert.equal(settled.task.summary,'Observed fixture result');
    assert.equal((await f.broker.observe('child-1')).error.code,'NO_LEASE');assert.equal(stopped,0);
  },{orchestration});
});
test('stop during dispatch race revokes and rejects late returned worker',async()=>{
  let fulfill,invoked,stopped=0;
  const ready=new Promise(r=>invoked=r);
  const orchestration={actors:async()=>[{id:'cli-b'}],delegate:t=>{invoked();return new Promise(r=>fulfill=()=>r({subagentId:'late',childSessionId:'late-child',parentSessionId:t.parent,cohortId:t.cohortId,targetInstanceId:t.targetInstanceId}));},stop:async()=>{stopped++}};
  await withBroker(async f=>{
    const work=f.broker.delegate(user,{objective:'fixture',targetInstanceId:'cli-b',targetId:target.id,mode:'control'});
    await ready;await f.broker.stop(user);fulfill();
    assert.equal((await work).error.code,'TASK_CANCELLED');assert.equal(stopped,1);assert.equal((await f.broker.observe('late-child')).error.code,'NO_LEASE');
  },{orchestration});
});
test('stop while actor enumeration pending prevents any later grant and worker creation',async()=>{
  let release,ready,spawned=0;const started=new Promise(r=>ready=r);
  const orchestration={actors:()=>{ready();return new Promise(r=>release=r)},delegate:async()=>{spawned++}};
  await withBroker(async f=>{
    const work=f.broker.delegate(user,{objective:'test',targetInstanceId:'cli-b',targetId:target.id,mode:'control'});
    await started;assert.equal((await f.broker.stop(user)).ok,true);release([{id:'cli-b'}]);
    assert.equal((await work).error.code,'TASK_CANCELLED');assert.equal(spawned,0);assert.equal((await f.broker.observe(user)).error.code,'NO_LEASE');
  },{orchestration});
});
test('stock host without native image transport cannot grant control even if caller bypasses UI',()=>withBroker(async f=>{
  assert.equal((await grant(f.broker)).error.code,'IMAGE_TRANSPORT_UNAVAILABLE');
  assert.equal((await grant(f.broker,'guide')).ok,true);
  assert.equal(f.broker.status(user).imageTransport,'unavailable');
},{imageTransport:'unavailable'}));

test('preview differential truncates redundant image payload but never refreshes model observation',()=>withBroker(async f=>{
  await grant(f.broker);
  const a=await f.broker.preview(user);assert.equal(a.ok,true);
  const b=await f.broker.preview(user,{sinceFrameId:a.frame.id});
  assert.equal(b.unchanged,true);assert.equal(b.frameId,a.frame.id);assert.equal(b.frame,undefined);
  assert.equal(b.metrics.previewUnchanged,1);assert(b.metrics.previewBytesSaved>0);
  assert.equal(f.broker.status(user).session.modelFrameId,null);
  f.setData(change);const c=await f.broker.preview(user,{sinceFrameId:a.frame.id});
  assert(c.frame);assert.notEqual(c.frame.id,a.frame.id);
}));
test('model unchanged verification reuses actual frame id, returns no redundant image; changed wait returns actual fresh image',()=>withBroker(async f=>{
  await grant(f.broker);
  const a=await f.broker.observe(user);
  f.setTime(1400);
  const b=await f.broker.observe(user,{sinceFrameId:a.frame.id});
  assert.equal(b.unchanged,true);assert.equal(b.frameId,a.frame.id);assert.equal(b.frame,undefined);
  assert.equal(b.verifiedAt,1400);assert.equal(b.session.modelObservedAt,1000);
  const timer=setTimeout(()=>{f.setData(change);f.setTime(1600)},220);
  try{
    const w=await f.broker.waitForChange(user,{frameId:a.frame.id,timeoutMs:1500,pollMs:150});
    assert.equal(w.changed,true);assert.notEqual(w.frame.id,a.frame.id);assert.equal(w.frame.dataUrl,change);
    assert(w.waitedMs>=150);
  }finally{clearTimeout(timer)}
}));
test('wait timeout reports verified unchanged without falsely returning new model image',()=>withBroker(async f=>{
  await grant(f.broker);const a=await f.broker.observe(user);
  const w=await f.broker.waitForChange(user,{frameId:a.frame.id,timeoutMs:1000,pollMs:150});
  assert.equal(w.timedOut,true);assert.equal(w.changed,false);assert.equal(w.frameId,a.frame.id);assert.equal(w.frame,undefined);
}));
test('rapid local preview yields to queued model observation and marks cached response only',()=>withBroker(async f=>{
  await grant(f.broker);const first=await f.broker.preview(user);
  let pending,ready;const began=new Promise(r=>ready=r);const orig=f.d.capture;
  let calls=0;
  f.d.capture=async(...args)=>{calls++;if(calls===1){ready();await new Promise(r=>pending=r)}return orig(...args)};
  const prev=f.broker.preview(user,{sinceFrameId:first.frame.id});await began;
  const obs=f.broker.observe(user);await new Promise(r=>setTimeout(r,10));
  const cached=await f.broker.preview(user,{sinceFrameId:first.frame.id});
  assert.equal(cached.cached,true);assert.equal(cached.frame,undefined);pending();await prev;
  assert.equal((await obs).ok,true);assert.equal(calls,2);
}));
test('stale action returns error plus freshly marked picture; no click and no hidden retry',()=>withBroker(async f=>{
  await grant(f.broker);const a=await f.broker.observe(user);
  f.setData(change);const r=await f.broker.act(user,click(a.frame));
  assert.equal(r.ok,false);assert.equal(r.error.code,'STALE_FRAME');assert.equal(r.needsReplan,true);assert.equal(r.frame.dataUrl,change);assert.equal(r.receipt.state,'rejected');assert.equal(f.calls,0);
  const second=await f.broker.act(user,click(r.frame));assert.equal(second.receipt.duplicate,true);assert.equal(f.calls,0);
}));
test('tile difference gives changed region metadata, raw driver hash list never leaves broker',()=>withBroker(async f=>{
  const orig=f.d.capture; let changed=false;
  f.d.capture=async(...args)=>{
    const raw=await orig(...args);
    const hashes=Array(15).fill('1'.repeat(64));if(changed)hashes[7]='2'.repeat(64);
    return {...raw,tiles:{algorithm:'sha256-rgb-tiles-v1',tileSize:32,columns:5,rows:3,hashes,frameHash:(changed?'b':'a').repeat(64)}};
  };
  await grant(f.broker);const a=await f.broker.observe(user);changed=true;
  const b=await f.broker.observe(user,{sinceFrameId:a.frame.id});
  assert.equal(b.changed,true);assert.equal(b.change.changedTiles,1);assert.equal(b.change.totalTiles,15);assert.deepEqual(b.change.bounds,{x:64,y:32,width:32,height:32});
  assert(!JSON.stringify(b).includes('1'.repeat(64)));assert(!JSON.stringify(b).includes('_signature'));
}));
test('adaptive post-action settlement captures delayed actual change rather than immediate old picture',()=>withBroker(async f=>{
  let clickedAt=null;const sample=f.d.capture;
  f.d.execute=async()=>{clickedAt=performance.now();return {ok:true}};
  f.d.capture=async(...args)=>{if(clickedAt!==null&&performance.now()-clickedAt>=145)f.setData(change);return sample(...args)};
  await grant(f.broker);const a=await f.broker.observe(user);
  const r=await f.broker.act(user,click(a.frame));
  assert.equal(r.ok,true);assert.equal(r.frame.dataUrl,change);assert(['changed_stable','changed_unsettled'].includes(r.settling));assert(r.metrics.lastSettleMs>=145);
}));
test('native overlay confirmation and user point happen only against authorized real preview geometry',()=>withBroker(async f=>{
  let drawn=0,cleared=0;
  f.d.guide=async(t,a)=>{assert.equal(t.id,target.id);assert.equal(a.kind,'point');drawn++;return {ok:true,visible:true}};
  f.d.clearGuide=async()=>{cleared++;return {ok:true}};
  await grant(f.broker,'guide');const a=await f.broker.preview(user);
  assert.equal((await f.broker.userGuide(other,{kind:'point',frameId:a.frame.id,x:20,y:20})).error.code,'NO_LEASE');
  const guide=await f.broker.userGuide(user,{kind:'point',frameId:a.frame.id,x:20,y:20});
  assert.equal(guide.ok,true);assert.equal(guide.annotation.source,'user');assert.equal(guide.session.overlayState,'active');assert.equal(drawn,1);
  f.setData(change);await f.broker.preview(user,{sinceFrameId:a.frame.id});
  assert(cleared>0);assert.equal(f.broker.status(user).annotations.length,0);assert.equal(f.broker.status(user).session.overlayState,'available');assert.equal(f.calls,0);
}));

// Native background observations may detect a human switch and return to the
// old window before the next model/UI RPC arrives. Control is already revoked.
test('native asynchronous stream geometry/occlusion fault revokes lease without another observation',()=>withBroker(async f=>{
  let report;f.d.onStreamFault=cb=>{report=cb;};
  await grant(f.broker);const {frame}=await f.broker.observe(user);
  report('DRIVER_STREAM_TARGET_GEOMETRY_CHANGED');
  assert.equal((await f.broker.act(user,click(frame))).ok,false);
  assert.equal(f.broker.status(user).active,false);assert.equal(f.calls,0);
  assert.equal((await f.broker.stop(user)).ok,true);
}));
test('native preview occlusion revokes control before any model action',()=>withBroker(async f=>{
  await grant(f.broker);const {frame}=await f.broker.observe(user);
  f.d.capture=async()=>{throw Error('DRIVER_TARGET_OCCLUDED');};
  assert.equal((await f.broker.preview(user)).ok,false);
  assert.equal((await f.broker.act(user,click(frame))).ok,false);
  assert.equal(f.broker.status(user).active,false);assert.equal(f.calls,0);
}));

test('unchanged post-action state returns an early real observation, never claims effect',()=>withBroker(async f=>{
  f.d.execute=async()=>({ok:true});
  await grant(f.broker);const a=await f.broker.observe(user);
  const r=await f.broker.act(user,click(a.frame));
  assert.equal(r.receipt.state,'applied');assert.equal(r.frame.dataUrl,png);
  assert.equal(r.settling,'unchanged_pending');assert(r.metrics.lastSettleMs>=200);
}));

function rawPixels(dataUrl=png,hash='1'.repeat(64),extra={}){
  return {dataUrl,targetId:target.id,bounds:{...target.bounds},width:160,height:90,foreground:true,capturedAt:1000,
    tiles:{algorithm:'sha256-rgb-tiles-v1',tileSize:32,columns:5,rows:3,frameHash:hash,hashes:Array(15).fill(hash)},...extra};
}
test('native conditional captures reuse only genuinely verified raw pixel hash and previous image',()=>withBroker(async f=>{
  f.d.capture=async(_t,opts)=>{if(opts.knownFrameHash){assert.equal(opts.knownFrameHash,'1'.repeat(64));return rawPixels(undefined,'1'.repeat(64),{dataUrl:undefined,unchanged:true,tiles:{algorithm:'sha256-rgb-tiles-v1',tileSize:32,columns:5,rows:3,frameHash:'1'.repeat(64)}});}return rawPixels();};
  await grant(f.broker);const o=await f.broker.observe(user);assert(o.ok&&o.frame.dataUrl===png);
  const same=await f.broker.observe(user,{sinceFrameId:o.frame.id});assert(same.ok&&same.unchanged);assert.equal(same.frameId,o.frame.id);assert.equal(same.frame,undefined);assert.equal(same.metrics.nativeConditionalHits,1);
  f.d.capture=async()=>rawPixels(undefined,'2'.repeat(64),{dataUrl:undefined,unchanged:true});
  assert.equal((await f.broker.observe(user,{sinceFrameId:o.frame.id})).ok,false);
  assert.equal((await f.broker.act(user,click(o.frame))).ok,false);assert.equal(f.calls,0);
}));
test('atomic native preflight executes once without a second legacy action or image preflight',()=>withBroker(async f=>{
  let n=0,acted=0,screen=png,hash='1'.repeat(64);
  f.d.capture=async()=>{n++;return rawPixels(screen,hash)};
  f.d.conditionalExecute=async(_t,x)=>{assert.equal(x.expectedFrameHash,'1'.repeat(64));assert.deepEqual(x.expectedBounds,target.bounds);assert.equal(x.action.kind,'click');acted++;screen=change;hash='2'.repeat(64);return {ok:true,preflightMs:10,actionMs:3,verifiedAt:1000}};
  await grant(f.broker);const o=await f.broker.observe(user);const before=n;const r=await f.broker.act(user,click(o.frame));assert.equal(r.receipt.state,'applied');assert.equal(r.frame.dataUrl,change);assert.equal(r.metrics.atomicActions,1);assert.equal(acted,1);assert.equal(f.calls,0);assert.equal(n-before,1);
}));
test('atomic stale acknowledgement returns same native replan image without another capture or input',()=>withBroker(async f=>{
  let pulls=0,conditional=0;f.d.capture=async()=>{pulls++;return rawPixels()};
  f.d.conditionalExecute=async()=>{conditional++;return {ok:false,notStarted:true,stale:true,frame:rawPixels(change,'2'.repeat(64)),preflightMs:6}};
  await grant(f.broker);const o=await f.broker.observe(user);const n=pulls;const r=await f.broker.act(user,click(o.frame));
  assert.equal(r.ok,false);assert.equal(r.error.code,'STALE_FRAME');assert.equal(r.receipt.state,'rejected');assert.equal(r.frame.dataUrl,change);assert.equal(r.metrics.atomicStaleRejects,1);assert.equal(pulls,n);assert.equal(f.calls,0);assert.equal(conditional,1);
}));
test('atomic unknown transport failure revokes, no fallback input or repeated action',()=>withBroker(async f=>{
  f.d.capture=async()=>rawPixels();f.d.conditionalExecute=async()=>{throw Error('socket lost')};
  await grant(f.broker);const a=await f.broker.observe(user);const r=await f.broker.act(user,click(a.frame));assert.equal(r.error.code,'ACTION_UNKNOWN');assert.equal(f.calls,0);assert.equal(f.broker.status(user).active,false);assert.equal((await f.broker.act(user,click(a.frame))).ok,false);
}));
test('opt-in unchanged applied action keeps actual delivered frame id only after full pixel post-verification',()=>withBroker(async f=>{
  f.d.capture=async()=>rawPixels();f.d.conditionalExecute=async()=>({ok:true,verifiedAt:1000});
  await grant(f.broker);const a=await f.broker.observe(user);const r=await f.broker.act(user,{...click(a.frame),reuseUnchanged:true});assert.equal(r.receipt.state,'applied');assert.equal(r.unchanged,true);assert.equal(r.frame,undefined);assert.equal(r.frameId,a.frame.id);assert.equal(r.receipt.observedFrameId,a.frame.id);assert.equal(f.broker.status(user).session.modelFrameId,a.frame.id);
}));

test('optional local stability waiting confirms distinct real frames without delivering intermediate observations',()=>withBroker(async f=>{
  let started=performance.now(),seq=0;f.d.capture=async()=>{const changed=performance.now()-started>=130;
    return rawPixels(changed?change:png,changed?'2'.repeat(64):'1'.repeat(64),{capturedAt:Date.now(),stream:{sequence:++seq,capturedAt:Date.now(),active:true}});};
  await grant(f.broker);const a=await f.broker.observe(user);const pending=f.broker.waitForChange(user,{frameId:a.frame.id,timeoutMs:1500,pollMs:150,stableMs:200});
  await new Promise(r=>setTimeout(r,200));assert.equal(f.broker.status(user).session.modelFrameId,a.frame.id);
  const result=await pending;assert(result.ok&&result.changed);assert.equal(result.settling,'changed_stable');assert.equal(result.frame.dataUrl,change);assert(result.waitedMs>=300);assert.equal(result.metrics.modelImages,2);
},{now:Date.now}));
test('optional action settle interval verifies actual changed stability, default remains first changed frame',()=>withBroker(async f=>{
  let applied=false,seq=0;f.d.capture=async()=>rawPixels(applied?change:png,applied?'2'.repeat(64):'1'.repeat(64),{capturedAt:Date.now(),stream:{sequence:++seq,capturedAt:Date.now(),active:true}});
  f.d.conditionalExecute=async()=>{applied=true;return{ok:true}};
  await grant(f.broker);const a=await f.broker.observe(user);const r=await f.broker.act(user,{...click(a.frame),settleMs:150});
  assert.equal(r.receipt.state,'applied');assert.equal(r.frame.dataUrl,change);assert.equal(r.settling,'changed_stable');assert(r.metrics.lastSettleMs>=150);
},{now:Date.now}));
