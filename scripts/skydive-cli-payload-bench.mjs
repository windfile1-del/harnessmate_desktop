/**
 * Reproducible, no-dependency, local-only CLI tool payload benchmark.
 * Usage (Node >=22.13):
 *   node scripts/skydive-cli-payload-bench.mjs <complete-v1.0.zip> <complete-v1.1.zip>
 * Uses the release's unchanged tools.mjs and model-tool-result.ts from its
 * source patch, the working-tree implementation, a real spawned NDJSON worker
 * and loopback HTTP JSON-RPC client. Does not start a CLI model, real daemon,
 * GUI, approval broker or external network. Temp files are always removed.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { deflateSync } from 'node:zlib';
import { performance } from 'node:perf_hooks';
import { canonicalImageByteLength } from '../packages/daemon/src/plugin-host/base64-image.ts';
import { registerTools as currentRegister } from '../plugins/examples/windfile.skydive/tools.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const currentTools=path.join(root,'plugins/examples/windfile.skydive/tools.mjs');
const hostPath='packages/daemon/src/plugin-host/model-tool-result.ts';
const helperUrl=pathToFileURL(path.join(root,'packages/daemon/src/plugin-host/base64-image.ts')).href;
const zip10=process.argv[2],zip11=process.argv[3];
if(!zip10||!zip11) throw Error('Provide the preserved 1.0.0 and 1.1.0 complete release ZIPs.');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'skydive-cli-payload-'));
const meta={sessionId:'fixture-session',workspaceId:'fixture-ws'};
const max=2*1024*1024;
function archived(zip,member){
 const p=spawnSync('python3',['-c','import sys,zipfile; sys.stdout.buffer.write(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]))',zip,member],{encoding:'utf8',maxBuffer:12*1024*1024});
 if(p.status!==0)throw Error('Archive fixture could not be read: '+member);
 return p.stdout;
}
function addedFile(patch,file){
 const sections=patch.split(/^diff --git /m);
 const part=sections.find(s=>s.startsWith('a/'+file+' b/'+file+'\n'));
 assert.ok(part?.includes('new file mode'),'Archive patch must contain the exact new host source');
 return part.split('\n').filter(l=>l.startsWith('+')&&!l.startsWith('+++')).map(l=>l.slice(1)).join('\n')+'\n';
}
async function loadHost(label,source){
 // Resolve the runtime-only error class in the dependency-free fixture; all
 // image validation, result normalization and MCP encoding logic is unmodified.
 const replaced=source.replace(/^import \{ PluginApiError.+?from '@harnessmate\/plugin-api';\n/m,'class PluginApiError extends Error { constructor(code,message){super(message);this.code=code;} }\n').replace("'./base64-image.js'",JSON.stringify(helperUrl));
 assert.notEqual(replaced,source);
 const p=path.join(temp,'host-'+label+'.ts');fs.writeFileSync(p,replaced);
 return import(pathToFileURL(p));
}
function deterministicBytes(n,seed=0x240719){
 const b=Buffer.alloc(n);let v=seed>>>0;
 for(let i=0;i<n;i++){v^=v<<13;v^=v>>>17;v^=v<<5;b[i]=v&255;}
 return b;
}
const sig=Buffer.from([137,80,78,71,13,10,26,10]);
const jpg=Buffer.from([255,216,255]);
const crcTable=Uint32Array.from({length:256},(_,i)=>{let x=i;for(let j=0;j<8;j++)x=(x&1)?0xedb88320^(x>>>1):x>>>1;return x>>>0;});
function chunk(name,data){
 const type=Buffer.from(name),body=Buffer.concat([type,data]);let crc=0xffffffff;
 for(const b of body)crc=crcTable[(crc^b)&255]^(crc>>>8);
 const head=Buffer.alloc(4),tail=Buffer.alloc(4);head.writeUInt32BE(data.length);tail.writeUInt32BE((crc^0xffffffff)>>>0);
 return Buffer.concat([head,body,tail]);
}
function png(width,height){
 const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(width,0);ihdr.writeUInt32BE(height,4);ihdr[8]=8;ihdr[9]=2;
 const raw=Buffer.alloc(height*(1+width*3)),noise=deterministicBytes(width*height*3);
 for(let row=0;row<height;row++)noise.copy(raw,row*(1+width*3)+1,row*width*3,(row+1)*width*3);
 return Buffer.concat([sig,chunk('IHDR',ihdr),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);
}
const frame=(image,id='fixture-frame')=>({id,width:128,height:128,bounds:{x:0,y:0,width:128,height:128},targetId:'fixture-window',capturedAt:1,dataUrl:'data:image/png;base64,'+image});
function imageResult(data,mimeType){return{content:[{type:'text',text:'fixture'},{type:'image',mimeType,data}]};}
const oracleLength=(data,mime,limit)=>{
 if(typeof data!=='string'||!data.length||data.length>Math.ceil(limit/3)*4||!(/^[A-Za-z0-9+/]+={0,2}$/.test(data)))return 0;
 const b=Buffer.from(data,'base64'),header=mime==='image/png'?sig:jpg;
 return b.length<=limit&&b.toString('base64')===data&&b.subarray(0,header.length).equals(header)?b.length:0;
};
function accepts(host,data,mime){
 try {return host.normalizeModelToolResult(imageResult(data,mime)).content[1].data===data;}
 catch{return false;}
}
async function equivalence(oldHost,newHost){
 let count=0;const tools=new Map();let nextFrame;
 const stop=currentRegister({api:{has:n=>n==='tools.model.content.v1'},tools:{register(t){tools.set(t.name,t);return()=>tools.delete(t.name);}}},{observe:async()=>({ok:true,frame:nextFrame})});
 const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
 try{
  const compare=async(data,mime,limit=max)=>{
   const expected=oracleLength(data,mime,limit);assert.equal(canonicalImageByteLength(data,mime,limit),expected,'canonical byte length must exactly match historical decode/re-encode');
   if(limit===max){
    assert.equal(accepts(oldHost,data,mime),!!expected);
    assert.equal(accepts(newHost,data,mime),!!expected);
    nextFrame={...frame(''),dataUrl:'data:'+mime+';base64,'+data};
    const response=await tools.get('skydive_observe').handler({},meta);
    assert.equal(response.content.some(c=>c.type==='image'),!!expected,'plugin and host must agree');
   }
   count++;
  };
  for(const [mime,header] of [['image/png',sig],['image/jpeg',jpg]]){
   for(let n=0;n<51;n++){
    const canonical=Buffer.concat([header,deterministicBytes(n,42+n)]).toString('base64');
    await compare(canonical,mime);
    const pad=canonical.endsWith('==')?2:canonical.endsWith('=')?1:0;
    if(pad)for(const ch of alphabet)await compare(canonical.slice(0,-pad-1)+ch+canonical.slice(-pad),mime);
    for(const bad of [' '+canonical,canonical+'\n',canonical+'\u2028',canonical+'=',canonical.slice(1),canonical.slice(0,-1)+'_',canonical.slice(0,7)+'='+canonical.slice(8),canonical.slice(0,5)+'\u0000'+canonical.slice(6),canonical.slice(0,5)+'中'+canonical.slice(6)])await compare(bad,mime);
    for(const budget of [1,header.length+n-1,header.length+n,header.length+n+1])await compare(canonical,mime,budget);
   }
   for(const bytes of [max-2,max-1,max,max+1])await compare(Buffer.concat([header,deterministicBytes(bytes-header.length)]).toString('base64'),mime);
  }
  for(const invalid of ['', '====', 'AAAAAAAAAAAA', 'iVBORw0KGg==', '/9j', 'iVBORw0KGgo=\r'])for(const m of ['image/png','image/jpeg'])await compare(invalid,m);
 }finally{stop();}
 return count;
}
// This child mirrors exactly the host.tool/result NDJSON envelope. The
// broker stub supplies synthetic pixels, never controls any device.
const workerSource=String.raw`
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import {pathToFileURL} from 'node:url';
const [toolsPath,bodyPath]=process.argv.slice(2);
const {registerTools}=await import(pathToFileURL(toolsPath));
const source=fs.readFileSync(bodyPath),png=source.toString('base64'),width=source.readUInt32BE(16),height=source.readUInt32BE(20);
let counter=0,baseline=null,sampleTime=Date.now();const tools=new Map();
const tick=()=>++sampleTime; // Each mocked native acquisition is a distinct sample.
function fullFrame(){baseline='fixture-frame-'+(++counter);return {id:baseline,width,height,bounds:{x:0,y:0,width,height},targetId:'fixture-window',capturedAt:tick(),dataUrl:'data:image/png;base64,'+png};}
registerTools({api:{has:n=>n==='tools.model.content.v1'},tools:{register(t){tools.set(t.name,t);return()=>tools.delete(t.name);}}},{
 async observe(s,input={}){
  if(input.sinceFrameId&&input.sinceFrameId===baseline)return {ok:true,changed:false,unchanged:true,frameId:baseline,verifiedAt:tick()};
  return {ok:true,changed:true,frame:fullFrame()};
 },
 async act(s,input){
  if(input.frameId!==baseline)return{ok:false,error:{code:'STALE_FRAME'}};
  const receipt={state:'applied',actionId:input.actionId,frameId:input.frameId};
  if(input.reuseUnchanged===true)return {ok:true,changed:false,unchanged:true,frameId:baseline,verifiedAt:tick(),receipt};
  return{ok:true,frame:fullFrame(),receipt};
 }
});
for await(const line of createInterface({input:process.stdin})){
 try{
  const m=JSON.parse(line),value=await tools.get(m.params.name).handler(m.params.input,m.params.meta);
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:value})+'\n');
 }catch{process.stdout.write(JSON.stringify({error:'fixture tool failure'})+'\n');}
}
`;
const workerPath=path.join(temp,'worker.mjs');fs.writeFileSync(workerPath,workerSource);
async function openFixture(variant,imagePath){
 const child=spawn(process.execPath,[workerPath,variant.tools,imagePath],{stdio:['pipe','pipe','pipe']});
 const lines=createInterface({input:child.stdout});
 let callId=0,ipcBytes=0,httpBytes=0;
 let pending=null;
 lines.on('line',line=>{
  const p=pending;pending=null;
  ipcBytes+=Buffer.byteLength(line,'utf8')+1;
  if(p)p.resolve(JSON.parse(line));
 });
 child.once('exit',()=>{pending?.reject(Error('Fixture worker terminated'));pending=null;});
 child.stderr.resume();
 async function invoke(name,input){
  assert.ok(['skydive_observe','skydive_action'].includes(name));
  const wire=JSON.stringify({jsonrpc:'2.0',id:++callId,method:'host.tool',params:{name,input,meta}})+'\n';
  ipcBytes+=Buffer.byteLength(wire);
  const reply=new Promise((resolve,reject)=>{pending={resolve,reject};child.stdin.write(wire);});
  const timer=setTimeout(()=>{pending?.reject(Error('fixture host.tool timeout'));pending=null;},15000);
  try{
   const r=await reply;assert.ok(r.result&&!r.error);
   const normalized=variant.host.normalizeModelToolResult(r.result);
   return variant.host.encodeModelToolMcpResult(normalized);
  }finally{clearTimeout(timer);}
 }
 const server=createServer(async(req,res)=>{
  try{
   assert.equal(req.url,'/api/v1/plugin-tools');
   const bufs=[];for await(const b of req)bufs.push(b);
   const m=JSON.parse(Buffer.concat(bufs).toString('utf8'));
   assert.equal(m.method,'tools/call');
   const encoded=await invoke(m.params.name,m.params.arguments);
   const response=JSON.stringify({jsonrpc:'2.0',id:m.id,result:encoded});
   httpBytes+=Buffer.byteLength(response,'utf8');
   res.writeHead(200,{'Content-Type':'application/json'});res.end(response);
  }catch{res.writeHead(500);res.end('fixture error');}
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const url='http://127.0.0.1:'+server.address().port+'/api/v1/plugin-tools';
 return{
  async step(args,name='skydive_observe'){
   const t=performance.now(),before=[ipcBytes,httpBytes];
   const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
   assert.equal(r.status,200);const result=(await r.json()).result;
   const body=JSON.parse(result.content[0].text),image=result.content.find(p=>p.type==='image');
   return {ms:performance.now()-t,ipcBytes:ipcBytes-before[0],httpBytes:httpBytes-before[1],body,image};
  },
  async close(){
   server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
   lines.close();child.stdin.end();if(child.exitCode===null)await once(child,'exit');
  }
 };
}
const median=a=>[...a].sort((x,y)=>x-y)[Math.floor((a.length-1)/2)];
const p95=a=>[...a].sort((x,y)=>x-y)[Math.ceil(a.length*.95)-1];
const rounded=n=>Math.round(n*100)/100;
function cpuMs(fn,n){
 const t=process.cpuUsage();for(let i=0;i<n;i++)fn();const c=process.cpuUsage(t);return (c.user+c.system)/1000/n;
}
function wireStats(samples){
 const times=samples.map(s=>s.ms);
 return {n:samples.length,p50Ms:rounded(median(times)),p95Ms:rounded(p95(times)),ipcBytes:samples.reduce((n,s)=>n+s.ipcBytes,0),httpResponseBytes:samples.reduce((n,s)=>n+s.httpBytes,0),images:samples.filter(s=>s.image).length};
}
try{
 const variants=[];
 for(const [label,zip,delta] of [['1.0',zip10,false],['1.1',zip11,true]]){
  const tools=path.join(temp,'tools-'+label+'.mjs');fs.writeFileSync(tools,archived(zip,'windfile.skydive/tools.mjs'));
  const host=await loadHost(label,addedFile(archived(zip,'skydive-full-source.patch'),hostPath));
  variants.push({label,tools,host,delta});
 }
 const currentHost=await loadHost('optimized',fs.readFileSync(path.join(root,hostPath),'utf8'));
 variants.push({label:'working-tree',tools:currentTools,host:currentHost,delta:true});
 const cases=await equivalence(variants[1].host,currentHost);assert.ok(cases>1000);
 console.log('PASS '+cases+' strict padding/alphabet/magic/size cases against archived host normalization, optimized host, arithmetic length, and actual plugin MCP handlers.');
 for(const [width,height] of [[128,128],[800,600]]){
  const image=png(width,height),data=image.toString('base64'),imagePath=path.join(temp,'frame.png');fs.writeFileSync(imagePath,image);
  const raw=imageResult(data,'image/png');
  const perHost=Object.fromEntries(variants.map(v=>[v.label,()=>v.host.encodeModelToolMcpResult(v.host.normalizeModelToolResult(raw))]));
  const cpu=Object.fromEntries(variants.map(v=>[v.label,[]]));
  for(let i=0;i<4;i++)for(const v of (i%2?[...variants].reverse():variants)){
   perHost[v.label]();cpu[v.label].push(cpuMs(perHost[v.label],25));
  }
  console.log(JSON.stringify({pngBytes:image.length,doubleValidationCpuMs:Object.fromEntries(variants.map(v=>[v.label,rounded(median(cpu[v.label]))]))}));
  const fixtures=[];try{
   for(const variant of variants)fixtures.push({variant,fixture:await openFixture(variant,imagePath),fresh:[],stable:[],actions:[]});
   for(const f of fixtures)await f.fixture.step({});
   // Interleave releases to reduce scheduling/thermal bias in the same run.
   for(let i=0;i<10;i++)for(const f of (i%2?[...fixtures].reverse():fixtures)){
    const s=await f.fixture.step({});assert.equal(s.image?.data,data);f.newId=s.body.frame.id;f.fresh.push({...s,image:!!s.image,body:undefined});
   }
   for(let i=0;i<10;i++)for(const f of (i%2?[...fixtures].reverse():fixtures)){
    const s=await f.fixture.step(f.variant.delta?{sinceFrameId:f.newId}:{});
    if(f.variant.delta)assert.ok(s.body.changed===false&&!s.image&&s.body.frameId===f.newId);
    else assert.equal(s.image?.data,data);
    f.stable.push({...s,image:!!s.image,body:undefined});
   }
   for(const f of fixtures){const s=await f.fixture.step({});f.newId=s.body.frame.id;}
   for(let i=0;i<10;i++)for(const f of (i%2?[...fixtures].reverse():fixtures)){
    const opt=f.variant.label==='working-tree',actionId='fixture-action-'+i;
    const s=await f.fixture.step({kind:'move',x:1,y:1,actionId,frameId:f.newId,...(opt?{reuseUnchanged:true}:{})},'skydive_action');
    assert.equal(s.body.receipt.state,'applied');assert.equal(s.body.receipt.actionId,actionId);
    if(opt)assert.ok(s.body.imageDelivery==='verified_unchanged'&&s.body.frameId===f.newId&&!s.image);
    else{assert.equal(s.image?.data,data);f.newId=s.body.frame.id;}
    f.actions.push({...s,image:!!s.image,body:undefined});
   }
   for(const f of fixtures)console.log(JSON.stringify({pngBytes:image.length,version:f.variant.label,fresh:wireStats(f.fresh),stable:wireStats(f.stable),unchangedAppliedActions:wireStats(f.actions)}));
  }finally{await Promise.all(fixtures.map(f=>f.fixture.close()));}
 }
 console.log('PASS real loopback HTTP and spawned NDJSON image transport; exact native image bytes. Synthetic fixture only: no model inference, GUI, approvals, real daemon, accounts or external endpoints.');
}finally{fs.rmSync(temp,{recursive:true,force:true});}
