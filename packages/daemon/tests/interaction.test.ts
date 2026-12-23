import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDaemon } from '../src/server/app.js';
import type { AdapterSessionConfig, NormalizedAdapterEvent, TurnInput } from '../src/harnesses/types.js';
import { registerPanel, type NativeWindow } from '../src/plugins/interaction/provider.js';
import { TextToolTurn } from '../src/plugins/interaction/text-tools.js';
import type { InteractionProvider } from '../src/plugins/interaction/tools.js';
import type { HostPluginContext } from '../src/plugin-host/runtime/lifecycle.js';

afterEach(()=>vi.useRealTimers());

it('rejects stale text requests, stops on provider changes and never forwards partial JSON as a command',async()=>{
  const tool={name:'hm_web_use',generation:'arm1',inputSchema:{},description:'test'};
  const calls=vi.fn(async()=>({text:'ok'}));
  const events:NormalizedAdapterEvent[]=[];
  const resume=vi.fn(async()=>{});
  let authorized=true;
  const turn=new TextToolTurn([tool],{list:()=>[tool],invoke:calls},'s','driver','t',()=>true,()=>authorized,
    async e=>{events.push(e);if(e.type==='tool.call.completed')authorized=false;},resume);
  const marker=turn.prompt().match(/"hmAction":"([^"]+)"/)?.[1];
  const response=JSON.stringify({hmAction:marker,tool:tool.name,args:{action:'snapshot'}});
  expect(turn.consume({type:'message.assistant.completed',turnId:'other',text:response})).toBe(false);
  expect(turn.consume({type:'message.assistant.completed',turnId:'t',text:response.replace(marker!,'old')})).toBe(false);
  expect(turn.consume({type:'message.assistant.completed',turnId:'t',parentToolUseId:'nested',text:response})).toBe(false);
  expect(turn.consume({type:'message.assistant.delta',turnId:'t',text:response})).toBe(true);
  expect(calls).not.toHaveBeenCalled();
  expect(turn.consume({type:'message.assistant.completed',turnId:'t',text:response})).toBe(true);
  expect(turn.consume({type:'turn.completed',turnId:'t'})).toBe(true);
  await vi.waitFor(()=>expect(events.at(-1)?.type).toBe('turn.failed'));
  expect(calls).toHaveBeenCalledTimes(1);
  expect(resume).not.toHaveBeenCalled();
});

it('requires a chosen native window, checks generation and session, rejects arbitrary input and expires on missed heartbeat',async()=>{
  vi.useFakeTimers();
  let ready=false;
  const window:NativeWindow={get ready(){return ready;},close:vi.fn(),update:vi.fn(),execute:vi.fn(async()=>({text:'ok'}))};
  const services=new Map<string,object>();
  let cleanup=()=>{};
  registerPanel({provide:(key:string,service:object)=>services.set(key,service),effect:(start:()=>()=>void)=>{cleanup=start();}} as unknown as HostPluginContext,()=>window);
  const ui=services.get('interaction.windows.v1') as {connect(s:string):{token:string};poll(t:string):unknown;disconnect(t:string):void};
  const tools=services.get('session.interaction.internal') as InteractionProvider;
  const {token}=ui.connect('s');
  expect(tools.describe('s')).toBeUndefined();
  ready=true;
  const {generation}=tools.describe('s')!;
  expect(tools.describe('other')).toBeUndefined();
  const execute=(args:object,s='s',gen=generation)=>tools.execute(s,gen,args,()=>true);
  await expect(execute({action:'click',x:2,y:3},'other')).rejects.toThrow();
  await expect(execute({action:'key',key:'Win+R'})).rejects.toThrow();
  await expect(execute({action:'navigate',url:'https://example.test'})).rejects.toThrow();
  await expect(execute({action:'snapshot',handle:999})).rejects.toThrow();
  await expect(execute({action:'move',x:-1,y:1})).rejects.toThrow();
  await expect(execute({action:'click',x:2,y:3})).resolves.toEqual({text:'ok'});
  expect(window.execute).toHaveBeenCalledTimes(1);
  const steps=[{action:'click',x:2,y:3},{action:'text',text:'hello'},{action:'key',key:'Ctrl+A'}];
  await expect(execute({action:'batch',steps:[...steps,{action:'key',key:'Alt+F4'}]})).rejects.toThrow();
  expect(window.execute).toHaveBeenCalledTimes(1);
  await execute({steps,afterSnapshot:true,region:{x:10,y:0,w:200,h:150}});
  expect(window.execute).toHaveBeenCalledTimes(5);
  expect(window.execute).toHaveBeenLastCalledWith({action:'snapshot',region:{x:10,y:0,w:200,h:150}});
  await execute({action:'snapshot',image:false});
  expect(window.execute).toHaveBeenLastCalledWith({action:'snapshot',image:false});
  const cancelled=execute({steps});
  ui.disconnect(token);
  await expect(cancelled).rejects.toThrow();
  expect(window.execute).toHaveBeenCalledTimes(7);
  expect(()=>ui.poll('wrong')).toThrow();
  ui.connect('s');
  await expect(execute({action:'snapshot'})).rejects.toThrow();
  vi.advanceTimersByTime(9000);
  expect(tools.describe('s')).toBeUndefined();
  expect(window.close).toHaveBeenCalledTimes(2);
  cleanup();
});

