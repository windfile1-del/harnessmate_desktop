import { describe, expect, it } from 'vitest';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { parseScopedWebSocketUrl, ScopedWebSocketManager } from '../src/plugin-host/isolation/scoped-websocket.js';
// The independent plugin is plain checked JavaScript and consumed as a module.
// @ts-ignore module has no TypeScript declaration
import { createGeminiLiveTransport, GEMINI_LIVE_ENDPOINT } from '../../../plugins/examples/windfile.skydive/live-transport.mjs';

const owner = {instanceId:'fixture-plugin',runId:'fixture-run',pluginId:'fixture-plugin'};
const scope = {workspaceId:'fixture-workspace',sessionId:'fixture-session'};
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC';
const delay=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
async function until(fn:()=>boolean){for(let i=0;i<100;i++){if(fn())return;await delay(20);}throw new Error('fixture timed out');}
async function fixture(){
  const server=new WebSocketServer({host:'127.0.0.1',port:0});await once(server,'listening');
  const url=`ws://127.0.0.1:${(server.address() as {port:number}).port}`;
  let granted=true,current=true;const requested: URL[]=[];
  const manager=new ScopedWebSocketManager({isCurrent:()=>current,authorize:async s=>granted&&s.sessionId===scope.sessionId&&s.workspaceId===scope.workspaceId&&s.host==='generativelanguage.googleapis.com',
    // Only the test fixture redirects a *validated* WSS request into a local WS
    // server. Production never does this and rejects insecure URLs.
    connect:requestedUrl=>{requested.push(new URL(requestedUrl.href));return new WebSocket(url,{perMessageDeflate:false});}});
  return {server,manager,requested,setGrant:(v:boolean)=>{granted=v;},setCurrent:(v:boolean)=>{current=v;},
    async dispose(){manager.abortAll();for(const conn of server.clients)conn.terminate();await new Promise<void>(r=>server.close(()=>r()));}};
}

