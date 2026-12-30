import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {expect,it,vi} from 'vitest';
import {createDaemon} from '../src/server/app.js';
import {PluginCapabilities} from '../src/plugins/plugin-capabilities.js';
import {readPluginPackage} from '../src/plugins/plugin-package.js';
import {DesktopImportQueue} from '../src/plugins/desktop-import-queue.js';
import {sessionPluginProject} from '../src/plugins/developer-tools/session-project.js';
import type {NormalizedAdapterEvent} from '../src/harnesses/types.js';

function setup(developer=false) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'hm-project-')));
  const workspace=path.join(root,'workspace');
  const bundled=path.join(root,'bundled');
  fs.mkdirSync(bundled);
  fs.mkdirSync(workspace);
  const id='hm.plugin.developer-tools';
  if(developer)fs.cpSync(path.resolve('../../plugins/bundled',id),path.join(bundled,id),{recursive:true});
  const open=(pluginSafeMode=false)=>createDaemon({dataDir:path.join(root,'user'),bundledPluginsDir:bundled,port:0,pluginSafeMode});
  return {root,workspace,open};
}

it('routes an ordinary desktop turn through the real session MCP, approval broker and developer provider',async()=>{
  const {root,workspace}=setup();
  const daemon=createDaemon({dataDir:path.join(root,'session'),port:0,
    bundledPluginsDir:process.env.HM_TEST_PROJECT_BUNDLE||path.resolve('../../plugins/bundled')});
  let token='';
  let emit:((ev:NormalizedAdapterEvent)=>void)|undefined;
  const mcp=async(method:string,params:object={})=>(await daemon.app.inject({
    method:'POST',url:'/api/v1/plugin-tools',headers:{authorization:'Bearer '+token},
    payload:{jsonrpc:'2.0',id:1,method,params},
  })).json();
  try {
    await daemon.start();
    daemon.registry.get('codex')!.createSession=async config=>{
      token=config.pluginMcp?.token??'';
      return {nativeSessionId:'fixture-session',pluginMcpAvailable:!!token,
        onEvent(fn){emit=fn;return ()=>{emit=undefined;};},
        async sendTurn({turnId}){emit?.({type:'turn.started',turnId});},
        async interrupt(){},async resolveApproval(){},async dispose(){}};
    };
    const ws=await daemon.sessionManager.addWorkspace(workspace);
    const session=await daemon.sessionManager.createSession({workspaceId:ws.id,harnessId:'codex',permissionMode:'manual'});
    const turn=await daemon.sessionManager.sendTurn(session.id,'请在本项目创建插件');
    expect(token).toBeTruthy();
    expect((await mcp('tools/list')).result.tools).toContainEqual(expect.objectContaining({name:'hm_plugin_project'}));
    const work=mcp('tools/call',{name:'hm_plugin_project',arguments:{action:'create'}});
    await vi.waitFor(()=>expect(daemon.sessionManager.listPendingApprovals(session.id).length).toBe(1),{timeout:5000});
    const approval=daemon.sessionManager.listPendingApprovals(session.id)[0]!;
    await daemon.sessionManager.resolveRuntimeRequest(approval.id,{decision:'allow_once'},'desktop');
    const reply=await work;
    expect(reply.result.isError,JSON.stringify(reply.result)).not.toBe(true);
    const project=JSON.parse(reply.result.content[0].text);
    expect(project.state).toBe('created');
    expect(fs.existsSync(path.join(workspace,project.directory,'harnessmate-plugin.json'))).toBe(true);
    emit?.({type:'turn.completed',turnId:turn.turnId});
  } finally {await daemon.stop();fs.rmSync(root,{recursive:true,force:true});}
},60000);

