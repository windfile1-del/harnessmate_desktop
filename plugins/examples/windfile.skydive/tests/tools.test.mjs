import test from 'node:test';
import assert from 'node:assert/strict';
import { registerTools } from '../tools.mjs';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC';
const IMAGE = `data:image/png;base64,${PNG}`;
const metaA = { sessionId:'s-one', workspaceId:'ws' };
const metaB = { sessionId:'s-two', workspaceId:'ws' };
const frame = (id = 'f1', dataUrl = IMAGE) => ({ id, dataUrl, width:2,height:2, bounds:{ x:0,y:0,width:2,height:2 },targetId:'window',capturedAt:42 });
const action = (frameId = 'f1', actionId = 'a1') => ({actionId,frameId,kind:'click',x:1,y:1,button:'left'});
function fixture(imageFeature = true) {
  const tools = new Map(), calls = [];
  const results = { observe:{ok:true,frame: frame()}, wait:{ok:true,changed:true,frame:frame('f3')}, act:{ok:true,frame:frame('f2'),receipt:{actionId:'a1',state:'applied'}} };
  const broker = {
    status: async s => (calls.push(['status',s]), {ok:true,active:true,token:'do-not-expose',session:{leaseId:'private-lease'}}),
    observe: async (s,i) => (calls.push(['observe',s,i]), results.observe),
    waitForChange: async (s,i) => (calls.push(['wait',s,i]),results.wait),
    act: async (s,i) => (calls.push(['act',s,i]),results.act),
    guide: async (s,i) => (calls.push(['guide',s,i]),{ok:true,annotation:i}),
    requestDelegation: async (s,i) => (calls.push(['delegate',s,i]),{ok:true,task:{requestId:i.requestId,state:'pending'}}),
    taskStatus: async (s,r) => (calls.push(['taskStatus',s,r]),{ok:true,task:{requestId:r,state:'running'}}),
    cancelTask: async (s,r) => (calls.push(['cancelTask',s,r]),{ok:true,task:{requestId:r,state:'stopped'}}),
  };
  const dispose = registerTools({api:{has: name => imageFeature && name === 'tools.model.content.v1'},tools:{register(tool){tools.set(tool.name,tool);return()=>tools.delete(tool.name);}}},broker);
  return { tools, calls, results, dispose, invoke:(name,input,meta=metaA)=>tools.get('skydive_'+name).handler(input,meta) };
}
function body(result) { return JSON.parse(typeof result === 'string' ? result : result.content[0].text); }

test('model tools use trusted host session; never acquire or expose a lease',async()=>{
  const f=fixture();
  assert.deepEqual([...f.tools.keys()].sort(),['skydive_status','skydive_observe','skydive_wait_for_change','skydive_action','skydive_guide','skydive_delegate','skydive_task_status','skydive_cancel_task'].sort());
  assert.equal(body(await f.invoke('status',{sessionId:metaB.sessionId})).error.code,'INVALID_ARGUMENTS');
  assert.equal(body(await f.invoke('status',{},{})).error.code,'NO_TRUSTED_SESSION');
  assert.equal(f.calls.length,0);
  const status=await f.invoke('status',{},metaA);
  assert.equal(body(status).active,true);
  assert.deepEqual(f.calls,[['status','s-one']]);
  assert.ok(!JSON.stringify(status).includes('do-not-expose'));
  assert.ok(!JSON.stringify(status).includes('private-lease'));
  f.dispose(); assert.equal(f.tools.size,0);
});