it('extends execution timeout for multi-step batches without killing the active window',async()=>{
  vi.useFakeTimers();
  const pendingResolvers: Array<() => void> = [];
  const window:NativeWindow={
    get ready(){return true;},
    close:vi.fn(),
    update:vi.fn(),
    execute:vi.fn(()=>new Promise(resolve=>pendingResolvers.push(()=>resolve({text:'{"controls":[]}'})))),
  };
  const services=new Map<string,object>();
  let cleanup=()=>{};
  registerPanel({provide:(key:string,service:object)=>services.set(key,service),effect:(start:()=>()=>void)=>{cleanup=start();}} as unknown as HostPluginContext,()=>window);
  const ui=services.get('interaction.windows.v1') as {connect(s:string):{token:string};poll(t:string):unknown;disconnect(t:string):void};
  const tools=services.get('session.interaction.internal') as InteractionProvider;
  const {token}=ui.connect('s');
  const {generation}=tools.describe('s')!;
  const steps=[{action:'click',x:2,y:3},{action:'text',text:'hello'},{action:'key',key:'Ctrl+A'}];
  let settled=false;
  const batchPromise=tools.execute('s',generation,{steps,afterSnapshot:true,delayMs:3000,waitStable:true},()=>true)
    .finally(()=>{settled=true;});
  for(let i=0;i<4;i++){
    ui.poll(token);
    await vi.advanceTimersByTimeAsync(4000);
  }
  expect(tools.describe('s')).toBeDefined();
  expect(window.close).not.toHaveBeenCalled();
  // Drain step promises (click/text/key + 3000ms delay + snapshot + 4 waitStable polls)
  for(let i=0;i<30 && !settled;i++){
    while(pendingResolvers.length)pendingResolvers.shift()!();
    ui.poll(token);
    await vi.advanceTimersByTimeAsync(500);
  }
  expect(settled).toBe(true);
  await expect(batchPromise).resolves.toMatchObject({text:expect.stringContaining('"stable"')});
  expect(window.execute).toHaveBeenCalledTimes(8);
  ui.disconnect(token);
  cleanup();
});