it('requires a new approval after cancellation and does not interrupt an active session',async()=>{
  const apply=vi.fn(async()=>({}));
  let busy=true;
  const queue=new DesktopImportQueue(()=>busy,apply);
  const send=vi.spyOn(queue,'requestConfirmation').mockImplementation(()=>{});
  const review={id:'core.a',expected:'old',directory:'dir',digest:'new',builtin:true};
  try {
    queue.submit(review,true,'a');
    queue.decide(send.mock.calls[0]![0],'ordinary');
    expect(queue.status('dir','a')?.state).toBe('cancelled');
    expect(queue.status('dir','b')).toBeUndefined();
    queue.submit(review,true,'a');
    queue.decide(send.mock.calls[1]![0],'peer');
    expect(queue.status('dir','a')?.state).toBe('waiting_for_idle');
    expect(apply).not.toHaveBeenCalled();
    busy=false;
    await vi.waitFor(()=>expect(queue.status('dir','a')?.state).toBe('applied'),{timeout:4000});
    expect(apply).toHaveBeenCalledOnce();
  } finally {queue.close();}
});

it('publishes changed plugins together, keeps the previous set on failure and persists a good set',async()=>{
  const {root,workspace,open}=setup();
  const ids=['core.first','core.second'];
  const write=(dir:string,text:string)=>fs.writeFileSync(path.join(dir,'index.mjs'),text==='bad'
    ?"export function apply(){throw Error('bad candidate')}"
    :"export function apply(){} // "+text);
  const shipped=ids.map(id=>{
    const dir=path.join(root,'bundled',id);fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir,'harnessmate-plugin.json'),JSON.stringify({id,name:id,description:id,
      version:'1.0.0',main:'index.mjs',executionMode:'in-process',contributes:{}}));
    write(dir,'one');fs.cpSync(dir,path.join(workspace,id),{recursive:true});return dir;
  });
  let daemon=open();
  const pm=()=>daemon.pluginManager;
  const current=()=>ids.map(id=>pm().getInstancePackageRoot(id)?.digest);
  const digests=(dirs:string[])=>dirs.map(dir=>readPluginPackage(dir).digest);
  const tool=sessionPluginProject(async<T>(url:string,body?:unknown)=>(url.endsWith('workspaces')
    ?{workspaces:[{id:'ws',rootPath:workspace}]}:await pm().desktopProject(body as Record<string,string>)) as T);
  const release=async()=>{
    const out=JSON.parse(await tool.handler({action:'publish',projects:ids,version:'1.2.0'},{workspaceId:'ws',sessionId:'s'}));
    return pm().desktopPreview(path.join(workspace,out.directory));
  };
  try {
    await pm().reloadAll();
    const dirs=ids.map(id=>path.join(workspace,id));
    write(dirs[0]!,'two');write(dirs[1]!,'bad');
    await expect(pm().desktopImport(await release(),false)).rejects.toThrow();
    expect(current()).toEqual(digests(shipped));
    write(dirs[1]!,'two');
    const review=await release();
    await pm().desktopImport(review,false);
    expect(current()).toEqual(digests(dirs));
    await expect(pm().desktopImport(review,false)).rejects.toThrow('已是该版本');
    await daemon.stop();daemon=open();await pm().reloadAll();
    expect(current()).toEqual(digests(dirs));
    write(dirs[0]!,'three');
    await pm().desktopImport(await release(),false);
    expect(current()).toEqual(digests(dirs));
    expect(digests(shipped)).not.toEqual(current());
  } finally {await daemon.stop();fs.rmSync(root,{recursive:true,force:true});}
},30000);