test('native observation carries real MCP bytes separately, action and post-state are scoped to its observed frame',async()=>{
  const f=fixture();
  assert.equal(body(await f.invoke('action',action())).error.code,'OBSERVATION_REQUIRED');
  const obs=await f.invoke('observe',{});
  assert.deepEqual(obs.content[1],{type:'image',mimeType:'image/png',data:PNG});
  assert.equal(body(obs).frame.id,'f1'); assert.equal(body(obs).imageDelivery,'native_mcp_image');
  assert.ok(!obs.content[0].text.includes(PNG)); assert.equal(body(obs).frame.dataUrl,undefined);
  assert.equal(body(await f.invoke('action',action(),metaB)).error.code,'OBSERVATION_REQUIRED');
  assert.equal(body(await f.invoke('action',{...action(),sessionId:'s-two'})).error.code,'INVALID_ARGUMENTS');
  assert.equal(body(await f.invoke('action',{actionId:'a1',frameId:'f1',kind:'key',key:'ctrl+v'})).error.code,'INVALID_ARGUMENTS');
  const applied=await f.invoke('action',action());
  assert.equal(body(applied).receipt.state,'applied'); assert.equal(body(applied).frame.id,'f2');
  assert.deepEqual(applied.content[1],obs.content[1]);
  assert.equal(f.calls.filter(c=>c[0]==='act').length,1);
  assert.equal(body(await f.invoke('action',action('f1','a2'))).error.code,'OBSERVATION_REQUIRED');
  assert.equal(body(await f.invoke('guide',{kind:'point',frameId:'f2',x:1,y:1})).ok,true);
  f.results.act={ok:true,receipt:{state:'applied'},warning:'No post image'};
  await f.invoke('action',{actionId:'a2',frameId:'f2',kind:'scroll',x:1,y:1,dx:0,dy:2});
  assert.equal(body(await f.invoke('action',action('f2','a3'))).error.code,'OBSERVATION_REQUIRED');
});

test('stock host receives explicit text fallback, no base64 and no blind action or point',async()=>{
  const f=fixture(false); f.results.observe={ok:true,frame:{...frame(),elements:[{id:'e1',label:'Synthetic label'}]}};
  const obs=await f.invoke('observe',{});
  assert.equal(typeof obs,'string'); assert.ok(!obs.includes(PNG));
  assert.equal(body(obs).imageDelivery,'unavailable'); assert.equal(body(obs).frame.elements[0].label,'Synthetic label');
  assert.equal(body(await f.invoke('action',action())).error.code,'OBSERVATION_REQUIRED');
  assert.equal(body(await f.invoke('guide',{kind:'point',frameId:'f1',x:1,y:1})).error.code,'OBSERVATION_REQUIRED');
  assert.equal(body(await f.invoke('guide',{kind:'text',text:'Please inspect the window.'})).ok,true);
  assert.ok(!f.calls.some(c=>c[0]==='act'));
});

test('invalid or oversized image never delivered; a failed capture consumes old observation',async()=>{
  const f=fixture(); await f.invoke('observe',{});
  f.results.observe={ok:true,frame:frame('bad','data:image/png;base64,AAAA')};
  const invalid=await f.invoke('observe',{});
  assert.equal(invalid.content.length,1); assert.equal(body(invalid).imageDelivery,'unavailable');
  assert.equal(body(await f.invoke('action',action())).error.code,'OBSERVATION_REQUIRED');
  f.results.observe={ok:true,frame:frame('large','data:image/png;base64,'+'A'.repeat(3_000_000))};
  assert.equal((await f.invoke('observe',{})).content.length,1);
  f.results.observe={ok:false,error:{code:'NO_GRANT',message:'Did not capture '+IMAGE}};
  const denied=await f.invoke('observe',{}); assert.equal(denied.isError,true); assert.ok(!JSON.stringify(denied).includes(PNG));
});

test('delegation tools request, read and cancel only for trusted parent session; no tool starts a worker',async()=>{
  const f=fixture(); const request={requestId:'job1',objective:'Test synthetic form',targetInstanceId:'codex'};
  assert.equal(body(await f.invoke('delegate',{...request,leaseId:'spoof'})).error.code,'INVALID_ARGUMENTS');
  const res=await f.invoke('delegate',request,metaA); assert.equal(body(res).task.state,'pending');
  await f.invoke('task_status',{requestId:'job1'},metaA); await f.invoke('cancel_task',{requestId:'job1'},metaA);
  assert.deepEqual(f.calls,[['delegate','s-one',request],['taskStatus','s-one','job1'],['cancelTask','s-one','job1']]);
});


test('verified unchanged observation and wait retain the actual delivered baseline without sending image bytes',async()=>{
 const f=fixture(); await f.invoke('observe',{});
 f.results.observe={ok:true,changed:false,unchanged:true,frameId:'f1',verifiedAt:50};
 const obs=await f.invoke('observe',{sinceFrameId:'f1'});
 assert.equal(body(obs).imageDelivery,'verified_unchanged');assert.equal(obs.content.length,1);assert.ok(!JSON.stringify(obs).includes(PNG));
 f.results.wait={ok:true,changed:false,unchanged:true,timedOut:true,frameId:'f1',verifiedAt:55};
 const wait=await f.invoke('wait_for_change',{frameId:'f1',timeoutMs:1000,pollMs:150});
 assert.equal(body(wait).imageDelivery,'verified_unchanged');assert.equal(body(wait).timedOut,true);assert.equal(wait.content.length,1);
 assert.equal(body(await f.invoke('wait_for_change',{frameId:'f1'},metaB)).error.code,'OBSERVATION_REQUIRED');
 assert.equal(body(await f.invoke('wait_for_change',{frameId:'f1',timeoutMs:6000})).error.code,'INVALID_ARGUMENTS');
 const next=await f.invoke('action',action());assert.equal(body(next).receipt.state,'applied');
 assert.equal(f.calls.filter(c=>c[0]==='act').length,1);
});

