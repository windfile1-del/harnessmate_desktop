import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { describe,it,expect } from 'vitest';
import { registerPluginMcp } from '../src/plugins/plugin-mcp.js';
import type { PluginCapabilities } from '../src/plugins/plugin-capabilities.js';
import { CodexAppServerAdapter } from '../src/harnesses/codex-adapter.js';
import { ClaudeStreamJsonAdapter } from '../src/harnesses/claude-adapter.js';
import { AcpAdapter } from '../src/harnesses/acp-adapter.js';
import { ZCodeAdapter } from '../src/harnesses/zcode-adapter.js';
import type { AdapterSessionHandle } from '../src/harnesses/types.js';

const PNG='iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC';
const VISUAL={content:[{type:'text',text:'fixture'},{type:'image',mimeType:'image/png',data:PNG}]};

// The fixtures implement the CLI wire protocol, not a model. They consume
// actual adapter-supplied MCP configuration and assert the native image reply
// before acknowledging their respective handshake. No external credential/API.
const SOURCE=String.raw`
import fs from 'node:fs';
import readline from 'node:readline';
import {spawn} from 'node:child_process';
const argv=process.argv.slice(2);
const mode=argv[0]==='codex'||argv[0]?.startsWith('acp-')?argv.shift():'claude';
const log=mode==='claude'?process.env.FIXTURE_LOG:argv.shift();
if(argv.includes('--help')||argv.includes('--version')){console.log('Fixture 1.0');process.exit(0);}
const png='${PNG}';
function receive(result){
 if(result?.content?.[0]?.text!=='fixture'||result.content[1]?.type!=='image'||result.content[1]?.mimeType!=='image/png'||result.content[1]?.data!==png)throw Error('image_missing');
 fs.writeFileSync(log,'native_image_received');
}
async function http(url,token){
 const reply=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'fixture',arguments:{}}})});
 receive((await reply.json()).result);
}
async function stdio(s){
 const child=spawn(s.command,s.args,{env:{...process.env,...Object.fromEntries(s.env.map(v=>[v.name,v.value]))},stdio:['pipe','pipe','ignore']});
 const rl=readline.createInterface({input:child.stdout});
 try{
  const res=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('mcp_timeout')),5000);rl.once('line',line=>{clearTimeout(timer);resolve(JSON.parse(line));});});
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'fixture',arguments:{}}})+'\n');
  receive((await res).result);
 }finally{rl.close();child.stdin.end();child.kill();}
}
if(mode==='claude'){
 const c=JSON.parse(argv[argv.indexOf('--mcp-config')+1]).mcpServers.harnessmate_session_tools;
 const tokenEnv=c.headers.Authorization.match(/\$\{(\w+)\}/)[1];
 await http(c.url,process.env[tokenEnv]);
}
const send=(id,result)=>console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
for await(const line of readline.createInterface({input:process.stdin})){
 const m=JSON.parse(line);
 if(m.method==='initialize'){
  if(mode==='codex'){
   const url=argv.find(a=>a.startsWith('mcp_servers.harnessmate_session_tools.url=')).split('=')[1];
   const tokenEnv=argv.find(a=>a.startsWith('mcp_servers.harnessmate_session_tools.bearer_token_env_var=')).split('=')[1];
   await http(url,process.env[tokenEnv]);send(m.id,{});
  }else send(m.id,{protocolVersion:1,agentCapabilities:{mcpCapabilities:{http:mode!=='acp-stdio'}}});
 }else if(m.method==='thread/start'){send(m.id,{thread:{id:'fixture-thread',model:'fixture'}});}
 else if(m.method==='session/new'){
  const s=m.params.mcpServers[0];
  if(mode==='acp-reject'&&s){
   console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,error:{code:-32602,message:'MCP unsupported'}}));
   continue;
  }
  if(s?.type==='http')await http(s.url,s.headers.find(h=>h.name==='Authorization').value.slice(7));
  else if(s)await stdio(s);
  else fs.writeFileSync(log,'mcp_not_attached');
  send(m.id,{sessionId:'fixture-session'});
 }else if(m.id!==undefined)send(m.id,{});
}
`;

async function waitReceipt(log:string){
 const deadline=Date.now()+7000;
 while(Date.now()<deadline){
  if(fs.existsSync(log))return fs.readFileSync(log,'utf8');
  await new Promise(r=>setTimeout(r,20));
 }
 throw Error('Fixture tool transport did not produce a receipt');
}
describe('native image MCP across adapter protocol fixtures',()=>{
 it.each(['codex','claude','acp-http','acp-stdio','acp-reject'] as const)('%s preserves the negotiated transport or truthfully disables MCP',async mode=>{
  const app=Fastify();const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-tools-fixture-'));
  const log=path.join(dir,'receipt');const script=path.join(dir,'cli.mjs');fs.writeFileSync(script,SOURCE);
  const lease={sessionId:'synthetic-session',harnessId:mode};
  const caps={getLease:(auth:string)=>auth==='Bearer synthetic'?lease:undefined,isLeaseActive:()=>true,dispatchLeaseTool:async()=>VISUAL};
  registerPluginMcp(app,caps as unknown as PluginCapabilities);
  let handle:AdapterSessionHandle|undefined;
  try{
   const base=await app.listen({host:'127.0.0.1',port:0});
   const pluginMcp={url:base+'/api/v1/plugin-tools',token:'synthetic',leaseId:'fixture-lease'};
   const config={cwd:dir,permissionMode:'manual' as const,pluginMcp};
   if(mode==='codex'){
    handle=await new CodexAppServerAdapter(process.execPath,[script,mode,log],{codexHome:dir}).createSession(config);
   }else if(mode==='claude'){
    // POSIX/Windows executable wrapper follows the existing adapter-fixture convention.
    const bin=path.join(dir,process.platform==='win32'?'claude.cmd':'claude.sh');
    fs.writeFileSync(bin,process.platform==='win32'?'@echo off\r\n"'+process.execPath+'" "'+script+'" %*\r\n':'#!/bin/sh\nexec "'+process.execPath+'" "'+script+'" "$@"\n');
    if(process.platform!=='win32')fs.chmodSync(bin,0o755);
    handle=await new ClaudeStreamJsonAdapter(bin,{configDir:dir,envWhitelist:{FIXTURE_LOG:log}}).createSession(config);
   }else{
    handle=await new AcpAdapter({id:'fixture-acp',kind:'acp',displayName:'Fixture',description:'No model',command:process.execPath,args:[script,mode,log]}).createSession(config);
   }
   expect(await waitReceipt(log)).toBe(mode==='acp-reject'?'mcp_not_attached':'native_image_received');
   expect(handle.pluginMcpAvailable).toBe(mode!=='acp-reject');
   expect(handle.pluginMcpDelivery).toBe(mode==='acp-reject'?undefined:mode==='acp-stdio'?'stdio':'http');
  }finally{await handle?.dispose();await app.close();fs.rmSync(dir,{recursive:true,force:true});}
 },20000);
 it('does not advertise native ZCode app-server as session-MCP capable',()=>{
  expect(new ZCodeAdapter(undefined,{transport:'app-server'}).pluginMcpTransport).toBeUndefined();
  expect(new ZCodeAdapter(undefined,{transport:'acp'}).pluginMcpTransport).toBe('acp');
 });
});