it('ordinary model tool lease creates a scoped project, requests confirmation, watches edits and reports activation',async()=>{
  const {root,workspace,open}=setup(true);
  const daemon=open();
  const pm=daemon.pluginManager;
  daemon.app.get('/api/v1/workspaces',async()=>({workspaces:[{id:'ws',rootPath:workspace}]}));
  const send=vi.spyOn(pm.desktopImports,'requestConfirmation').mockImplementation(()=>{});
  try {
    await pm.reloadAll();
    const caps=new PluginCapabilities(pm,()=>'http://127.0.0.1:1');
    const session={id:'session',workspaceId:'ws'};
    const tools=caps.getTools(session);
    const tool=tools.find(t=>t.kind==='isolated'&&t.toolName==='plugin_project');
    expect(tool, JSON.stringify(pm.listInstalled().map(p=>[p.runtimeState,p.loadError]))).toBeTruthy();
    expect(tool?.name).toBe('hm_plugin_project');
    const lease=caps.openLease(session,'fake',tools);
    const call=async(action:string,opts:Record<string,unknown>={})=>JSON.parse(
      await caps.dispatchLeaseTool(lease,tool!.name,{action,...opts}));
    expect((await call('list'))[0].id).toBe('hm.plugin.developer-tools');
    await expect(call('create',{directory:'..'})).rejects.toThrow();
    const {id,directory}=await call('create');
    const file=path.join(workspace,directory,'ui/index.html');
    expect(fs.readFileSync(file,'utf8')).toContain('字数统计');
    const first=await call('check',{directory,id});
    expect(first.state).toBe('validated');
    const submit=vi.spyOn(pm.desktopImports,'submit');
    expect((await call('connect',{directory,id})).state).toBe('awaiting_confirmation');
    expect(submit).toHaveBeenCalledOnce();
    expect(pm.listInstalled().some(p=>p.id===id)).toBe(false);
    pm.desktopImports.decide(send.mock.calls[0]![0],'ordinary');
    await vi.waitFor(async()=>expect(await call('status',{id,directory})).toMatchObject(
      {runtime:'ACTIVE',linked:true,request:{state:'applied'}}),{timeout:5000});
    expect(pm.isTrustedLocalUiCaller(id)).toBe(false);
    fs.appendFileSync(file,'<!-- updated -->');
    await vi.waitFor(()=>expect(pm.getInstancePackageRoot(id)?.digest).not.toBe(first.digest),{timeout:5000});
    expect((await call('reload',{id,directory})).runtime).toBe('ACTIVE');
    const copy=await call('export',{id});
    expect(fs.readFileSync(path.join(workspace,copy.directory,'ui/index.html'),'utf8')).toContain('updated');
    lease.release();
    await expect(call('list')).rejects.toThrow();
  } finally {
    await daemon.stop();fs.rmSync(root,{recursive:true,force:true});
  }
},30000);

it('desktop approval runs an external in-process provider across updates, rollback, safe mode and restart',async()=>{
  const {root,workspace,open}=setup();
  const id='user.project-demo';
  const file=path.join(workspace,'index.mjs');
  const markers=path.join(root,'executed');
  const write=(version:string)=>fs.writeFileSync(file,"import fs from 'node:fs';export function apply(ctx){fs.writeFileSync("+JSON.stringify(markers)+","+JSON.stringify(version)+")}");
  fs.writeFileSync(path.join(workspace,'harnessmate-plugin.json'),JSON.stringify({id,name:id,description:id,
    version:'1.0.0',apiVersion:4,engines:{pluginApi:'^4.0'},main:'index.mjs',executionMode:'in-process',contributes:{}}));
  let daemon=open();
  const start=async(safe=false)=>{await daemon.stop();daemon=open(safe);await daemon.pluginManager.reloadAll();};
  const value=()=>fs.readFileSync(markers,'utf8');
  const pm=()=>daemon.pluginManager;
  const install=()=>pm().desktopImport(pm().desktopPreview(workspace),false);
  try{
    await pm().reloadAll();
    write('one');
    const old=pm().desktopPreview(workspace);
    write('two');
    await expect(pm().desktopImport(old,false)).rejects.toThrow();
    await install();
    expect(value()).toBe('two');
    expect(pm().isTrustedLocalUiCaller(id)).toBe(true);
    expect(pm().permissions?.isGranted(pm().listInstalled()[0]!,'session:read','workspace')).toBe(true);
    write('three');await install();expect(value()).toBe('three');
    await pm().rollbackPlugin(id);expect(value()).toBe('two');
    await start(true);expect(pm().isInstanceEnabled(id)).toBe(false);
    await start();expect(pm().isInstanceEnabled(id)).toBe(true);
    expect(pm().isTrustedLocalUiCaller(id)).toBe(true);
    await pm().togglePlugin(id,false);await pm().togglePlugin(id,true);
    expect(pm().isTrustedLocalUiCaller(id)).toBe(true);
    await pm().desktopImport(pm().desktopPreview(workspace),true);
    write('four');await vi.waitFor(()=>expect(value()).toBe('four'),{timeout:5000});
    await pm().unlinkDevPlugin(id);
    expect(value()).toBe('two');
  } finally {await daemon.stop();fs.rmSync(root,{recursive:true,force:true});}
},30000);