test('rejected stale-frame may carry a fresh replan image, while other errors cannot send pixels or retain old frame',async()=>{
 const f=fixture();await f.invoke('observe',{});
 f.results.act={ok:false,error:{code:'STALE_FRAME',message:'Not executed'},receipt:{state:'rejected'},needsReplan:true,frame:frame('f3')};
 const stale=await f.invoke('action',action());assert.equal(stale.isError,true);assert.equal(body(stale).receipt.state,'rejected');assert.equal(body(stale).frame.id,'f3');assert.equal(stale.content[1].type,'image');
 f.results.act={ok:false,error:{code:'ACTION_UNKNOWN',message:'unknown'},receipt:{state:'unknown'},frame:frame('f4')};
 const failure=await f.invoke('action',action('f3','a2'));assert.equal(failure.isError,true);assert.equal(failure.content.length,1);
 assert.equal(body(await f.invoke('action',action('f3','a3'))).error.code,'OBSERVATION_REQUIRED');
});

test('opt-in action result can reuse only exactly the preceding delivered frame with a matching fresh applied receipt',async()=>{
 const f=fixture();await f.invoke('observe',{});
 f.results.act={ok:true,changed:false,unchanged:true,frameId:'f1',verifiedAt:52,receipt:{state:'applied',actionId:'a1',frameId:'f1'}};
 const result=await f.invoke('action',{...action(),reuseUnchanged:true});
 assert.equal(body(result).imageDelivery,'verified_unchanged');
 assert.equal(body(result).receipt.state,'applied');assert.equal(result.content.length,1);
 assert.ok(body(result).observationNote.includes('post-action capture'));
 assert.equal(body(await f.invoke('action',{...action('f1','a2'),reuseUnchanged:'yes'})).error.code,'INVALID_ARGUMENTS');
 f.results.act={ok:true,frame:frame('f2'),receipt:{state:'applied',actionId:'a2',frameId:'f1'}};
 const next=await f.invoke('action',action('f1','a2'));
 assert.equal(body(next).frame.id,'f2');assert.equal(next.content[1].data,PNG);
});

test('no restoration when opt-in absent, when receipt differs or is duplicate, or when post-action verification is not fresh',async()=>{
 const good={ok:true,changed:false,unchanged:true,frameId:'f1',verifiedAt:50,receipt:{state:'applied',actionId:'a1',frameId:'f1'}};
 const scenarios=[
  {input:action(),result:good},
  {input:{...action(),reuseUnchanged:false},result:good},
  {input:{...action(),reuseUnchanged:true},result:{...good,receipt:{...good.receipt,actionId:'other'}}},
  {input:{...action(),reuseUnchanged:true},result:{...good,receipt:{...good.receipt,frameId:'other'}}},
  {input:{...action(),reuseUnchanged:true},result:{...good,receipt:{...good.receipt,duplicate:true}}},
  {input:{...action(),reuseUnchanged:true},result:{...good,verifiedAt:undefined}},
  {input:{...action(),reuseUnchanged:true},result:{...good,verifiedAt:41}},
  {input:{...action(),reuseUnchanged:true},result:{...good,ok:false,error:{code:'ACTION_UNKNOWN'},receipt:{...good.receipt,state:'unknown'}}},
 ];
 for(const c of scenarios){
  const f=fixture();await f.invoke('observe',{});f.results.act=c.result;
  const result=await f.invoke('action',c.input);
  assert.equal(result.content.length,1);assert.equal(body(result).imageDelivery,'unavailable');
  assert.notEqual(body(result).imageDelivery,'verified_unchanged');
  if(c.result.receipt.state==='applied')assert.equal(body(result).receipt.state,'applied','preserve real execution receipt in failure metadata');
  assert.equal(body(await f.invoke('action',action('f1','a2'))).error.code,'OBSERVATION_REQUIRED');
 }
});

