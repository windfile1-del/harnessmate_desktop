import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { PluginApiError, type PublicNetWebSocketReceive } from '@harnessmate/plugin-api';

// Text JSON only, bounded below the 4 MiB isolated RPC envelope. Video bytes
// are base64 inside the provider protocol, not a separate privileged channel.
const MAX_OUTGOING = 3 * 1024 * 1024;
const MAX_INCOMING = 1024 * 1024;
const MAX_BACKLOG = 4 * 1024 * 1024;
const MAX_MESSAGES = 32;
const MAX_OPEN_GLOBAL = 32;
const MAX_OPEN_PER_RUN = 2;

export interface WebSocketOwner { instanceId: string; runId: string; pluginId: string; }
export interface WebSocketScope extends WebSocketOwner { workspaceId: string; sessionId: string; host: string; }
interface Entry {
  id: string; scope: WebSocketScope; ws: WebSocket;
  queue: string[]; queuedBytes: number; receiving: boolean; sending: boolean;
  closed: boolean; closedCode?: number; closedAt?: number;
  wake?: () => void; permissionTimer?: ReturnType<typeof setInterval>; durationTimer?: ReturnType<typeof setTimeout>;
}

function apiError(code: 'E_INVALID_INPUT'|'E_PERMISSION_DENIED'|'E_STALE_RUN'|'E_TIMEOUT'|'E_LIMIT_EXCEEDED'|'E_CONFLICT'|'E_SERVICE_UNAVAILABLE', message:string): never {
  throw new PluginApiError(code,message);
}
export function parseScopedWebSocketUrl(raw: unknown): URL {
  if (typeof raw !== 'string' || raw.length > 4096) apiError('E_INVALID_INPUT','Invalid secure WebSocket endpoint.');
  let url:URL;
  try { url=new URL(raw); } catch { return apiError('E_INVALID_INPUT','Invalid secure WebSocket endpoint.'); }
  if (url.protocol!=='wss:' || url.username || url.password || url.hash || url.port || !url.hostname ||
      !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(url.hostname)) apiError('E_INVALID_INPUT','Only secure WebSocket endpoints on the default port without credentials or fragments are allowed.');
  return url;
}

/** Host-mediated WebSocket. An explicit workspace/domain grant plus an active,
 * verified session is rechecked before every transfer. No URL, headers,
 * provider error string, or message body is logged or exposed as diagnostics. */
export class ScopedWebSocketManager {
  private entries = new Map<string,Entry>();
  constructor(private readonly options:{
    /** Re-read session + plugin permission. Never trust supplied scope alone. */
    authorize(scope:WebSocketScope):Promise<boolean>;
    isCurrent(scope:WebSocketScope):boolean;
    /** Test-only injection. Production constructs a strict TLS WebSocket. */
    connect?: (url:URL)=>WebSocket;
  }) {}

  private async allowed(scope:WebSocketScope):Promise<boolean> {
    try { return this.options.isCurrent(scope) && await this.options.authorize(scope) && this.options.isCurrent(scope); }
    catch { return false; }
  }
  private async assertScope(scope:WebSocketScope):Promise<void> {
    if (!await this.allowed(scope)) apiError('E_PERMISSION_DENIED','WebSocket session or network permission was revoked.');
  }
  private get(id:unknown,owner:WebSocketOwner):Entry {
    const e=typeof id==='string'?this.entries.get(id):undefined;
    if(!e || e.scope.instanceId!==owner.instanceId || e.scope.runId!==owner.runId || e.scope.pluginId!==owner.pluginId) apiError('E_STALE_RUN','WebSocket handle does not belong to the current plugin run.');
    return e;
  }
  private retire(e:Entry,code?:number,remove=false) {
    if(!e.closed){
      e.closed=true;e.closedAt=Date.now();e.closedCode=code;
      e.queue=[];e.queuedBytes=0;
      if(e.permissionTimer)clearInterval(e.permissionTimer);
      if(e.durationTimer)clearTimeout(e.durationTimer);
      try { e.ws.terminate(); } catch { /* close is best effort; no retry */ }
      e.wake?.();e.wake=undefined;
    }
    if(remove)this.entries.delete(e.id);
  }
  private async check(e:Entry):Promise<void>{
    if(!await this.allowed(e.scope)) {this.retire(e,1008,true);apiError('E_PERMISSION_DENIED','WebSocket session or network permission was revoked.');}
  }