describe('scoped WSS host transport, local wire fixtures only',()=>{
  it('rejects insecure, credential-bearing and nondefault-port endpoints before connecting',async()=>{
    for(const url of ['ws://generativelanguage.googleapis.com','wss://user:pass@generativelanguage.googleapis.com','wss://generativelanguage.googleapis.com:8443','wss://generativelanguage.googleapis.com/#fragment'])
      expect(()=>parseScopedWebSocketUrl(url)).toThrow();
    const f=await fixture();try{
      f.setGrant(false);
      await expect(f.manager.open(GEMINI_LIVE_ENDPOINT,owner,scope)).rejects.toThrow(/permission/);expect(f.requested).toHaveLength(0);
      f.setGrant(true);
      await expect(f.manager.open('wss://other.example/path',owner,scope)).rejects.toThrow(/permission/);expect(f.requested).toHaveLength(0);
    }finally{await f.dispose();}
  });
  it('scopes each send and receive to owner, then withholds already queued content when grant revoked',async()=>{
    const f=await fixture();try{
      const connected=once(f.server,'connection');
      const {socketId}=await f.manager.open(GEMINI_LIVE_ENDPOINT,owner,scope);
      const [peer]=await connected as [WebSocket];
      await expect(f.manager.send(socketId,{...owner,runId:'different'},'secret')).rejects.toThrow(/current plugin run/);
      await expect(f.manager.receive(socketId,{...owner,instanceId:'foreign'},100)).rejects.toThrow(/current plugin run/);
      const got=once(peer,'message');await f.manager.send(socketId,owner,'legitimate');expect(String((await got)[0])).toBe('legitimate');
      peer.send('private queued pixels');await delay(20);f.setGrant(false);
      await expect(f.manager.receive(socketId,owner,100)).rejects.toThrow(/revoked/);
      await expect(f.manager.send(socketId,owner,'late')).rejects.toThrow(/current plugin run/);
    }finally{await f.dispose();}
  });
  it('run unload cancels a pending receive and prevents later sends',async()=>{
    const f=await fixture();try{
      const {socketId}=await f.manager.open(GEMINI_LIVE_ENDPOINT,owner,scope);
      const pending=f.manager.receive(socketId,owner,5000);await delay(20);
      f.setCurrent(false);f.manager.abortRun(owner.instanceId,owner.runId);
      const settled=await pending.catch(()=>({type:'revoked'}));expect(settled.type).not.toBe('message');
      await expect(f.manager.send(socketId,owner,'late')).rejects.toThrow();
    }finally{await f.dispose();}
  });
  it('runs official Bidi JSON through real local WebSocket frames, with proactive video setup, input during turn, and function responses',async()=>{
    const f=await fixture();let tick=0;const sent: Array<Record<string,any>>=[];const events: Record<string,any>[]=[];
    let peer:WebSocket|undefined;
    f.server.on('connection',s=>{peer=s;s.on('message',raw=>{
      const msg=JSON.parse(String(raw));sent.push(msg);
      if(msg.setup)s.send(JSON.stringify({setupComplete:{}}));
      if(msg.realtimeInput?.text)s.send(JSON.stringify({toolCall:{functionCalls:[{id:'call1',name:'click',args:{frameId:'f1',x:1,y:1}}]}}));
      if(msg.toolResponse)s.send(JSON.stringify({serverContent:{outputTranscription:{text:'Synthetic response'},modelTurn:{parts:[{inlineData:{mimeType:'audio/pcm',data:'FAKE_AUDIO_BYTES'}}]},turnComplete:true},usageMetadata:{totalTokenCount:12}}));
    });});
    const transport=createGeminiLiveTransport({...scope,apiKey:'SYNTHETIC_NOT_A_REAL_API_KEY',model:'gemini-live-1',performanceNow:()=>tick,
      transportOverride:async(url:string,init:typeof scope)=>{const {socketId}=await f.manager.open(url,owner,init);return{send:(message:string)=>f.manager.send(socketId,owner,message),receive:(waitMs:number)=>f.manager.receive(socketId,owner,waitMs),close:async()=>{f.manager.close(socketId,owner);}};}});
    try{
      await transport.connect({systemInstruction:'Synthetic fixture instructions.',tools:[{name:'click',description:'Synthetic click fixture',parameters:{type:'object',properties:{frameId:{type:'string'}}}}],onEvent:(ev:Record<string,any>)=>events.push(ev)});
      expect(sent[0].setup.model).toBe('models/gemini-live-1');expect(sent[0].setup.proactivity).toEqual({proactiveAudio:true,proactiveVideo:true});
      expect(sent[0].setup.generationConfig.responseModalities).toEqual(['AUDIO']);
      expect(f.requested[0].origin+f.requested[0].pathname).toBe(GEMINI_LIVE_ENDPOINT);
      expect(f.requested[0].searchParams.get('key')).toBe('SYNTHETIC_NOT_A_REAL_API_KEY');
      const first=await transport.sendVideo({frameId:'f1',dataUrl:'data:image/png;base64,'+png});expect(first.sent).toBe(true);
      tick=500;expect(await transport.sendVideo({frameId:'too-fast',dataUrl:'data:image/png;base64,'+png})).toMatchObject({sent:false,reason:'rate_limited'});
      await transport.sendText('Synthetic task');await until(()=>events.some(e=>e.type==='toolCall'));
      // Another *actual* wire frame while a model function is pending, before returning a tool result.
      tick=1000;expect((await transport.sendVideo({frameId:'f2',dataUrl:'data:image/png;base64,'+png})).sent).toBe(true);
      expect(await transport.sendToolResult({id:'call1',name:'click',result:{ok:true,receipt:'synthetic'}})).toBe(true);
      expect(await transport.sendToolResult({id:'call1',name:'click',result:{ok:true}})).toBe(false);
      await until(()=>events.some(e=>e.type==='turnComplete'));
      expect(sent.filter(m=>m.realtimeInput?.video)).toHaveLength(2);
      expect(sent.filter(m=>m.realtimeInput?.video).every(m=>m.realtimeInput.video.mimeType==='image/png'&&m.realtimeInput.video.data===png)).toBe(true);
      expect(sent.findIndex(m=>m.realtimeInput?.text)).toBeLessThan(sent.findLastIndex(m=>m.realtimeInput?.video));
      expect(sent.findLastIndex(m=>m.realtimeInput?.video)).toBeLessThan(sent.findIndex(m=>m.toolResponse));
      expect(events.some(e=>e.type==='usage'&&e.totalTokenCount===12)).toBe(true);
      expect(JSON.stringify(events)).not.toContain('FAKE_AUDIO_BYTES');expect(JSON.stringify(events)).not.toContain('SYNTHETIC_NOT_A_REAL_API_KEY');
      peer!.send(JSON.stringify({toolCall:{functionCalls:[{id:'later',name:'click',args:{}}]}}));await until(()=>events.some(e=>e.id==='later'));
      peer!.send(JSON.stringify({toolCallCancellation:{ids:['later']}}));await until(()=>events.some(e=>e.type==='toolCancel'));
      expect(await transport.sendToolResult({id:'later',name:'click',result:{ok:true}})).toBe(false);
    }finally{await transport.close();await f.dispose();}
  }, 15_000);
});
