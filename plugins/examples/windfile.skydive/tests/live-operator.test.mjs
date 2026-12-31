import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createBroker} from '../broker.mjs';
import {createLiveOperator} from '../live-operator.mjs';

const PNG_A='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/3ioAAAAASUVORK5CYII=';
const PNG_B='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAAXNSR0IArs4c6QAAAA1JREFUCB1j+P//PwAIAwN+3B/1iwAAAABJRU5ErkJggg==';
const target={id:'fixture-window',title:'safe',bounds:{x:20,y:30,width:100,height:80}};
const user='owner-test';
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,timeout=4000){const end=Date.now()+timeout;do{const r=fn();if(r)return r;await pause(10)}while(Date.now()<end);throw Error('fixture timeout');}

function fixture({actionDelay=210,onFirstAnchor,autoFinish=false,actionBehavior}={}){
 let cb,operator,stopped=false,closed=false,acting=false,applied=0,screen=PNG_A,seq=0,actorCalls=0;
 const sent=[],responses=[],anchors=[];
 const raw=()=>({dataUrl:screen,width:100,height:80,bounds:{...target.bounds},targetId:target.id,foreground:true,capturedAt:Date.now(),
   stream:{active:true,sequence:++seq,captured:seq,capturedAt:Date.now(),targetFps:8,ageMs:0}});
 const driver={listWindows:async()=>[target],
  startStream:async()=>({ok:true,active:true,targetFps:8}),
  latestStreamFrame:()=>stopped?null:raw(),
  capture:async()=>raw(),
  async execute(){
   actorCalls++;acting=true;
   try{
    await pause(actionDelay);
    if(stopped)throw Error('stopped');
    screen=PNG_B;applied++;return {ok:true};
   }finally{acting=false}
  },
  async stop(){stopped=true;return {ok:true}},async dispose(){}};
 const transport={
  async connect({onEvent}){cb=onEvent;cb({type:'ready'});},
  async sendVideo({frameId,dataUrl}){if(closed)throw Error('closed');sent.push({frameId,dataUrl,acting,at:Date.now()});return {sent:true,frameId,sentAt:Date.now()};},
  async sendText(value){
    const m=/ACTION FRAME ([^\s|]+) /m.exec(value);
    if(m){anchors.push(m[1]);if(anchors.length===1){onFirstAnchor?.(m[1],ev=>cb(ev));}}
    return true;
  },
  async sendToolResult({id,name,result}){
    responses.push({id,name,result});
    actionBehavior?.({id,name,result},ev=>cb(ev));
    if(autoFinish&&name==='computer_action'&&result.receipt?.state==='applied'){
      // Provider demo completion, does not pretend actual app evaluator.
      setTimeout(()=>cb({type:'toolCall',name:'finish',id:'finish-1',args:{summary:'Fixture action returned applied.'}}),30);
    }
    return true;
  },
  async close(){closed=true;}
 };
 const broker=createBroker({driverFactory:async()=>driver,resolveSession:async id=>({id,workspaceId:'fixture-ws'}),
  imageTransport:'unavailable',liveCapability:{available:true,provider:'gemini-live',maxInputFps:1},
  liveFactory:options=>{operator=createLiveOperator({...options,transport,frameIntervalMs:50,maxDurationMs:5000});return operator}});
 const start=(extra={})=>broker.startLive(user,{provider:'gemini-live',model:'gemini-live-1',apiKey:'FIXTURE_NOT_REAL_KEY',objective:'Click test button once',targetId:target.id,mode:'control',consent:true,...extra});
 return {broker,start,sent,responses,anchors,emit:ev=>cb(ev),get actorCalls(){return actorCalls},get applied(){return applied},get closed(){return closed},get stopped(){return stopped},get operator(){return operator}};
}
const call=(frameId,id='c1')=>({type:'toolCall',id,name:'computer_action',args:{frameId,kind:'click',x:20,y:30}});

