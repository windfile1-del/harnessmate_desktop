import type { InstalledPluginInfo } from '@harnessmate/protocol';
import type { DeskApi, DeskRequest, DeskScope } from './desk-types';

interface PublicTransportBridge {
  call<T>(method:string, params?:Record<string,unknown>, options?:{signal?:AbortSignal}):Promise<T>;
  services?: {
    call<T>(contract:string, method:string, args?:unknown[], options?:Record<string,unknown>):Promise<T>;
  };
}

// This is a new network adapter, not an import of the prior UI, its store,
// or its request/approval logic. The daemon owns authorization for every operation.
export class DeskHttpError extends Error {
  readonly status:number;
  readonly code?:string;
  constructor(message:string,status:number,code?:string) { super(message); this.status=status; this.code=code; }
}

function safePath(path:string) {
  if (!path.startsWith('/api/v1/') || path.includes('\\') || path.includes('\0') || path.includes('#')) {
    throw new DeskHttpError('需要本机公开 API 路径',400,'E_INVALID_INPUT');
  }
  const raw = path.split('?')[0] ?? '';
  let decoded: string;
  try { decoded=decodeURIComponent(raw); } catch { throw new DeskHttpError('路径编码无效',400,'E_INVALID_INPUT'); }
  if (decoded.includes('\\') || decoded.split('/').some((segment)=>segment==='.'||segment==='..')) {
    throw new DeskHttpError('不支持该 API 路径',400,'E_INVALID_INPUT');
  }
  return path;
}

export function publicDaemonOrigin() {
  const exposed = (window as unknown as {harnessMateBridge?:{daemonUrl?:string}}).harnessMateBridge?.daemonUrl;
  const origin = new URL(exposed ?? window.location.origin);
  if (!['http:','https:'].includes(origin.protocol) || !['127.0.0.1','localhost','[::1]'].includes(origin.hostname)
      || origin.username || origin.password) throw new Error('桌面运行地址不是本地服务');
  return origin.origin;
}

const v10Id='hm.plugin.v10-html-native';
const appContract='application.view.v1';
// Session search already has an authorized, scoped HTTP API. The remaining
// operations use the actual enabled UI peer and its current daemon-issued run ID.
const directServices:Readonly<Record<string,readonly string[]>> = {
  'runtime.requests.v1':['snapshot','resolve','listRules','addRule','deleteRule'],
  'history.source.v1':['discover'],
  'chat.view.v1':['readViewState'],
  'history.import.v1':['preview','import'],
  'browser.v1':['getInfo','getState','open'],
  'interaction.web.v1':['pendingLaunch'],
  'session.inbox.v1':['list','update','markViewed'],
  'session.ledger.v1':['get','update','compareInputs'],
  'harness.usage.v1':['listAccounts'],
  'session.failover.v1':['getPolicy'],
};
const object = (value:unknown):Record<string,unknown>=>value&&typeof value==='object' ? value as Record<string,unknown> : {};

