import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  InstalledPluginInfo, PluginCatalogItem, PluginPanelSnapshot, Session, SessionTriageState,
} from '@harnessmate/protocol';
import type { PluginPreview } from '../src/api/client';
import type { DeskApi, DeskApp } from '../src/plugins/v10-html-native/desk-types';
import type { PublicSlotItemSummary as Page } from '../src/slots/surface-mounter';
import {
  commandOptions, currentCommand, resolveCommand, withPluginCommands, type CommandCatalog,
} from '../src/plugins/v10-html-native/commands';
import { listDataPanels, panelSummary, panelUrl } from '../src/plugins/v10-html-native/data-panels';
import { DataPanel, panelSession } from '../src/plugins/v10-html-native/DataPanel';
import { FileView, fileViewUrl, selectFileView, type SessionFileViewResponse } from '../src/plugins/v10-html-native/FileView';
import { inboxAction, inboxEntries, inboxOwner } from '../src/plugins/v10-html-native/inbox-page';
import { externalChatPage, layoutSnapshot } from '../src/plugins/v10-html-native/chat-peer';
import { ToolsPages, pluginStatus } from '../src/plugins/v10-html-native/ToolsPages';
import { approveInstall, catalogKey, catalogRequest, reviewLines } from '../src/plugins/management/install-review';

const plugin = {
  id:'qa.verify', instanceId:'qa.verify@two', name:'验收工具', enabled:true, builtin:false,
  version:'1.1.0', runtimeState:'ACTIVE', sourceKind:'installed',
  contributes:{
    dataPanels:[{
      id:'releases', title:'交付记录', projection:'recent', columns:[{field:'time',label:'时间'}],
      filters:['harness','status'], placements:['sidebar_tool','composer_action'],
      copySummary:{command:'acceptance',label:'复制交付摘要'}, counts:true, openTurn:true,
    }],
    projections:[{id:'recent',scope:'workspace',events:['turn.completed','turn.failed']}],
  },
} as InstalledPluginInfo;
const workflow = {pluginId:'qa.workflow',pluginName:'工作流',command:'pr-desc',description:'准备说明',template:'only-on-server {{args}}'};
const session = (id:string, extra:Partial<Session>={}):Session =>
  ({id,title:id,status:'idle',workspaceId:'w',lastSeq:1,updatedAt:50,pendingApprovalCount:0,...extra} as Session);
const state = (id:string, extra:Partial<SessionTriageState>={}):SessionTriageState =>
  ({sessionId:id,status:'idle',sessionSeq:1,latestTurnSeq:5,pendingApprovalCount:0,
    meta:{lastViewedTurnSeq:5,updatedAt:90}, ...extra} as SessionTriageState);
const app = (patch:Partial<DeskApp>={}):DeskApp => ({
  plugins:[plugin],sessions:[session('active')],session:session('active'),workspaces:[],
  workspace:{id:'w',name:'QA'},harnesses:[],connected:true,api:{get:vi.fn(),invoke:vi.fn()},
  route:{page:'work'},openManagement:vi.fn(),...patch,
} as unknown as DeskApp);