test('late unchanged action result cannot overwrite a concurrent newly delivered observation',async()=>{
 const f=fixture();await f.invoke('observe',{});
 let finish;
 f.results.act=new Promise(r=>{finish=r;});
 const pending=f.invoke('action',{...action(),reuseUnchanged:true});
 await Promise.resolve();f.results.observe={ok:true,frame:frame('f-new')};
 const newer=await f.invoke('observe',{});assert.equal(body(newer).frame.id,'f-new');
 finish({ok:true,changed:false,unchanged:true,frameId:'f1',verifiedAt:52,receipt:{state:'applied',actionId:'a1',frameId:'f1'}});
 const outcome=await pending;assert.equal(body(outcome).imageDelivery,'unavailable');assert.equal(body(outcome).receipt.state,'applied');
 assert.equal(body(await f.invoke('action',action('f1','a2'))).error.code,'OBSERVATION_REQUIRED');
});

test('large metadata cannot trim away an unchanged action receipt, frame identity or verification outcome',async()=>{
 const f=fixture();await f.invoke('observe',{});
 f.results.act={ok:true,changed:false,unchanged:true,frameId:'f1',verifiedAt:80,receipt:{state:'applied',actionId:'a1',frameId:'f1'},annotations:Array.from({length:60},()=>({text:'x'.repeat(2000)}))};
 const response=await f.invoke('action',{...action(),reuseUnchanged:true});
 const b=body(response);
 assert.equal(b.frameId,'f1');assert.equal(b.verifiedAt,80);assert.equal(b.unchanged,true);
 assert.deepEqual(b.receipt,{state:'applied',actionId:'a1',frameId:'f1'});
 assert.equal(b.imageDelivery,'verified_unchanged');
 assert.ok(response.content[0].text.length<48*1024);
 assert.equal(response.content.length,1);
});

test('wait accepts bounded opt-in stability delay, defaults unchanged, and does not retain invalid/unobserved frames',async()=>{
 const f=fixture();await f.invoke('observe',{});
 const receipt={ok:true,changed:false,unchanged:true,timedOut:true,frameId:'f1',verifiedAt:55};
 f.results.wait=receipt;
 const bad=[-1,801,4.5,'300',null];
 for(const stableMs of bad)assert.equal(body(await f.invoke('wait_for_change',{frameId:'f1',stableMs})).error.code,'INVALID_ARGUMENTS');
 f.calls.length=0;
 for(const stableMs of [undefined,0,150,800]){
  const input={frameId:'f1',timeoutMs:1000,pollMs:150,...(stableMs!==undefined?{stableMs}:{})};
  assert.equal(body(await f.invoke('wait_for_change',input)).imageDelivery,'verified_unchanged');
  assert.deepEqual(f.calls.at(-1),['wait','s-one',input]);
 }
 f.results.wait={ok:true,changed:true,frame:frame('f-stable'),settling:'changed_stable',waitedMs:650};
 const next=await f.invoke('wait_for_change',{frameId:'f1',stableMs:400});
 assert.equal(next.content[1].data,PNG);assert.equal(body(next).settling,'changed_stable');
 assert.equal(body(await f.invoke('wait_for_change',{frameId:'f1',stableMs:400})).error.code,'OBSERVATION_REQUIRED');
});

test('post-action settleMs is optional, bounded, and never changes the truth of an unsettled applied receipt',async()=>{
 const f=fixture();await f.invoke('observe',{});
 for(const settleMs of [-1,401,2.5,'200',null])assert.equal(body(await f.invoke('action',{...action(),settleMs})).error.code,'INVALID_ARGUMENTS');
 assert.equal(f.calls.filter(c=>c[0]==='act').length,0);
 let baseline='f1',n=0;
 for(const settleMs of [undefined,0,200,400]){
  const next='f-settle-'+(++n);
  f.results.act={ok:true,frame:frame(next),receipt:{state:'applied',actionId:'a-'+n,frameId:baseline},settling:settleMs?'changed_stable':'changed_unsettled'};
  const input={...action(baseline,'a-'+n),...(settleMs!==undefined?{settleMs}:{})};
  const result=await f.invoke('action',input);
  assert.equal(body(result).receipt.state,'applied');
  assert.equal(body(result).settling,settleMs?'changed_stable':'changed_unsettled');
  assert.equal(result.content[1].data,PNG);
  assert.deepEqual(f.calls.at(-1),['act','s-one',input]);
  baseline=next;
 }
});