export function createDeskApi(bridge?:PublicTransportBridge):DeskApi {
  const request=async <T>(path:string,opts:DeskRequest={}):Promise<T>=>{
    const local = safePath(path);
    opts.signal?.throwIfAborted();
    const body = opts.body===undefined ? undefined : JSON.stringify(opts.body);
    const method=opts.method??'GET';
    if (bridge) {
      const value=await bridge.call<T>('transport.request',{path:local,method,body},{signal:opts.signal});
      opts.signal?.throwIfAborted();
      return value;
    }
    const preload=(window as unknown as {harnessMate?:PublicTransportBridge}).harnessMate;
    if (preload?.call) {
      const content=await preload.call<T>('transport.request',{path:local,method,body});
      opts.signal?.throwIfAborted();
      return content;
    }
    const response=await fetch(new URL(local,publicDaemonOrigin()),{method,body,signal:opts.signal,
      redirect:'error',credentials:'same-origin',cache:'no-store',headers:{
        Accept:'application/json',...(body!==undefined&&{'Content-Type':'application/json'}),
      }});
    const data: unknown=await response.json().catch(()=>null);
    if (!response.ok) {
      const error=data && typeof data==='object'?data as Record<string,unknown>:{};
      throw new DeskHttpError(typeof error.error==='string'?error.error:typeof object(error.error).message==='string'?String(object(error.error).message):`HTTP ${response.status}`,response.status,
        typeof error.code==='string'?error.code:undefined);
    }
    if (data===null) throw new DeskHttpError('本机 API 返回了非预期响应',502);
    return data as T;
  };

  const invoke=async <T>(contract:string,method:string,args:unknown[]=[],scope:DeskScope={}):Promise<T>=>{
    scope.signal?.throwIfAborted();
    if(contract==='chat.view.v1' && (method!=='readViewState'||!scope.sessionId||!scope.workspaceId||scope.instanceId||args.length!==1||object(args[0]).sessionId!==scope.sessionId)){
      throw new DeskHttpError('Unsupported chat draft read scope',403,'E_PERMISSION_DENIED');
    }
    if(contract==='session.ledger.v1' && method==='compareInputs' && (!scope.sessionId||args.length!==1||typeof args[0]!=='string'||args[0]!==scope.sessionId)){
      throw new DeskHttpError('比对当前工作区只能作用于当前会话',403,'E_PERMISSION_DENIED');
    }
    if (contract==='session.search.v1'&&method==='query') {
      const input=object(args[0]); const query=new URLSearchParams();
      for (const key of ['q','workspaceId','driverId','fromTs','toTs','limit','offset'] as const) {
        const v=input[key]; if(typeof v==='string'||typeof v==='number')query.set(key,String(v));
      }
      if (scope.instanceId)query.set('instanceId',scope.instanceId);
      return request<T>('/api/v1/search/sessions?'+query.toString(),{signal:scope.signal});
    }
    let envelope:{value?:unknown};
    if(bridge?.services){
      envelope=await bridge.services.call<{value?:unknown}>(contract,method,args,{...scope});
    }else{
      if (!Object.hasOwn(directServices,contract)||!directServices[contract]?.includes(method)){
        throw new DeskHttpError('这不是 V10 的公开工作台操作',403,'E_PERMISSION_DENIED');
      }
      const [comp,list]=await Promise.all([
        request<{bindings?:Record<string,string>}>('/api/v1/plugins/composition',{signal:scope.signal}),
        request<{plugins:InstalledPluginInfo[]}>('/api/v1/plugins',{signal:scope.signal}),
      ]);
      const instanceId=comp.bindings?.[appContract];
      const peer=list.plugins.find(p=>(p.instanceId??p.id)===instanceId&&p.id===v10Id
        &&p.sourceKind==='bundled'&&p.enabled&&p.runtimeState==='ACTIVE'
        &&p.providedContracts?.some(item=>item.contract===appContract));
      if(!peer||typeof peer.runId!=='string'||!peer.runId) {
        throw new DeskHttpError('工作台服务尚未绑定：需在当前配置中启用并选用 V10 原样工作台。',503,'E_SERVICE_UNAVAILABLE');
      }
      // Do not retry a mutation after a stale-run response. The review/version
      // checks still happen in the original daemon service under its own policy.
      envelope=await request<{value?:unknown}>('/api/v1/plugin-instances/'+encodeURIComponent(instanceId??'')+'/services/call',{
        method:'POST',signal:scope.signal,body:{
          runId:peer.runId,contract,method,args,instanceId:scope.instanceId,
          sessionId:scope.sessionId,workspaceId:scope.workspaceId,
        },
      });
    }
    scope.signal?.throwIfAborted();
    const response=envelope.value ?? envelope;
    if (response && typeof response==='object' && 'ok' in response) {
      const result=response as {ok:boolean;value?:T;error?:{message?:string;code?:string}};
      if (!result.ok) throw new DeskHttpError(result.error?.message??'服务调用失败',400,result.error?.code);
      if ('value' in result) return result.value as T;
    }
    return response as T;
  };
  return {request,get:<T>(path:string,signal?:AbortSignal)=>request<T>(path,{signal}),invoke};
}