describe('V10 slash catalog',()=>{
  const base:CommandCatalog={
    commands:[{command:'plan',description:'规划'},{command:'model',description:'模型',supported:false,reason:'不可用'}],
    pluginActions:[
      {kind:'program',program:'sanitize',pluginName:'工具',pluginId:'qa.action',command:'unique-lines',description:'去重'},
      {kind:'program',program:'locked',pluginName:'工具',pluginId:'qa.action',command:'locked',description:'受限',reason:'需要授权'},
    ],
    pluginCommands:[{pluginId:'qa.worker',pluginName:'独立',command:'inspect',description:'检查'}],
  };
  const catalog=withPluginCommands(base,{plugins:[plugin],slashCommands:[workflow,...['model','locked','plan','acceptance']
    .map(command=>({...workflow,command}))]});

  it('retains native, program, worker and workflow provenance without exposing templates',()=>{
    expect(commandOptions(catalog).map(c=>c.command)).toEqual(['plan','model','unique-lines','locked','inspect','acceptance','pr-desc']);
    expect(JSON.stringify(commandOptions(catalog))).not.toContain('only-on-server');
    expect(resolveCommand('/plan now',catalog,'s','h')).toEqual({path:'/api/v1/sessions/s/commands',body:{command:'plan',harnessId:'h',args:'now'}});
    expect(resolveCommand('/unique-lines one\ntwo',catalog,'s','h')).toMatchObject({path:'/api/v1/plugins/actions/s',
      body:{pluginId:'qa.action',args:'one\ntwo'}});
    expect(resolveCommand('/inspect',catalog,'s','h')).toMatchObject({body:{pluginId:'qa.worker'}});
    expect(resolveCommand('/pr-desc details',catalog,'s','h')).toEqual({kind:'workflow',path:'/api/v1/sessions/s/turns'});
    expect(()=>resolveCommand('/model',catalog,'s','h')).toThrow('不可用');
    expect(()=>resolveCommand('/locked',catalog,'s','h')).toThrow('需要授权');
    expect(()=>resolveCommand('/raw',catalog,'s','h')).toThrow('未提供');
  });

  it('refreshes the service catalog before each remote workflow dispatch; no post on failure',async()=>{
    const get=vi.fn().mockResolvedValueOnce(base).mockResolvedValueOnce({plugins:[],slashCommands:[workflow]})
      .mockResolvedValueOnce(base).mockResolvedValueOnce({plugins:[{...plugin,contributes:{slashCommands:[workflow]}}],slashCommands:[]});
    const api={get,request:vi.fn()} as unknown as DeskApi;
    await expect(currentCommand(api,'/pr-desc','s/1','h')).resolves.toEqual({kind:'workflow',path:'/api/v1/sessions/s%2F1/turns'});
    await expect(currentCommand(api,'/pr-desc','s/1','h')).rejects.toThrow('未提供');
    expect(get.mock.calls[0]?.[0]).toBe('/api/v1/sessions/s%2F1/commands');
    expect(get.mock.calls[1]?.[0]).toBe('/api/v1/plugins');
    expect(api.request).not.toHaveBeenCalled();
  });

  it('does not consult a second endpoint for native commands, or dispatch paths as commands',async()=>{
    const get=vi.fn().mockResolvedValue(base);
    const api={get} as unknown as DeskApi;
    await expect(currentCommand(api,'/plan','s','h')).resolves.toMatchObject({path:'/api/v1/sessions/s/commands'});
    await expect(currentCommand(api,'/tmp/package','s','h')).resolves.toBeUndefined();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('routes summary commands to a read-only instance-scoped panel instead of a model turn',()=>{
    expect(resolveCommand('/acceptance',catalog,'s/1','h')).toMatchObject({
      kind:'summary',path:'/api/v1/sessions/s%2F1/plugin-panels/qa.verify%40two/releases',
    });
    expect(()=>resolveCommand('/acceptance untrusted',catalog,'s','h')).toThrow('单独发送');
  });
});

describe('V10 declarative panels and authorized file viewers',()=>{
  const entry=listDataPanels([plugin])[0]!;
  it('checks active owner and matching projection, and scopes workspace panels to that workspace',()=>{
    expect(listDataPanels([{...plugin,enabled:false},{...plugin,loadError:'x'},{...plugin,runtimeState:'PENDING'},
      {...plugin,contributes:{...plugin.contributes,projections:[]}}])).toEqual([]);
    const desk=app({session:session('foreign',{workspaceId:'w2'}),sessions:[session('old',{status:'archived'}),session('mine')]});
    expect(panelSession(desk,entry)?.id).toBe('mine');
    expect(panelSession(desk,{...entry,scope:'session'})).toBeUndefined();
    expect(panelUrl('s',entry,{offset:25,harnessId:'h/1',event:'turn.failed'})).toContain('harnessId=h%2F1&event=turn.failed&offset=25');
  });
  it('shows only declared controls and formats counts rather than file contents',()=>{
    const html=renderToStaticMarkup(<DataPanel app={app()} entry={entry}/>);
    for(const text of ['交付记录','复制交付摘要','筛选引擎','筛选轮次状态'])expect(html).toContain(text);
    expect(html).not.toContain('<iframe');
    const data={counts:[{harnessId:'h',event:'turn.completed',count:4},{harnessId:'h',event:'turn.failed',count:2}],
      rows:[{files:['do-not-copy']}]} as unknown as PluginPanelSnapshot;
    expect(panelSummary('摘要',data)).toBe('摘要\nh · 完成 4 / 失败 2');
  });
  const preview={
    dependencyStatus:'ready',file:{content:'literal **source**'},
    preview:{format:'markdown',pluginName:'选中的查看器',content:'**rendered**\n\n<script>test</script>\n\n![test](https://example.invalid/x)'},
  } as unknown as SessionFileViewResponse;
  it('renders selected file-view preview safely for both source and attachment surfaces',()=>{
    expect(fileViewUrl('s/a','src/a b.md')).toBe('/api/v1/sessions/s%2Fa/file-view?path=src%2Fa%20b.md');
    for(const attachment of [false,true]) {
      const html=renderToStaticMarkup(<FileView result={preview} attachment={attachment}/>);
      expect(html).toContain('<strong>rendered</strong>');
      expect(html).not.toMatch(/<script|<img|example\.invalid/);
      expect(html).toContain('选中的查看器');
    }
    expect(selectFileView(preview,true)).toMatchObject({format:'text',content:'literal **source**'});
  });
  it('never renders stale preview markup after denial',()=>{
    const denied={...preview,dependencyStatus:'unavailable',dependencyMessage:'无权使用'} as SessionFileViewResponse;
    const html=renderToStaticMarkup(<FileView result={denied}/>);
    expect(html).toContain('无权使用');
    expect(html).toContain('literal **source**');
    expect(html).not.toContain('rendered');
  });
});

describe('V10 scoped inbox',()=>{
  const owner={...plugin,provides:['session.inbox.v1']};
  const page={slot:'workspace.pages',id:'session-inbox',instanceId:plugin.instanceId!};
  const entries=inboxEntries(
    [session('ok'),session('attention',{status:'awaiting_approval',lastSeq:2}),session('not-bound'),session('archived',{status:'archived'})],
    [state('ok'),state('archived'),state('not-here'),state('attention')],
  );
  it('passes only projected, bound, non-archived entries to the correct inbox',()=>{
    expect(inboxOwner([owner],page)).toBe(owner);
    expect(inboxOwner([owner],{...page,id:'other'})).toBeUndefined();
    expect(inboxOwner([owner],{...page,instanceId:'other'})).toBeUndefined();
    expect(inboxOwner([{...owner,enabled:false}],page)).toBeUndefined();
    expect(entries.map(e=>[e.session,e.group])).toEqual([
      [{id:'attention',title:'attention'},'needs_attention'],[{id:'ok',title:'ok'},'normal'],
    ]);
  });
  it('validates action and owner at the moment of the write, including workspace and instance',async()=>{
    const get=vi.fn().mockResolvedValue({status:'ready',instanceId:page.instanceId});
    const invoke=vi.fn().mockResolvedValue(state('ok'));
    const api={get,invoke} as unknown as DeskApi;
    const signal=new AbortController().signal;
    await inboxAction(api,page.instanceId,entries,'update',{sessionId:'ok',patch:{pinned:true}},signal,'w');
    expect(get.mock.calls[0]?.[0]).toContain('workspaceId=w');
    expect(invoke).toHaveBeenCalledWith('session.inbox.v1','update',['ok',{pinned:true}],
      {sessionId:'ok',workspaceId:'w',instanceId:page.instanceId,signal});
    await inboxAction(api,page.instanceId,entries,'viewed',{sessionId:'ok',throughTurnSeq:100},signal,'w');
    expect(invoke).toHaveBeenLastCalledWith('session.inbox.v1','markViewed',
      ['ok',{throughTurnSeq:5,observedUpdatedAt:90}],expect.anything());
  });
  it('rejects stale bindings, unowned sessions, malformed patches, cancellation and other verbs',async()=>{
    const get=vi.fn().mockResolvedValue({status:'ready',instanceId:'another'});
    const invoke=vi.fn();
    const api={get,invoke} as unknown as DeskApi;
    const ctl=new AbortController();
    const run=(action:string,params:Record<string,unknown>)=>inboxAction(api,page.instanceId,entries,action,params,ctl.signal);
    await expect(run('update',{sessionId:'ok',patch:{pinned:true}})).rejects.toThrow('绑定已变化');
    await expect(run('viewed',{sessionId:'not-bound'})).rejects.toThrow('不属于');
    await expect(run('update',{sessionId:'ok',patch:{pinned:true,evil:true}})).rejects.toThrow();
    await expect(run('unknown',{sessionId:'ok'})).rejects.toThrow('不支持');
    ctl.abort();
    await expect(run('viewed',{sessionId:'ok'})).rejects.toThrow();
    expect(get).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('external chat requires an explicit active binding',()=>{
  const chat={...plugin,sourceKind:'dev',provides:['application.view.v1','chat.view.v1']} as InstalledPluginInfo;
  const page={id:'chat',slot:'workspace.pages',instanceId:chat.instanceId} as Page;
  const ready={status:'ready',instanceId:chat.instanceId!,source:'session'};
  it('does not replace native chat merely because a peer is installed',()=>{
    expect(externalChatPage(ready,[chat],[page])).toBe(page);
    expect(externalChatPage({...ready,source:'workspace'},[chat],[page])).toBe(page);
    expect(externalChatPage({...ready,source:'composition'},[chat],[page])).toBe(page);
    for(const selection of [undefined,{...ready,source:'single'},{...ready,status:'unavailable'},{...ready,instanceId:'old'}])
      expect(externalChatPage(selection,[chat],[page])).toBeUndefined();
    for(const candidate of [{...chat,builtin:true},{...chat,enabled:false},{...chat,loadError:'bad'},{...chat,provides:['anything']}])
      expect(externalChatPage(ready,[candidate],[page])).toBeUndefined();
    expect(externalChatPage(ready,[chat],[{...page,id:'application'}])).toBeUndefined();
  });
  it('supplies required launcher and composer fields without exposing private CLI data',()=>{
    const harnesses=[{
      id:'codex',health:'ready',displayName:'Codex',binaryPath:'private-path',accountSummary:'private-account',
      models:[{id:'a',displayName:'Alpha',supportedEfforts:['high'],privateValue:'private-nested'}],
      defaultModelId:'a',capabilities:{permissionModes:['plan'],reasoningEfforts:['high'],detail:'private-meta'},
    },{id:'catalog-pending'}] as unknown as DeskApp['harnesses'];
    const out=layoutSnapshot(app({harnesses})).harnesses;
    expect(out[0].models.length).toBe(1);
    expect(out[0].defaultModelId).toBe('a');
    expect(out[0].models[0].supportedEfforts).toEqual(['high']);
    expect(out[0].capabilities.permissionModes).toEqual(['plan']);
    expect(out[1].models.length).toBe(0);
    expect(out[1].capabilities.permissionModes).toEqual([]);
    expect(JSON.stringify(out)).not.toContain('private-');
  });
  it('publishes selection but neither drafts, transcript, workflow templates nor inactive sessions',()=>{
    const snapshot=layoutSnapshot(app({sessions:[session('inactive')],draft:'do-not-publish',slashCommands:[workflow]}),'t1');
    expect(snapshot.selectedSessionId).toBe('active');
    expect(snapshot.focusedTurn).toEqual({sessionId:'active',turnId:'t1'});
    expect(JSON.stringify(snapshot)).not.toMatch(/inactive|do-not-publish|only-on-server/);
  });
});

describe('management, provenance and trust',()=>{
  const digest='a'.repeat(64);
  const row={...plugin,source:'remote',registryUrl:'https://registry.invalid/a/index.json?secret=unused',
    packageDigest:digest,installed:false,tags:[]} as PluginCatalogItem;
  const preview={manifest:{...plugin,entry:'entry.js',main:'isolated.js',permissions:['storage:plugin'],
    contributes:{harnesses:[{command:'qa-driver',args:['--test']}],mcpPresets:[{name:'Demo',command:'qa-mcp',args:['serve']}]}},
    digest,installedDigest:digest,installedVersion:'1.0.0',requiresTrust:true} as unknown as PluginPreview;
  it('separates identity of matching versions by registry and digest; displays source without URL secrets',()=>{
    const request=catalogRequest(row);
    expect(request).toEqual({mode:'remote_index',pluginId:plugin.id,version:plugin.version,registryUrl:row.registryUrl,packageDigest:digest});
    expect(catalogKey(row)).not.toBe(catalogKey({...row,registryUrl:'https://other.invalid/list.json'}));
    expect(catalogKey(row)).not.toBe(catalogKey({...row,packageDigest:'b'.repeat(64)}));
    const details=reviewLines(request,preview).join('\n');
    expect(details).not.toContain('secret=');
    for(const label of ['registry.invalid/a/index.json','1.0.0 → 1.1.0','storage:plugin','entry.js','isolated.js','qa-driver --test','qa-mcp serve'])
      expect(details).toContain(label);
    expect(()=>catalogRequest({...row,signatureStatus:'invalid'})).toThrow();
    expect(()=>catalogRequest({...row,registryUrl:undefined})).toThrow();
    expect(()=>approveInstall(request,{...preview,digest:'b'.repeat(64)},()=>true)).toThrow();
  });
  it('the currently installed snapshot requires an exact digest match and an explicit decision',()=>{
    const request={mode:'installed',pluginId:plugin.id} as const;
    const confirm=vi.fn(()=>true);
    expect(()=>approveInstall(request,preview,confirm,'b'.repeat(64))).toThrow();
    expect(()=>approveInstall(request,{...preview,installedDigest:null},confirm,digest)).toThrow();
    expect(()=>approveInstall(request,{...preview,requiresTrust:false},confirm,digest)).toThrow();
    expect(confirm).not.toHaveBeenCalled();
    expect(approveInstall(request,preview,()=>false,digest)).toBeUndefined();
    expect(approveInstall(request,preview,confirm,digest)).toEqual({
      ...request,expectedDigest:digest,expectedInstalledDigest:digest,trustCode:true,
    });
    expect(confirm).toHaveBeenCalledTimes(1);
  });
  it('renders actionable state, source and version instead of reporting failed or pending plugins as active',()=>{
    const broken={...plugin,loadError:'快照待确认',requiresReconfirmation:true,packageDigest:digest};
    const html=renderToStaticMarkup(<ToolsPages app={app({plugins:[broken],route:{page:'plugin-detail',id:plugin.instanceId}})}/>);
    for(const text of ['快照待确认','待重新确认信任','外部导入','查看版本与更新','重新确认信任',digest])
      expect(html).toContain(text);
    expect(pluginStatus({...plugin,runtimeState:'PENDING'})).toBe('等待依赖');
    expect(pluginStatus({...plugin,loadError:'err'})).toBe('加载失败');
    expect(pluginStatus({...plugin,enabled:false})).toBe('已停用');
  });
});