test('Live default disabled and explicit consent/API key required, no driver or provider launched',async()=>{
 let creates=0;
 const b=createBroker({driverFactory:async()=>{creates++;throw Error('no')},resolveSession:async()=>({}),imageTransport:'unavailable'});
 try{
  const r=await b.startLive(user,{provider:'gemini-live',objective:'test',model:'gemini-live-1',targetId:target.id,mode:'control',consent:true});
  assert.equal(r.error.code,'LIVE_UNAVAILABLE');assert.equal(creates,0);
 }finally{await b.dispose()}
 const f=fixture();
 try{
  assert.equal((await f.start({apiKey:''})).error.code,'LIVE_CONSENT_REQUIRED');
  assert.equal((await f.start({consent:false})).error.code,'LIVE_CONSENT_REQUIRED');
  assert.equal(f.sent.length,0);assert.equal(f.actorCalls,0);assert.equal(f.operator,undefined);
 }finally{await f.broker.dispose()}
});

test('continuous input supplies real frame data during simulated pending action; only anchored frame can inject',async()=>{
 const f=fixture({autoFinish:true,onFirstAnchor:(id,emit)=>setTimeout(()=>emit(call(id)),30)});
 try{
  assert.equal((await f.start()).ok,true);
  assert.equal((await f.broker.observe(user)).error.code,'NO_LEASE'); // ordinary CLI cannot inherit live actor lease
  await until(()=>f.broker.status(user).session?.live?.state==='completed_unverified');
  assert.equal(f.applied,1);assert.equal(f.actorCalls,1);assert(f.sent.length>=3);
  assert(f.sent.some(x=>x.acting),'continuous frame should reach transport during simulated action wait');
  assert(f.responses.some(r=>r.name==='computer_action'&&r.result.receipt.state==='applied'));
  assert(f.broker.status(user).session?.live?.contextFramesSent>=1);
  assert(f.closed);assert.equal(f.broker.status(user).active,false);
  const sentBefore=f.sent.length;await pause(100);assert.equal(f.sent.length,sentBefore);
 }finally{await f.broker.dispose()}
});

test('unknown frame ID and duplicate provider tool ID never click; connection stops safely on repeat',async()=>{
 const f=fixture({onFirstAnchor:(_id,emit)=>setTimeout(()=>emit(call('unseen','invalid1')),20)});
 try{
  await f.start();await until(()=>f.responses.find(x=>x.id==='invalid1'));
  assert.equal(f.responses[0].result.error.code,'FRAME_ANCHOR_REQUIRED');assert.equal(f.applied,0);
  f.emit(call('unseen','invalid1'));
  await until(()=>!f.broker.status(user).active);assert.equal(f.applied,0);assert(f.closed);
 }finally{await f.broker.dispose()}
});
test('provider cancellation of in-flight tool revokes Live device lease; no later action',async()=>{
 const f=fixture({actionDelay:250,onFirstAnchor:(id,emit)=>setTimeout(()=>emit(call(id,'cancel-me')),20)});
 try{
  await f.start();await until(()=>f.actorCalls===1);
  f.emit({type:'toolCancel',ids:['cancel-me']});await until(()=>!f.broker.status(user).active);
  await pause(300);assert.equal(f.applied,0);assert(f.closed);assert(f.stopped);
  assert.equal((await f.broker.observe(user)).error.code,'NO_LEASE');
 }finally{await f.broker.dispose()}
});
test('user Stop closes Live sender before any delayed model input can apply; no reconnect',async()=>{
 const f=fixture({onFirstAnchor:(id,emit)=>setTimeout(()=>emit(call(id,'late')),170)});
 try{
  await f.start();await until(()=>f.anchors.length);
  await f.broker.stop(user);const n=f.sent.length;await pause(250);
  assert.equal(f.applied,0);assert.equal(f.sent.length,n);assert(f.closed);assert.equal(f.broker.status(user).active,false);
 }finally{await f.broker.dispose()}
});