it('runs actual peer plugins through MCP and a text-only adapter, with revocation and no model command endpoint on UI',async()=>{
  const root=mkdtempSync(join(tmpdir(),'hm-interaction-'));
  const workspace=join(root,'workspace');
  mkdirSync(workspace);
  const daemon=createDaemon({dataDir:join(root,'daemon'),port:0});
  const required=['core.harness.codex','core.session-model-tools','core.context-bridge','core.git-inspector',
    ...['web-use','computer-use','session-data-default','session-runtime-default','approval-center',
      'approval-policy-default','session-explorer','legacy-compat'].map(name=>'hm.plugin.'+name)];
  daemon.config.disabledPlugins.push(...readdirSync(join(process.cwd(),'../../plugins/bundled')).filter(id=>!required.includes(id)));
  try{
    await daemon.start();
    const plugin='hm.plugin.web-use';
    const instance=daemon.pluginManager.listInstalled().find(p=>p.id===plugin);
    expect(instance?.runtimeState,JSON.stringify(instance?.loadError)).toBe('ACTIVE');
    expect(daemon.pluginManager.listInstalled().find(p=>p.id==='hm.plugin.computer-use')?.runtimeState).toBe('ACTIVE');
    const adapter=daemon.registry.get('codex')!;
    const calls:TurnInput[]=[];
    let mcp:AdapterSessionConfig['pluginMcp'];
    let transport=true;
    let emit:(ev:NormalizedAdapterEvent)=>void=()=>{};
    adapter.createSession=async config=>{
      mcp=config.pluginMcp;
      return {nativeSessionId:null,pluginMcpAvailable:transport&&!!mcp,
        onEvent(fn){emit=fn;return ()=>{};},
        async sendTurn(input){calls.push(input);emit({type:'turn.started',turnId:input.turnId});},
        async interrupt(){},async resolveApproval(){},async dispose(){}};
    };
    const ws=await daemon.sessionManager.addWorkspace(workspace,'test');
    const newSession=()=>daemon.sessionManager.createSession({workspaceId:ws.id,harnessId:'codex',permissionMode:'auto'});
    const a=await newSession();
    const ui=async(sessionId:string,method:string,...args:unknown[])=>{
      const r=await daemon.app.inject({method:'POST',url:'/api/v1/plugin-instances/'+plugin+'/services/call',
        payload:{runId:instance!.packageDigest,contract:'interaction.web.v1',instanceId:plugin,sessionId,method,args}});
      if(r.statusCode!==200)throw new Error(r.body);
      return r.json().value;
    };
    const poll=async(s:string,t:string)=>{
      let command;
      await vi.waitFor(async()=>{command=await ui(s,'poll',t);expect(command.id).toBeTruthy();},{timeout:5000});
      return command!;
    };
    const {token}=await ui(a.id,'connect',a.id);
    await expect(ui(a.id,'execute',token,{action:'snapshot'})).rejects.toThrow();
    const turn=await daemon.sessionManager.sendTurn(a.id,'Test MCP');
    expect(mcp?.token).toBeTruthy();
    const rpc=async(method:string,params?:object)=>(await daemon.app.inject({method:'POST',url:'/api/v1/plugin-tools',
      headers:{authorization:'Bearer '+mcp!.token},payload:{jsonrpc:'2.0',id:1,method,params}})).json().result;
    const list=await rpc('tools/list');
    expect(list.tools.some((t:{name:string})=>t.name==='hm_web_use')).toBe(true);
    expect(JSON.stringify(list)).not.toContain(token);
    const run=(args:object)=>rpc('tools/call',{name:'hm_web_use',arguments:args});
    expect((await run({action:'navigate',url:'file:///bad'})).isError).toBe(true);
    const result=run({action:'click',x:20,y:30});
    const cmd=await poll(a.id,token);
    expect(cmd.action).toMatchObject({x:20,y:30});
    expect((await ui(a.id,'poll',token)).id).toBeUndefined();
    await ui(a.id,'report',token,cmd.id,{text:'clicked'});
    expect((await result).content[0].text).toBe('clicked');
    await ui(a.id,'disconnect',token);
    expect((await run({action:'snapshot'})).isError).toBe(true);
    emit({type:'turn.completed',turnId:turn.turnId});

    const b=await newSession();
    transport=false;
    Object.defineProperty(adapter,'pluginMcpTransport',{value:undefined,configurable:true});
    const ticket=(await ui(b.id,'connect',b.id)).token;
    const {turnId}=await daemon.sessionManager.sendTurn(b.id,'Test plain text');
    expect(mcp).toBeUndefined();
    const hint=calls.at(-1)!.text;
    const marker=hint.match(/"hmAction":"([^"]+)"/)?.[1];
    expect(marker).toBeTruthy();
    const text=JSON.stringify({hmAction:marker,tool:'hm_web_use',args:{action:'snapshot'}});
    emit({type:'message.assistant.delta',turnId,text});
    emit({type:'message.assistant.completed',turnId,text});
    emit({type:'turn.completed',turnId});
    const snap=await poll(b.id,ticket);
    expect(snap.action.action).toBe('snapshot');
    await ui(b.id,'report',ticket,snap.id,{text:'visible button'});
    await vi.waitFor(()=>expect(calls.at(-1)?.text).toContain('visible button'));
    emit({type:'message.assistant.completed',turnId,text:'Example only: '+text});
    emit({type:'turn.completed',turnId});
    await vi.waitFor(async()=>expect((await daemon.app.inject({method:'GET',url:'/api/v1/sessions/'+b.id})).json().session?.status).toBe('idle'));
    expect(calls).toHaveLength(3);
    await ui(b.id,'disconnect',ticket);
  } finally {
    await daemon.stop();
    rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:120});
  }
},60000);