  async open(rawUrl:unknown,owner:WebSocketOwner,request:{workspaceId:string;sessionId:string;maxDurationMs?:number}):Promise<{socketId:string}> {
    const url=parseScopedWebSocketUrl(rawUrl);
    if(typeof request.workspaceId!=='string'||!request.workspaceId||typeof request.sessionId!=='string'||!request.sessionId) apiError('E_INVALID_INPUT','A verified workspace and session are required.');
    const scope={...owner,workspaceId:request.workspaceId,sessionId:request.sessionId,host:url.hostname.toLowerCase()};
    await this.assertScope(scope);
    for(const e of this.entries.values())if(e.closed&&Date.now()-(e.closedAt??0)>30000)this.entries.delete(e.id);
    if(this.entries.size>=MAX_OPEN_GLOBAL||[...this.entries.values()].filter(e=>!e.closed&&e.scope.instanceId===scope.instanceId&&e.scope.runId===scope.runId).length>=MAX_OPEN_PER_RUN)apiError('E_LIMIT_EXCEEDED','WebSocket connection limit reached.');
    const duration=request.maxDurationMs??120000;
    if(!Number.isInteger(duration)||duration<1000||duration>600000)apiError('E_INVALID_INPUT','Invalid WebSocket lifetime.');
    let ws:WebSocket;
    try { ws=this.options.connect ? this.options.connect(url) : new WebSocket(url,{followRedirects:false,maxRedirects:0,handshakeTimeout:10000,maxPayload:MAX_INCOMING,perMessageDeflate:false,rejectUnauthorized:true}); }
    catch { return apiError('E_SERVICE_UNAVAILABLE','Secure WebSocket connection could not be established.'); }
    const entry:Entry={id:randomUUID(),scope,ws,queue:[],queuedBytes:0,receiving:false,sending:false,closed:false};
    this.entries.set(entry.id,entry);
    ws.on('error',()=>this.retire(entry,1011));
    ws.on('close',code=>this.retire(entry,code));
    ws.on('message',raw=>{
      if(entry.closed||!this.options.isCurrent(scope)){this.retire(entry,1008,true);return;}
      // WSS providers may use binary transport for UTF-8 JSON; reject invalid UTF-8.
      let data:string;
      try {
        const buffer=Buffer.isBuffer(raw)?raw: Array.isArray(raw)?Buffer.concat(raw):Buffer.from(raw as ArrayBuffer);
        if(buffer.length>MAX_INCOMING)throw new Error('oversized');
        data=new TextDecoder('utf-8',{fatal:true}).decode(buffer);
      } catch {this.retire(entry,1009);return;}
      const bytes=Buffer.byteLength(data,'utf8');
      if(entry.queue.length>=MAX_MESSAGES||entry.queuedBytes+bytes>MAX_BACKLOG){this.retire(entry,1009);return;}
      entry.queue.push(data);entry.queuedBytes+=bytes;entry.wake?.();entry.wake=undefined;
    });
    try {
      await new Promise<void>((resolve,reject)=>{
        const timer=setTimeout(()=>finish(new Error('timeout')),10500);
        const finish=(error?:Error)=>{clearTimeout(timer);ws.off('open',onOpen);ws.off('close',onClose);ws.off('error',onError);error?reject(error):resolve();};
        const onOpen=()=>finish(), onClose=()=>finish(new Error('closed')), onError=()=>finish(new Error('error'));
        if(ws.readyState===WebSocket.OPEN)finish();else if(entry.closed)finish(new Error('closed'));
        else {ws.once('open',onOpen);ws.once('close',onClose);ws.once('error',onError);}
      });
      await this.check(entry);
      if(entry.closed||ws.readyState!==WebSocket.OPEN)throw new Error('closed');
    } catch {this.retire(entry,1011,true);return apiError('E_SERVICE_UNAVAILABLE','Secure WebSocket connection could not be established or authorized.');}
    let checking=false;
    entry.permissionTimer=setInterval(()=>{
      if(checking||entry.closed)return;checking=true;
      void this.allowed(scope).then(ok=>{if(!ok)this.retire(entry,1008,true);}).finally(()=>{checking=false;});
    },1000);entry.permissionTimer.unref?.();
    entry.durationTimer=setTimeout(()=>this.retire(entry,1000),duration);entry.durationTimer.unref?.();
    return {socketId:entry.id};
  }

  async send(id:unknown,owner:WebSocketOwner,msg:unknown):Promise<void>{
    const e=this.get(id,owner);await this.check(e);
    if(e.closed||e.ws.readyState!==WebSocket.OPEN)apiError('E_STALE_RUN','WebSocket is closed.');
    if(typeof msg!=='string'||!msg.length||Buffer.byteLength(msg,'utf8')>MAX_OUTGOING)apiError('E_LIMIT_EXCEEDED','WebSocket message exceeds the allowed text size.');
    if(e.sending||e.ws.bufferedAmount>MAX_OUTGOING)apiError('E_CONFLICT','WebSocket send backlog exceeded.');
    e.sending=true;
    try {
      await new Promise<void>((resolve,reject)=>{
        const timer=setTimeout(()=>reject(new Error('timeout')),5000);
        try {e.ws.send(msg,{binary:false},err=>{clearTimeout(timer);err?reject(new Error('send')):resolve();});}
        catch {clearTimeout(timer);reject(new Error('send'));}
      });
      // No second send is made when outcome is ambiguous.
      await this.check(e);
    } catch {this.retire(e,1011,true);apiError('E_SERVICE_UNAVAILABLE','WebSocket send outcome unconfirmed; connection was closed.');}
    finally {e.sending=false;}
  }

  async receive(id:unknown,owner:WebSocketOwner,waitMs=2500):Promise<PublicNetWebSocketReceive>{
    const e=this.get(id,owner);await this.check(e);
    if(!Number.isInteger(waitMs)||waitMs<100||waitMs>5000)apiError('E_INVALID_INPUT','Invalid WebSocket receive wait.');
    if(e.receiving)apiError('E_CONFLICT','Only one WebSocket receive may be pending.');
    e.receiving=true;
    try {
      if(!e.queue.length&&!e.closed) await new Promise<void>(resolve=>{
        const timer=setTimeout(()=>{e.wake=undefined;resolve();},waitMs);
        e.wake=()=>{clearTimeout(timer);resolve();};
      });
      await this.check(e);
      if(e.closed)return {type:'closed',code:e.closedCode??1006};
      const data=e.queue.shift();
      if(data!==undefined){e.queuedBytes-=Buffer.byteLength(data,'utf8');return{type:'message',data};}
      return{type:'idle'};
    } finally {e.receiving=false;}
  }
  close(id:unknown,owner:WebSocketOwner):void{
    const e=this.get(id,owner);this.retire(e,1000,true);
  }
  abortRun(instanceId:string,runId?:string){for(const e of [...this.entries.values()])if(e.scope.instanceId===instanceId&&(!runId||e.scope.runId===runId))this.retire(e,1000,true);}
  abortAll(){for(const e of [...this.entries.values()])this.retire(e,1000,true);}
}
