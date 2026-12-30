import { AtelierSelect } from './AtelierSelect';
import type {
  AddMcpServerRequest, HarnessInfo, InstalledPluginInfo, McpServerEntry, PluginPermission, PluginSettingsDescriptorV1, RemoteAccessStatus, Session, Workspace,
} from '@harnessmate/protocol';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { TrustedModulePageBridge } from '../../slots/TrustedPluginModuleHost';
import { MountedPage } from './WorkspacePages';
import { PluginCustomization, PluginInbox, PluginProjects } from './PluginCustomization';
import {
  formatCliModelFallbackLabel,
  getCliEngineProfile,
  getCliEngineVisual,
  type V10CliEngineConfigField as CliEngineConfigField,
} from './engine-profiles';
import { EngineLogo } from './brand-icons';
import { EngineConstellation } from './EngineConstellation';
import { DraftReview } from './DraftReview';
import { QRCodeSVG } from 'qrcode.react';
import { confirmedPairingQr } from './paired-qr';
import { PolicyEditor } from './Failover';
import { Worktrees } from './SessionExtras';
import { UsageCenter } from './UsageCenter';
import { CodexAccountsPanel } from './CodexAccountsPanel';
import { ArenaPage } from './ArenaPage';
import { PromptLibrary } from './PromptLibrary';
import { DiagnosticsPanel } from './DiagnosticsPanel';
import { Icon, Page, Ribbon, Surface } from './blue-ui';
import { NativeBrowserPanel } from './NativeBrowserPanel';
import { formatContextTokensShort, NativeConfigSurface } from './NativeConfigSurface';
import type { DeskApp, PageId } from './desk-types';
import { COMPOSER_SCENE_OPTIONS, readV10Preferences, saveV10Preferences, type V10Preferences } from './tools-preferences';
import { sendTestNotification } from './attention-notifier';
import { isMcpConfigurableEngine, mcpEntryCanModify, mcpEntryCanToggle, supportsMcpTransport } from './tools-mcp-policy';

const CONNECT = [
  ['engines','引擎'], ['agy','AGY 工作台'], ['plugins','插件'], ['mcp','MCP'], ['mobile','移动配对'], ['builder','插件工坊'],
] as const;
const TOOL = {
  desktop: { icon:'columns', title:'桌面浏览器', num:'01', desc:'在独立视图里检查网页与操作记录。' },
  headless: { icon:'terminal', title:'无头浏览器', num:'02', desc:'把自动检查与人工观察分开。' },
  messages: { icon:'paper', title:'消息工作室', num:'03', desc:'撰写接力摘要、变更通知与发布说明。' },
  worktrees: { icon:'git', title:'Git 工作树', num:'04', desc:'查看项目分支、关联会话，创建独立工作树。' },
  usage: { icon:'wave', title:'账号与用量', num:'05', desc:'管理引擎账号，查看额度、运行日志和会话用量。' },
  arena: { icon:'switch', title:'多引擎对比', num:'06', desc:'同一需求并发交给 2–3 个就绪引擎，实时对比结果与步骤。' },
  templates: { icon:'paper', title:'提示词模板库', num:'07', desc:'沉淀可复用的工程提示词与变量插槽，一键填入会话草稿。' },
  diagnostics: { icon:'shield', title:'系统健康体检', num:'08', desc:'检查微内核纯度、插件运行态与全引擎矩阵，一键复制诊断报告。' },
};

function Btn({ children, onClick, style='', disabled=false }: { children: ReactNode; onClick: () => void; style?: string; disabled?: boolean }) {
  return <button type="button" className={'btn '+style} onClick={onClick} disabled={disabled}>{children}</button>;
}
function Row({ title, detail, action }: { title:string; detail?:ReactNode; action?:ReactNode }) {
  return <div className="list-line"><div className="fit"><h3>{title}</h3>{detail && <p>{detail}</p>}</div>{action}</div>;
}
function Badge({children,style=''}:{children:ReactNode;style?:string}) {
  return <span className={'badge '+style}>{children}</span>;
}
function Tile({name,tone,customIcon,title,description,num,numTone,children}:{name:string;tone?:string;customIcon?:ReactNode;title:string;description:string;num:string;numTone?:'good'|'warn';children:ReactNode}) {
  return <article className="feature-card"><div className="feature-top">{customIcon ?? <span className={tone?'eng-icon '+tone:'eng-icon'}><Icon name={name}/></span>}<span className={'feature-number'+(numTone?' is-'+numTone:'')}>{num}</span></div>
    <h3>{title}</h3><p>{description}</p>{children}</article>;
}
function Tabs({entries,value,onChange,label}:{entries:readonly (readonly [string,string])[]; value:string; onChange:(value:string)=>void;label:string}) {
  const id=useId();
  return <div className="tabs" role="tablist" aria-label={label}>
    {entries.map(([key,text],i)=><button key={key} type="button" id={id+key} className={'tab '+(key===value?'current':'')}
      role="tab" aria-selected={key===value} tabIndex={key===value?0:-1}
      onClick={()=>onChange(key)} onKeyDown={(e)=>{
        let j: number|undefined;
        if(e.key==='ArrowLeft') j=(i+entries.length-1)%entries.length;
        else if(e.key==='ArrowRight') j=(i+1)%entries.length;
        else if(e.key==='Home')j=0; else if(e.key==='End')j=entries.length-1;
        const next=j===undefined?undefined:entries[j]?.[0]; if(!next)return;
        e.preventDefault();
        const owner=e.currentTarget.getRootNode();
        onChange(next);
        if(owner instanceof Document||owner instanceof ShadowRoot)requestAnimationFrame(()=>owner.getElementById(id+next)?.focus());
      }}>{text}</button>)}
  </div>;
}
const WIDE_FACT_KEYS = new Set(['可用模型', '能力矩阵', 'CLI 文件', '原生命令', '登录凭据', '目录', '包摘要', '声明的权限']);
function Facts({ rows }: { rows: readonly (readonly [string,ReactNode])[] }) {
  return <dl className="p6-facts">{rows.map(([name,text])=><div key={name} className={WIDE_FACT_KEYS.has(name)?'is-wide':undefined}><dt>{name}</dt><dd>{text}</dd></div>)}</dl>;
}
function StepList({ steps, active, label }: { steps: readonly string[]; active:number; label:string }) {
  return <ol className="p6-steps" aria-label={label}>{steps.map((step,i)=><li key={step} className={i<=active?'was':''}
    aria-current={i===active?'step':undefined}><span>{i<active?<Icon name="check" size={12}/>:String(i+1).padStart(2,'0')}</span>{step}</li>)}</ol>;
}
function Pass({icon,tone,customIcon,kicker,title,description,state}:{icon:string;tone?:string;customIcon?:ReactNode;kicker:string;title:string;description:ReactNode;state?:ReactNode}) {
  return <div className="p6-engine-pass p6-engine-profile">{customIcon ?? <span className={tone?'eng-icon '+tone:undefined}><Icon name={icon} size={21}/></span>}<div className="fit">
    <div className="p6-annotation">{kicker}</div><strong>{title}</strong><p>{description}</p></div>{state}</div>;
}
function Empty({ title, children }: {title:string; children:ReactNode}) {
  return <div className="p6-empty"><span className="p6-empty-icon"><Icon name="alert" size={21}/></span><div><h3>{title}</h3><p>{children}</p></div></div>;
}
function ErrorNote({error}: {error?:unknown}) {
  return error ? <p className="p6-inline-note" role="status">{error instanceof Error ? error.message : '读取本地服务失败'}</p> : null;
}
function useRecord<T>(get:(signal:AbortSignal)=>Promise<T>, key:string) {
  const [data,setData]=useState<{key:string;value?:T;error?:unknown}>({key});
  const [rev,setRev]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    setData({key});
    void get(controller.signal).then((value)=>{if(!controller.signal.aborted)setData({key,value});},
      (error:unknown)=>{if(!controller.signal.aborted)setData({key,error});});
    return ()=>controller.abort();
    // Re-fetch when the capability, page target, or explicit revision changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[key,rev]);
  return {...(data.key===key?data:{key}),refresh:()=>setRev((n)=>n+1)};
}
function ready(h:HarnessInfo){return h.health==='ready';}
function engineIcon(h:HarnessInfo) {
  return getCliEngineVisual(h.kind, h.id).icon;
}
function engineTone(h:HarnessInfo) {
  return getCliEngineVisual(h.kind, h.id).toneClass;
}
function engineStatus(h:HarnessInfo) {
  switch(h.health) {
    case 'ready':return '就绪';
    case 'unauthenticated':return '需要登录';
    case 'degraded':return '探测异常';
    case 'unavailable':return h.binaryPath?'暂不可用':'未检测到 CLI';
  }
}
function engineGuidance(h:HarnessInfo) {
  const profile = getCliEngineProfile(h);
  if(h.health==='ready')return '已通过探测；无需在此登录。';
  if(h.health==='unauthenticated')return (profile?.loginHint ?? '到对应 CLI 完成登录，再回这里重新检测。') + ' 此页不读取或保存凭据。';
  if(!h.binaryPath)return (profile?.installHint ?? '请在本机安装此引擎的 CLI，并让桌面服务能找到它，再重新检测。') + ' 此页不会自动安装。';
  return '已找到 CLI。请用它自带的命令检查能否启动及版本，再回这里重新检测。';
}
/** Discard a forced observation only after the regular catalog catches up to it. */
export function probeCatalogMatches(force:HarnessInfo,catalog:HarnessInfo|null|undefined) {
  return !!catalog&&force.id===catalog.id&&force.health===catalog.health&&force.version===catalog.version&&
    force.binaryPath===catalog.binaryPath&&force.healthMessage===catalog.healthMessage&&
    force.defaultModelId===catalog.defaultModelId&&force.models.length===catalog.models.length&&
    force.models.every((m,i)=>m.id===catalog.models[i]?.id&&m.displayName===catalog.models[i]?.displayName);
}
function engineDefault(h:HarnessInfo){
  const matched = h.models.find((m)=>m.id===h.defaultModelId||m.isDefault)?.displayName;
  if (matched) return matched;
  return h.defaultModelId ? formatCliModelFallbackLabel(h.defaultModelId) : '未提供';
}
function engineCardSummary(h:HarnessInfo){
  const profile = getCliEngineProfile(h);
  if(ready(h)){
    const ver = h.version ? `v${h.version}` : '';
    const count = h.models.length > 0 ? `${h.models.length} 个模型` : '';
    const def = engineDefault(h);
    const parts = [ver, count, def !== '未提供' ? `默认 ${def}` : ''].filter(Boolean);
    if (parts.length === 1 && profile?.protocolSummary) {
      parts.push(profile.protocolSummary);
    }
    return parts.length > 0 ? parts.join(' · ') : (profile?.protocolSummary ?? '默认模型 · 未提供');
  }
  if(profile?.cliCommand) return `命令 ${profile.cliCommand}`;
  return '默认模型 · '+engineDefault(h);
}
const PERM_MODE_LABEL: Record<string, string> = {
  plan: '规划模式',
  manual: '手动审批',
  accept_edits: '接受编辑',
  auto: '自动审批',
};
const EFFORT_LABEL: Record<string, string> = {
  none: '无',
  disabled: '关闭',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
  ultra: '超高',
};
const TRANSPORT_LABEL: Record<string, string> = {
  acp_stdio: 'ACP stdio',
  jsonrpc_stdio: 'JSON-RPC stdio',
  stream_json: 'Stream JSON',
  http_sse: 'HTTP SSE',
  custom_stdio: 'Custom stdio',
};
function engineCapabilityPills(h: HarnessInfo): Array<{ label: string; active: boolean }> {
  const c = h.capabilities;
  const v2 = h.capabilitiesV2;
  return [
    { label: '流式输出', active: Boolean(c?.streaming) },
    { label: '交互审批', active: Boolean(c?.interactiveApproval) },
    { label: '会话恢复', active: Boolean(c?.sessionResume) },
    { label: '图片输入', active: Boolean(c?.imageInput) },
    { label: '子代理', active: Boolean(c?.subagents) },
    { label: '动态配置', active: Boolean(v2?.supportsDynamicOptions) },
  ];
}
function groupEngineModels(h: HarnessInfo): Array<{ group: string; items: HarnessInfo['models'] }> {
  const groups = new Map<string, HarnessInfo['models']>();
  for (const m of h.models) {
    const key = m.group?.trim() || '可用模型';
    const bucket = groups.get(key);
    if (bucket) bucket.push(m);
    else groups.set(key, [m]);
  }
  return [...groups.entries()].map(([group, items]) => ({ group, items }));
}
function isActive(p:InstalledPluginInfo){return p.enabled&&!p.requiresReconfirmation&&!p.loadError&&(!p.runtimeState||p.runtimeState==='ACTIVE');}
export function pluginStatus(p:InstalledPluginInfo) {
  if(p.requiresReconfirmation)return '待重新确认信任';
  if(p.loadError||p.runtimeState==='FAILED')return '加载失败';
  if(!p.enabled)return '已停用';
  if(p.runtimeState==='PENDING')return '等待依赖';
  if(p.runtimeState==='LOADING')return '加载中';
  if(p.runtimeState==='UNLOADING')return '正在卸载';
  if(p.runtimeState==='DISPOSED')return '已停止';
  return '已启用';
}
function pluginSource(p:InstalledPluginInfo) {
  return p.sourceKind==='kernel'?'内核':p.sourceKind==='bundled'||p.builtin?'内置':
    p.devMode||p.sourceKind==='dev'?'开发链接':'外部导入';
}
const id = encodeURIComponent;

function openCodexWorkbench(app:DeskApp) {
  const codexPlugin=app.plugins.find((p)=>p.id==='hm.plugin.codex-workbench');
  if(!codexPlugin||codexPlugin.enabled===false){
    app.go('plugin-detail',codexPlugin?.instanceId??codexPlugin?.id??'hm.plugin.codex-workbench');
    return;
  }
  app.go('plugin-pages',codexPlugin.instanceId??codexPlugin.id,'codex-workbench');
}

type ToolCardSpec = {
  key:string;
  icon:string;
  title:string;
  num:string;
  desc:string;
  open:(app:DeskApp)=>void;
  extraLabel?:string;
  extraAction?:(app:DeskApp)=>void;
};
const TOOL_GROUPS: readonly { title:string; note:string; items:readonly ToolCardSpec[] }[] = [
  {
    title:'会话与代码工具',
    note:'高频开发、账号额度与历史整理功能直达',
    items:[
      { key:'arena', ...TOOL.arena, open:(app)=>app.go('tool-detail','arena') },
      { key:'templates', ...TOOL.templates, open:(app)=>app.go('tool-detail','templates') },
      { key:'worktrees', ...TOOL.worktrees, open:(app)=>app.go('tool-detail','worktrees') },
      { key:'import', icon:'download', title:'历史会话导入', num:'09', desc:'发现并导入本机 Codex、Claude Code 与 Antigravity 历史会话。', open:(app)=>app.go('import') },
      { key:'usage', ...TOOL.usage, open:(app)=>app.go('tool-detail','usage') },
      { key:'messages', ...TOOL.messages, open:(app)=>app.go('tool-detail','messages') },
    ],
  },
  {
    title:'浏览器与观察',
    note:'交互式桌面浏览器与只读无头检查',
    items:[
      { key:'desktop', ...TOOL.desktop, open:(app)=>app.go('tool-detail','desktop') },
      { key:'headless', ...TOOL.headless, open:(app)=>app.go('tool-detail','headless') },
    ],
  },
  {
    title:'引擎工作台与连接',
    note:'常用引擎专属面板、MCP 聚合与移动端配对',
    items:[
      { key:'agy', icon:'spark', title:'AGY 工作台', num:'10', desc:'管理 Antigravity 多账号档案与原生工作台入口。', open:(app)=>app.go('connect',undefined,'agy') },
      { key:'codex-workbench', icon:'terminal', title:'Codex 工作台', num:'11', desc:'直达 Codex 专属工作页、活动记录与原生操作。', open:openCodexWorkbench },
      { key:'mcp', icon:'nodes', title:'MCP 服务', num:'12', desc:'统一查看并配置跨 CLI 引擎的 MCP 工具服务。', open:(app)=>app.go('connect',undefined,'mcp') },
      { key:'mobile', icon:'phone', title:'移动配对', num:'13', desc:'开启本机 HTTPS 监听并扫码连接手机端。', open:(app)=>app.go('connect',undefined,'mobile') },
    ],
  },
  {
    title:'诊断与扩展',
    note:'运行状态体检、AI 插件开发与插件中心管理',
    items:[
      { key:'diagnostics', ...TOOL.diagnostics, open:(app)=>app.go('tool-detail','diagnostics') },
      { key:'builder', icon:'spark', title:'AI 插件工坊', num:'14', desc:'使用当前就绪引擎生成并审阅新插件草稿。', open:(app)=>app.go('connect',undefined,'builder') },
      {
        key:'plugins', icon:'plugin', title:'插件中心', num:'15', desc:'浏览已安装扩展、启停实例或查看工作区授权。',
        open:(app)=>app.go('connect',undefined,'plugins'),
        extraLabel:'安装与管理',
        extraAction:(app)=>{void app.openManagement?.('plugins');},
      },
    ],
  },
];

function ToolsIndex({app}:{app:DeskApp}) {
  return <Page page="tools" title="工作工具" description="按常用功能直达各插件能力，无需先进入插件中心逐层查找。">
    {TOOL_GROUPS.map((group)=><section key={group.title} className="hm-tool-group" aria-label={group.title}>
      <header className="hm-tool-group-head"><h2>{group.title}</h2><span>{group.note}</span></header>
      <div className="tile-grid three">{group.items.map((t)=><Tile key={t.key} name={t.icon} title={t.title} description={t.desc} num={t.num}>
        <div className="flex" style={{flexWrap:'wrap',gap:8}}>
          <Btn onClick={()=>t.open(app)}>打开 {t.title}<Icon name="chevron" size={12}/></Btn>
          {t.extraLabel&&t.extraAction&&app.openManagement&&<Btn style="subtle" onClick={()=>t.extraAction?.(app)}>{t.extraLabel}</Btn>}
        </div>
      </Tile>)}</div>
    </section>)}
  </Page>;
}

type MessageNote={kind:string;body:string;at:number};
function MessageTool() {
  const [kind,setKind]=useState('变更通知');
  const [body,setBody]=useState('');
  const [status,setStatus]=useState('');
  const key='hm.v10.html-native.message-notes';
  const [notes,setNotes]=useState<MessageNote[]>(()=>{
    try {
      const value:unknown=JSON.parse(localStorage.getItem(key)??'[]');
      return Array.isArray(value)?value.filter((v):v is MessageNote=>v&&typeof v.kind==='string'&&typeof v.body==='string'&&typeof v.at==='number'&&Number.isFinite(v.at)).slice(0,24):[];
    } catch {return [];}
  });
  return <><div className="detail-cols p6-observe-grid"><Surface title="撰写消息"><form className="detail-form" onSubmit={(e)=>{
    e.preventDefault(); if(!body.trim())return;
    const next=[{kind,body:body.trim(),at:Date.now()},...notes].slice(0,24);
    try{localStorage.setItem(key,JSON.stringify(next));setNotes(next);setBody('');setStatus('已保存本地记录，未发送。');}
    catch{setStatus('此窗口不能保存本地记录。');}
  }}><label className="field">消息类型<AtelierSelect value={kind} onChange={(e)=>setKind(e.target.value)}>
    {['变更通知','接力摘要','发布说明'].map((name)=><option key={name}>{name}</option>)}</AtelierSelect></label>
    <label className="field">消息正文<textarea value={body} onChange={(e)=>setBody(e.target.value)} maxLength={420} required/></label>
    <button className="btn primary" disabled={!body.trim()}>保存本地记录</button><p role="status">{status}</p>
  </form></Surface><Surface title="消息预览"><div className="p6-message-proof"><header><span><Icon name="paper"/></span><div>
    <span className="p6-annotation">MESSAGE PROOF / 保存在本地</span><strong>{kind}</strong></div></header>
    <p id="notice-live-body">{body||'尚未撰写。'}</p><footer><Icon name="shield" size={12}/> 不会把消息发给其他人</footer></div></Surface></div>
    <Surface title="本地发布记录">{notes.length?notes.map((note,index)=><Row key={note.at+'-'+index} title={note.kind}
      detail={note.body+' · '+new Date(note.at).toLocaleString()}/>):<Empty title="还没有保存记录">在左侧撰写并保存。这里不是发送队列。</Empty>}</Surface></>;
}

interface BrowserInfo { kind?:string; title?:string }
interface BrowserSnapshot { currentUrl?:string; status?:string; title?:string; textContent?:string }
interface BrowserState extends BrowserSnapshot { state?:BrowserSnapshot }
type BrowserReport={success:boolean;message:string;title?:string;excerpt?:string};

export function reportHeadlessState(value:BrowserState|null|undefined,providerTitle:string,requirePage:boolean):BrowserReport{
  const summary='只读取服务提供者返回的文本，不运行网页脚本或模拟断言。';
  const state=value?.state??value;
  if(!state||typeof state!=='object')return {success:false,message:'提供者没有返回可读的运行状态。'+summary};
  if(state.status==='error')return {success:false,message:'提供者报告了读取失败。'+summary};
  if(requirePage&&(!state.currentUrl||state.status!=='ready'))return {success:false,message:'提供者没有确认读取网页。'+summary};
  return {success:true,message:state.currentUrl?summary:providerTitle+'尚未打开网页。',
    ...(state.currentUrl&&state.status==='ready'&&{
      title:typeof state.title==='string'?state.title.slice(0,200):undefined,
      excerpt:typeof state.textContent==='string'?state.textContent.slice(0,3500):undefined,
    })};
}

function BrowserTool({app}:{app:DeskApp}) {
  const [busy,setBusy]=useState(false);
  const [url,setUrl]=useState('');
  const [choice,choose]=useState('');
  const [output,setOutput]=useState<BrowserReport>();
  const flight=useRef<AbortController|undefined>(undefined);
  useEffect(()=>()=>flight.current?.abort(),[]);
  const candidates=app.plugins.filter(p=>isActive(p)&&typeof p.instanceId==='string'&&
    p.providedContracts?.some(c=>c.contract==='browser.v1'&&c.metadata?.kind==='headless'));
  const plugin=candidates.find(p=>p.instanceId===choice)??(candidates.length===1?candidates[0]:undefined);
  const instanceId=plugin?.instanceId;
  const ready=Boolean(app.connected&&instanceId);

  const perform=async(action:(scope:{instanceId:string;signal:AbortSignal})=>Promise<BrowserReport>)=>{
    if(!app.connected||!instanceId||flight.current)return;
    const ctrl=new AbortController();flight.current=ctrl;
    setBusy(true);setOutput(undefined);
    try{
      const result=await action({instanceId,signal:ctrl.signal});
      if(!ctrl.signal.aborted)setOutput(result);
    }catch(error){
      if(!ctrl.signal.aborted)setOutput({message:error instanceof Error?error.message:'当前操作未成功。',success:false});
    }finally{
      if(flight.current===ctrl){flight.current=undefined;if(!ctrl.signal.aborted)setBusy(false);}
    }
  };
  const inspect=()=>void perform(async scope=>{
    const info=await app.api.invoke<BrowserInfo>('browser.v1','getInfo',[],scope);
    const state=await app.api.invoke<BrowserState>('browser.v1','getState',[],scope);
    return reportHeadlessState(state,info.title??plugin?.name??'浏览器',false);
  });
  const open=(e:FormEvent)=>{
    e.preventDefault();
    void perform(async scope=>{
      let target:URL;
      try{target=new URL(url.trim());}catch{throw new Error('请输入有效的 HTTP(S) 网址。');}
      if(!['http:','https:'].includes(target.protocol)||target.username||target.password)throw new Error('仅支持不包含用户名和密码的 HTTP(S) 地址。');
      if(!await app.confirm('打开网页','将使用「'+(plugin?.name??'无头浏览器')+'」实际请求该地址并读取网页文本。'))return {message:'已取消，不会访问网页。',success:true};
      scope.signal.throwIfAborted();
      const result=await app.api.invoke<BrowserState>('browser.v1','open',[target.href,app.session?.id??null],scope);
      return reportHeadlessState(result,plugin?.name??'浏览器',true);
    });
  };
  return <div className="detail-cols p6-observe-grid"><Surface title="配置用例">
    {candidates.length>1&&<label className="field">无头浏览器实例<AtelierSelect value={choice} disabled={busy} onChange={e=>{choose(e.target.value);setOutput(undefined);}}>
      <option value="">请选择提供者</option>{candidates.map(p=><option key={p.instanceId} value={p.instanceId}>{p.name} · {p.instanceId}</option>)}
    </AtelierSelect></label>}
    <form className="detail-form" onSubmit={open}><label className="field">访问地址
      <input value={url} onChange={(e)=>setUrl(e.target.value)} type="url" placeholder="https://…" required maxLength={8192}/></label>
      <button className="btn primary" disabled={!ready||busy}>用无头浏览器打开</button>
    </form>
    {!candidates.length?<Empty title="浏览器能力未就绪">当前没有可选择的同类浏览器实例。</Empty>:
      <Btn onClick={inspect} disabled={!ready||busy}><Icon name="refresh" size={13}/>读取实际浏览器状态</Btn>}
    <p className="p6-inline-note"><Icon name="shield" size={13}/> 只有确认后才请求目标网页，不运行网页脚本。</p>
  </Surface><Surface title="运行结果">
    <Facts rows={[[ '浏览器实例',plugin?.name??'未选择'],['检查内容','读取网页标题和正文'],['自动断言','不执行布局或键盘自动化']]}/>
    {output?<div className={'p6-verdict '+(output.success?'yes':'no')} role="status"><Icon name={output.success?'check':'alert'}/>
      <div><strong>{output.title??(output.success?'检查结果':'读取未成功')}</strong><p>{output.message}</p></div></div>:
      <Empty title={busy?'正在等待提供者':'尚无运行结果'}>可以读取状态，或输入地址后打开。</Empty>}
    {output?.excerpt&&<pre className="console" aria-label="实际网页文本" style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{output.excerpt}</pre>}
  </Surface></div>;
}

function ToolDetail({app}:{app:DeskApp}) {
  const name=app.route.id;
  if(name==='arena'||name==='templates'||name==='diagnostics'){
    const t=TOOL[name];
    return <Page page="tool-detail" title={t.title} description={t.desc}
      returnTo={{label:'返回工作工具',onClick:()=>app.go('tools')}}>
      {name==='arena'?<ArenaPage app={app}/>:name==='templates'?<PromptLibrary app={app} mode="page"/>:<DiagnosticsPanel app={app}/>}
    </Page>;
  }
  if(name==='worktrees'||name==='usage'){
    const workspace=app.workspace;
    return <Page page="tool-detail" title={TOOL[name].title} description={name==='worktrees'?workspace?.name:TOOL[name].desc}
      returnTo={{label:'返回工作工具',onClick:()=>app.go('tools')}}>
      {name==='usage'?<UsageCenter app={app}/>:workspace?.isGitRepo?
        <Worktrees key={workspace.id} app={app} path={'/api/v1/workspaces/'+id(workspace.id)+'/worktrees'}/>:
        <Empty title="请选择 Git 项目">在项目总览切换到已初始化的 Git 仓库。</Empty>}
    </Page>;
  }
  if(name!=='desktop'&&name!=='headless'&&name!=='messages')return <ToolsIndex app={app}/>;
  const t=TOOL[name];
  return <Page page="tool-detail" title={t.title} description={t.desc} returnTo={{label:'返回工作工具',onClick:()=>app.go('tools')}}>
    {name==='messages'?<MessageTool/>:name==='desktop'?<NativeBrowserPanel app={app}/>:<BrowserTool app={app}/>}
  </Page>;
}

function Connections({app,bridge,forcedTab}:{app:DeskApp;bridge?:TrustedModulePageBridge;forcedTab?:string}) {
  const chosen=forcedTab??app.route.tab;
  const tab=CONNECT.some(([value])=>value===chosen)?chosen:'engines';
  const [engineFilter,setEngineFilter]=useState<'all'|'ready'|'other'>('all');
  const [pluginQuery,setPluginQuery]=useState('');
  const [pluginFilter,setPluginFilter]=useState<'all'|'active'|'disabled'>('all');
  const orderedEngines=[...app.harnesses].sort((a,b)=>Number(ready(b))-Number(ready(a)));
  const readyCount=orderedEngines.filter(ready).length;
  const otherCount=orderedEngines.length-readyCount;
  const filteredEngines=engineFilter==='ready'
    ? orderedEngines.filter(ready)
    : engineFilter==='other'
      ? orderedEngines.filter((h)=>!ready(h))
      : orderedEngines;
  const activePluginCount=app.plugins.filter((p)=>p.enabled!==false).length;
  const disabledPluginCount=app.plugins.length-activePluginCount;
  const normalizedPluginQ=pluginQuery.trim().toLowerCase();
  const filteredPlugins=app.plugins.filter((p)=>{
    if(pluginFilter==='active'&&p.enabled===false)return false;
    if(pluginFilter==='disabled'&&p.enabled!==false)return false;
    if(!normalizedPluginQ)return true;
    return [p.name,p.id,p.instanceId,p.description].filter(Boolean).join(' ').toLowerCase().includes(normalizedPluginQ);
  });
  return <Page page="connect" title="连接与扩展" description="在一个地方检查引擎、扩展和运行状态。"
    actions={tab==='mcp'&&<Btn style="primary" onClick={()=>app.go('mcp-detail','new')}><Icon name="plus" size={14}/>添加 MCP 服务</Btn>}>
    {!app.connected&&<Ribbon title="桌面服务未连接" description="列表可能来自上一次读取。"/>}
    <Tabs entries={CONNECT} value={tab??'engines'} onChange={(value)=>app.go('connect',undefined,value)} label="连接与扩展"/>
    {app.openManagement&&['engines','plugins','builder'].includes(tab??'engines')&&<div className="plugin-shortcuts">
      <Btn onClick={()=>void app.openManagement?.('plugins')}>安装与管理</Btn>
      <Btn onClick={()=>void app.openManagement?.('instances')}>实例与绑定</Btn>
      <Btn onClick={()=>void app.openManagement?.('engines')}>CLI 配置</Btn>
      <Btn onClick={()=>app.go('plugin-pages')}>插件工作页</Btn>
    </div>}
    {tab==='engines'&&<>
      {orderedEngines.length>6&&<div className="engine-filter-bar" role="group" aria-label="筛选引擎状态">
        {([
          ['all',`全部 ${orderedEngines.length}`],
          ['ready',`已就绪 ${readyCount}`],
          ['other',`未就绪 ${otherCount}`],
        ] as const).map(([key,label])=><button key={key} type="button" aria-pressed={engineFilter===key} onClick={()=>setEngineFilter(key)}>{label}</button>)}
      </div>}
      {filteredEngines.length>0&&<EngineConstellation app={app} engines={filteredEngines} allEngines={orderedEngines}/>}
      <div className="tile-grid">{filteredEngines.length?filteredEngines.map((h)=><Tile key={h.id} name={engineIcon(h)} tone={engineTone(h)}
        customIcon={<EngineLogo kind={h.kind} id={h.id} size={20}/>}
        title={h.displayName} description={engineCardSummary(h)} num={engineStatus(h)} numTone={ready(h)?'good':'warn'}>
        <Btn onClick={()=>app.go('engine-detail',h.id)}>引擎设置</Btn></Tile>):
        <Empty title={orderedEngines.length?'当前筛选下没有引擎':'没有可列出的引擎'}>{orderedEngines.length?'切换上方筛选条件查看全部引擎。':'连接桌面服务并等待引擎探测。'}</Empty>}</div>
    </>}
    {tab==='agy'&&<AgyPanel app={app} bridge={bridge}/>}
    {tab==='plugins'&&<>
      <PluginProjects app={app}/>
      <PluginInbox app={app}/>
      {app.plugins.length>0&&<div className="filters" style={{marginBottom:12,gap:10}}>
        <label className="search" style={{maxWidth:360}}><Icon name="search" size={14}/><input type="search" aria-label="搜索已安装插件" placeholder="搜索插件名称、ID 或说明…" value={pluginQuery} onChange={(e)=>setPluginQuery(e.target.value)}/></label>
        <div className="engine-filter-bar" role="group" aria-label="筛选插件状态" style={{marginBottom:0}}>
          {([
            ['all',`全部 ${app.plugins.length}`],
            ['active',`已启用 ${activePluginCount}`],
            ['disabled',`已停用 ${disabledPluginCount}`],
          ] as const).map(([key,label])=><button key={key} type="button" aria-pressed={pluginFilter===key} onClick={()=>setPluginFilter(key)}>{label}</button>)}
        </div>
      </div>}
      <div className="tile-grid">{filteredPlugins.length?filteredPlugins.map((p,i)=><Tile key={p.instanceId??p.id} name="plugin"
        title={p.name} description={p.description??p.id} num={String(i+1).padStart(2,'0')} numTone={isActive(p)?'good':'warn'}>
        <div className="flex"><Badge style={isActive(p)?'good':''}>{pluginStatus(p)}</Badge><span className="meta">{pluginSource(p)} · v{p.version}</span>
          <Btn onClick={()=>app.go('plugin-detail',p.instanceId??p.id)}>打开插件</Btn></div></Tile>):
        <Empty title={app.plugins.length?'没有匹配的插件':'未发现已安装的插件'}>{app.plugins.length?'尝试清除关键词或切换上方筛选状态。':'插件列表随桌面服务更新。'}</Empty>}</div>
    </>}
    {tab==='mcp'&&<McpIndex app={app}/>}
    {tab==='mobile'&&<MobileIndex app={app}/>}
    {tab==='builder'&&<BuilderPanel key={app.workspace?.id} app={app}/>}
  </Page>;
}

export function agyHarnessKey(h:Pick<HarnessInfo,'id'|'providerInstanceId'>) {
  return JSON.stringify([h.id,h.providerInstanceId??null]);
}
export function agyPlanTarget(harness:HarnessInfo,model:string) {
  if(!ready(harness)||harness.kind!=='agy'||(model!==''&&!harness.models.some(m=>m.id===model)))return null;
  return {harnessId:harness.id,driverProviderInstanceId:harness.providerInstanceId,model:model||null as string|null};
}
function AgyPanel({app,bridge}:{app:DeskApp;bridge?:TrustedModulePageBridge}) {
  const [tab,setTab]=useState('plan');
  const groupId=useId();
  const profiles=app.harnesses.filter(h=>h.kind==='agy');
  const [selectedProfile,setSelectedProfile]=useState<string|null>(null);
  const [pendingProfile,setPendingProfile]=useState<string|null>(null);
  const agy=selectedProfile===null?profiles.find(ready)??profiles[0]:profiles.find(h=>agyHarnessKey(h)===selectedProfile);
  const currentKey=agy?agyHarnessKey(agy):null;
  const pending=profiles.find(h=>agyHarnessKey(h)===pendingProfile);
  const [model,setModel]=useState('');
  const modelIsStale=Boolean(model&&agy&&!agy.models.some(option=>option.id===model));
  const target=agy?agyPlanTarget(agy,model):null;
  const [busy,setBusy]=useState(false);
  const creating=useRef(false);
  const runs=app.sessions.filter((item)=>item.harnessKind==='agy').slice(0,24);
  const choose=(next:string)=>{
    if(next==='accounts')setPendingProfile(currentKey);
    setTab(next);
  };
  const start=async()=>{
    if(!app.connected||!target||!app.workspace||creating.current)return;
    creating.current=true;setBusy(true);
    try {
      const { session }=await app.api.request<{session:Session}>('/api/v1/sessions',{method:'POST',body:{
        workspaceId:app.workspace.id,...target,permissionMode:'manual',
      }});
      await app.refresh();app.openSession(session.id);
    }catch(e){app.notify(e instanceof Error?e.message:'创建 AGY 会话失败','error');}
    finally{creating.current=false;setBusy(false);}
  };
  const accountTitle=agy?.accountSummary||agy?.displayName||'未提供账户名称';
  return <><Tabs entries={[['plan','任务编排'],['accounts','账户'],['runs','运行记录']]} value={tab} onChange={choose} label="AGY 工作台"/>
    {tab==='plan'&&<div className="detail-cols"><Surface title="编排参数">
      <label className="field">运行模式<AtelierSelect aria-label="运行模式" disabled><option>标准</option></AtelierSelect></label>
      <label className="field">编排模型<AtelierSelect aria-label="编排模型" value={modelIsStale?'':model} onChange={(e)=>setModel(e.target.value)} disabled={!agy}>
        <option value="">引擎默认</option>{agy?.models.map((m)=><option key={m.id} value={m.id}>{m.displayName}</option>)}</AtelierSelect></label>
      {modelIsStale&&<p role="status">当前模型目录已变化，请重新选择。<Btn style="subtle" onClick={()=>setModel('')}>使用引擎默认</Btn></p>}
      {selectedProfile&&!agy&&<p role="status">所选档案已不可用，请先重新选择，不会自动改用其他账户。</p>}
      <p className="p6-inline-note"><Icon name="nodes" size={15}/>只创建真实会话，不自动发送任务。专属编排档位未接入此页。</p>
      <div className="side-footer">
        <Btn style="primary" disabled={!app.connected||!target||!app.workspace||busy} onClick={()=>void start()}>
          启动 AGY 会话</Btn>
        {bridge?.navigation&&<Btn style="subtle" disabled={!app.connected} onClick={()=>{
          void bridge.navigation.navigate({
            target:{kind:'page',contract:'agy.workbench.v1'},
            placement:'primary',
            context:{sessionId:app.session?.id,workspaceId:app.workspace?.id},
          }).then((res)=>{
            if(res.status!=='accepted')app.notify(res.message||'当前组合未启用 AGY 原生工作台插件。','error');
          }).catch((err)=>app.notify(err instanceof Error?err.message:String(err),'error'));
        }}>打开完整 AGY 原生工作台</Btn>}
      </div></Surface><Surface title="运行边界">
        <Pass icon="spark" customIcon={<EngineLogo kind="agy" id={agy?.id ?? 'agy'} size={22}/>} kicker="ACTIVE PROFILE / 当前账户" title={accountTitle} description={agy&&!ready(agy)?engineGuidance(agy):'模型与额度以实际 CLI 为准。'}/>
        <StepList steps={['设定任务参数','创建真实会话','回看运行记录']} active={0} label="编排步骤"/>
        <Btn style="subtle" onClick={()=>choose('accounts')}>查看账户</Btn></Surface></div>}
    {tab==='accounts'&&<div className="detail-cols"><Surface title="当前账户">
      <Pass icon="spark" customIcon={<EngineLogo kind="agy" id={agy?.id ?? 'agy'} size={22}/>} kicker="ACTIVE PROFILE / CLI 会话" title={accountTitle} description="此页面不读取或修改凭据。"/>
      {profiles.length>0?<form className="detail-form" onSubmit={e=>{
        e.preventDefault();
        if(!app.connected||!pending||!ready(pending))return;
        const key=agyHarnessKey(pending);
        if(key!==currentKey)setModel('');
        setSelectedProfile(key);
        setTab('plan');
      }}>
        <fieldset className="p7-control p7-small-radio"><legend>当前账户</legend>
          <div className="p7-pill-grid">{profiles.map(h=>{
            const key=agyHarnessKey(h);
            return <label key={key}><input type="radio" name={groupId} checked={key===pendingProfile} value={key} aria-label={h.displayName}
              disabled={!app.connected||!ready(h)} onChange={()=>setPendingProfile(key)}/>
              <span><strong>{h.displayName}</strong><small>{h.accountSummary||engineStatus(h)}</small></span></label>;
          })}</div>
        </fieldset>
        <div className="side-footer"><button type="submit" className="btn primary" disabled={!app.connected||!pending||!ready(pending)}>用于当前编排</button></div>
      </form>:<Empty title="没有注册的 AGY 档案">安装或启用 AGY 引擎后重新检测。</Empty>}
      </Surface><Surface title="凭据保护">
      <Facts rows={[[ '引擎',agy?.displayName??'未注册'],['运行状态',agy?engineStatus(agy):'未注册'],['应用范围','只用于本工作台后续新建会话。不会登录、退出或修改全局账户。']]}/>
      <Btn style="subtle" onClick={()=>choose('plan')}><Icon name="back" size={13}/>回到任务编排</Btn>
    </Surface></div>}
    {tab==='runs'&&<Surface title="最近会话">{runs.length?runs.map((s)=><Row key={s.id} title={s.title}
      detail={new Date(s.updatedAt).toLocaleString()} action={<Btn onClick={()=>app.openSession(s.id)}>打开会话</Btn>}/>):
      <Empty title="还没有 AGY 会话">创建会话后，可从这里回到对应对话。</Empty>}</Surface>}
  </>;
}

export function EngineConfigSurface({
  app,
  harness,
  fields,
  configHint,
  onSaved,
}: {
  app: DeskApp;
  harness: HarnessInfo;
  fields: readonly CliEngineConfigField[];
  configHint: string;
  onSaved: () => Promise<void>;
}) {
  const instanceId = harness.providerInstanceId;
  const loaded = useRecord(
    async (signal) => {
      if (!app.connected || !instanceId) return null;
      return app.api.get<PluginSettingsDescriptorV1>('/api/v1/plugins/' + id(instanceId) + '/settings', signal);
    },
    `engine-settings:${instanceId ?? ''}:${app.connected}`,
  );
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [clearSecrets, setClearSecrets] = useState<Record<string, boolean>>({});
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [saveError, setSaveError] = useState('');

  useEffect(() => {
    const cfg = loaded.value?.config;
    if (!cfg || dirty) return;
    const next: Record<string, string> = {};
    for (const f of fields) {
      if (f.kind === 'password') {
        // Never prefill or echo saved secrets back into the DOM.
        next[f.key] = '';
        continue;
      }
      const val = cfg[f.key];
      if (f.kind === 'lines') {
        next[f.key] = Array.isArray(val) ? val.filter((v): v is string => typeof v === 'string').join('\n') : '';
      } else if (f.kind === 'select') {
        next[f.key] = typeof val === 'string' && val ? val : (f.options?.[0]?.value ?? '');
      } else {
        next[f.key] = typeof val === 'string' ? val : '';
      }
    }
    setDraft(next);
    setClearSecrets({});
  }, [loaded.value, fields, dirty]);

  useEffect(() => {
    setDirty(false);
    setClearSecrets({});
    setStatusMsg('');
    setSaveError('');
  }, [instanceId]);

  if (!instanceId || fields.length === 0) return null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!app.connected || saving || !loaded.value) return;
    setSaving(true);
    setSaveError('');
    setStatusMsg('');
    try {
      const nextConfig: Record<string, unknown> = { ...loaded.value.config };
      for (const f of fields) {
        const raw = draft[f.key] ?? '';
        if (f.kind === 'password') {
          delete nextConfig[`${f.key}Configured`];
          const trimmed = raw.trim();
          if (clearSecrets[f.key]) {
            nextConfig[f.key] = '';
          } else if (trimmed) {
            nextConfig[f.key] = trimmed;
          } else {
            delete nextConfig[f.key];
          }
        } else if (f.kind === 'lines') {
          const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
          if (lines.length > 0) nextConfig[f.key] = lines;
          else delete nextConfig[f.key];
        } else {
          const trimmed = raw.trim();
          if (trimmed) nextConfig[f.key] = trimmed;
          else delete nextConfig[f.key];
        }
      }
      await app.api.request('/api/v1/plugins/' + id(instanceId) + '/settings', {
        method: 'PUT',
        body: {
          config: nextConfig,
          schemaVersion: loaded.value.schemaVersion,
          expectedVersion: loaded.value.version,
        },
      });
      setDirty(false);
      setClearSecrets({});
      setDraft((prev) => {
        const cleared = { ...prev };
        for (const f of fields) {
          if (f.kind === 'password') cleared[f.key] = '';
        }
        return cleared;
      });
      setStatusMsg('CLI 参数已保存并应用，正在重新探测…');
      loaded.refresh();
      await onSaved();
      setStatusMsg('CLI 参数已保存并完成探测。');
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : '保存引擎参数失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="engine-config-surface">
      <Surface title="CLI 启动与目录配置">
        <p className="p6-inline-note">{configHint}</p>
        <form className="detail-form" data-form="engine-cli-config" onSubmit={(e) => void submit(e)}>
        {fields.map((f) => {
          const secretConfigured =
            f.kind === 'password' && Boolean(loaded.value?.config?.[`${f.key}Configured`]);
          const clearingSecret = Boolean(clearSecrets[f.key]);
          return (
            <label className="field" key={f.key}>
              <span>
                {f.label}
                {secretConfigured && !clearingSecret && (
                  <> <Badge style="good">已配置</Badge></>
                )}
              </span>
              {f.kind === 'select' ? (
                <AtelierSelect
                  aria-label={f.label}
                  value={draft[f.key] ?? f.options?.[0]?.value ?? ''}
                  disabled={!app.connected || saving || !loaded.value}
                  onChange={(e) => {
                    setDraft((prev) => ({ ...prev, [f.key]: e.target.value }));
                    setDirty(true);
                  }}
                >
                  {(f.options ?? []).map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </AtelierSelect>
              ) : f.kind === 'lines' ? (
                <textarea
                  aria-label={f.label}
                  rows={3}
                  placeholder={f.placeholder}
                  value={draft[f.key] ?? ''}
                  disabled={!app.connected || saving || !loaded.value}
                  onChange={(e) => {
                    setDraft((prev) => ({ ...prev, [f.key]: e.target.value }));
                    setDirty(true);
                  }}
                />
              ) : f.kind === 'password' ? (
                <>
                  <input
                    type="password"
                    autoComplete="new-password"
                    spellCheck={false}
                    aria-label={f.label}
                    placeholder={
                      secretConfigured
                        ? '已保存密钥（留空保持不变，输入新值可覆盖）'
                        : f.placeholder
                    }
                    value={draft[f.key] ?? ''}
                    disabled={!app.connected || saving || !loaded.value || clearingSecret}
                    onChange={(e) => {
                      setDraft((prev) => ({ ...prev, [f.key]: e.target.value }));
                      setDirty(true);
                    }}
                  />
                  {secretConfigured && (
                    <label className="p6-inline-note" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginTop: 4 }}>
                      <input
                        type="checkbox"
                        checked={clearingSecret}
                        disabled={!app.connected || saving}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setClearSecrets((prev) => ({ ...prev, [f.key]: checked }));
                          if (checked) {
                            setDraft((prev) => ({ ...prev, [f.key]: '' }));
                          }
                          setDirty(true);
                        }}
                      />
                      <span>保存时清除已配置的密钥</span>
                    </label>
                  )}
                </>
              ) : (
                <input
                  aria-label={f.label}
                  placeholder={f.placeholder}
                  value={draft[f.key] ?? ''}
                  disabled={!app.connected || saving || !loaded.value}
                  onChange={(e) => {
                    setDraft((prev) => ({ ...prev, [f.key]: e.target.value }));
                    setDirty(true);
                  }}
                />
              )}
            </label>
          );
        })}
        {saveError && <p className="p6-inline-note" role="alert">{saveError}</p>}
        {statusMsg && <p className="p6-inline-note" role="status">{statusMsg}</p>}
        <div className="side-footer">
          <button
            type="submit"
            className="btn primary"
            disabled={!app.connected || saving || !loaded.value}
          >
            {saving ? '正在应用…' : '保存参数并探测'}
          </button>
        </div>
      </form>
    </Surface>
    </div>
  );
}

function HarnessSettingsSlots({app,bridge,harness}:{app:DeskApp;bridge:TrustedModulePageBridge;harness:HarnessInfo}) {
  const [rev,setRev]=useState(0);
  useEffect(()=>bridge.surfaces.onSlotsChanged(()=>setRev(n=>n+1)),[bridge]);
  const matchKey=harness.driverId??harness.kind;
  const slots=useMemo(
    ()=>bridge.surfaces.listSlots('harness.settings',{matchKey,hasSession:Boolean(app.session)}),
    [bridge,matchKey,app.session,rev],
  );
  const ownerIds=useMemo(()=>new Set(slots.map(s=>s.instanceId)),[slots]);
  const workbenches=useMemo(
    ()=>bridge.surfaces.listSlots('workspace.pages',{hasSession:Boolean(app.session)})
      .filter(p=>ownerIds.has(p.instanceId)),
    [bridge,app.session,ownerIds,rev],
  );
  const slotContext=useMemo(()=>({harness,onRefresh:()=>{void app.refresh();}}),[harness,app]);
  if(!slots.length&&!workbenches.length)return null;
  return <>
    {workbenches.length>0&&<Surface title="引擎专属工作台">
      <div className="side-footer">
        {workbenches.map((page)=><Btn key={page.registrationKey} style="primary" onClick={()=>{
          void bridge.navigation.navigate({
            target:{kind:'page',instanceId:page.instanceId,pageId:page.id},
            placement:'primary',
            context:{sessionId:app.session?.id,workspaceId:app.workspace?.id},
          }).then((res)=>{
            if(res.status!=='accepted')app.notify(res.message||'工作台暂不可用','error');
          }).catch((err)=>app.notify(err instanceof Error?err.message:String(err),'error'));
        }}>打开 {page.title}</Btn>)}
      </div>
    </Surface>}
    {slots.map((slotItem)=><Surface key={slotItem.registrationKey} title={slotItem.title}>
      <MountedPage bridge={bridge} page={slotItem} app={app} context={slotContext} minHeight={260}/>
    </Surface>)}
  </>;
}

function EngineDetail({app,bridge}:{app:DeskApp;bridge?:TrustedModulePageBridge}) {
  const catalog=app.harnesses.find((x)=>x.id===app.route.id);
  const [probe,setProbe]=useState<HarnessInfo>();
  const [busy,setBusy]=useState(false);
  const flight=useRef<AbortController|undefined>(undefined);
  const h=probe?.id===app.route.id?probe:catalog;
  useEffect(()=>{
    setBusy(false);
    return ()=>{flight.current?.abort();flight.current=undefined;};
  },[app.route.id]);
  useEffect(()=>{
    if(probe&&probeCatalogMatches(probe,catalog))setProbe(undefined);
  },[probe,catalog]);
  if(!h)return <Connections app={app} bridge={bridge} forcedTab="engines"/>;
  const profile = getCliEngineProfile(h);
  const detect=async()=>{
    if(!app.connected||flight.current)return;
    const controller=new AbortController();
    flight.current=controller;setBusy(true);
    try {
      const value=await app.api.get<{harnesses:HarnessInfo[]}>('/api/v1/harnesses?refresh=1',controller.signal);
      if(controller.signal.aborted)return;
      const tested=value.harnesses.find(x=>x.id===h.id);
      if(!tested)throw new Error('探测结果未包含此引擎。');
      // The regular app refresh may be coalesced with a stale passive GET.
      // Publish the actual forced result now, then let the base catalog catch up.
      setProbe(tested);
      app.notify('已重新探测本机引擎','ok');
      await app.refresh();
    } catch(error) {
      if(!controller.signal.aborted)app.notify(error instanceof Error?error.message:'引擎探测未完成','error');
    } finally {
      if(flight.current===controller){flight.current=undefined;setBusy(false);}
    }
  };
  const modelGroups = groupEngineModels(h);
  const capPills = engineCapabilityPills(h);
  const permModes = (h.capabilities?.permissionModes ?? []).map((m) => PERM_MODE_LABEL[m] ?? m);
  const efforts = (h.capabilities?.reasoningEfforts ?? []).map((e) => EFFORT_LABEL[e] ?? e);
  const nativeCmds = h.capabilitiesV2?.nativeCommands ?? [];
  const transportLabel = h.capabilitiesV2?.transport ? (TRANSPORT_LABEL[h.capabilitiesV2.transport] ?? h.capabilitiesV2.transport) : undefined;
  const defLabel = engineDefault(h);
  const passLead = defLabel !== '未提供' ? defLabel : (h.version ? `v${h.version}` : '');
  const passProto = h.protocolLabel || profile?.protocolSummary || '当前目录';
  const passDesc = passLead ? `${passLead} · ${passProto}` : passProto;
  const isCodex = h.kind === 'codex' || h.driverId === 'codex' || h.providerPluginId === 'core.harness.codex';
  return <Page page="engine-detail" title={h.displayName+' 引擎设置'} description="查看本机已注册的启动档案和实际探测结果。"
    returnTo={{label:'返回引擎中心',onClick:()=>app.go('connect',undefined,'engines')}}>
    <Pass icon={engineIcon(h)} tone={engineTone(h)} customIcon={<EngineLogo kind={h.kind} id={h.id} size={22}/>} kicker="ADAPTER PROFILE / 启动档案" title={h.displayName} description={passDesc}
      state={<Badge style={ready(h)?'good':'warn'}>{engineStatus(h)}</Badge>}/>
    <div className="detail-cols"><Surface title="启动参数"><Facts rows={[
      ['协议与启动',(h.protocolLabel||profile?.protocolSummary||'未提供')+(transportLabel?` (${transportLabel})`:'')],
      ...(profile?[['默认命令',<code>{profile.cliCommand}</code>] as const]:[]),
      ['CLI 文件',h.binaryPath?<code>{h.binaryPath}</code>:'未检测到可运行文件'],
      ['CLI 版本',h.version??'未提供'],
      ['默认模型',engineDefault(h)],
      ['可用模型',modelGroups.length>0?<div className="engine-model-chips">{modelGroups.map((g)=><div key={g.group} className="engine-model-group">
        {modelGroups.length>1&&<span className="engine-model-group-label">{g.group}</span>}
        <div className="engine-model-chip-row">{g.items.map((model)=>{
          const isDef=model.id===h.defaultModelId||model.isDefault;
          const ctxShort=formatContextTokensShort(model.contextWindow);
          return <span key={model.id} className={'engine-model-chip'+(isDef?' is-default':'')} title={model.id+(model.contextWindow?` · 上下文 ${model.contextWindow.toLocaleString('zh-CN')} tokens`:'')}>{model.displayName||model.id}{ctxShort&&<small className="engine-model-ctx">{ctxShort}</small>}{isDef&&<small>默认</small>}</span>;
        })}</div>
      </div>)}</div>:'未报告'],
    ]}/>
      <div className="side-footer"><Btn disabled={!app.connected||!ready(h)||busy} onClick={()=>{
        if(saveV10Preferences({...readV10Preferences(),defaultEngine:h.id}))app.notify('已设为新会话默认引擎','ok');
        else app.notify('此窗口无法保存默认引擎','error');
      }}>设为新会话默认引擎</Btn></div></Surface>
      <Surface title="状态检测与能力"><Facts rows={[[app.connected?'启动状态':'上次探测状态（离线）',engineStatus(h)],['探测说明',h.healthMessage??'未提供'],
        ...(h.accountSummary?[['账号 / 套餐',h.accountSummary] as const]:[]),
        ['能力矩阵',<div className="engine-cap-pills">{capPills.map((p)=><span key={p.label} className={'engine-cap-pill'+(p.active?' is-active':'')}>{p.label}</span>)}</div>],
        ...(permModes.length>0?[['权限模式',permModes.join(' · ')] as const]:[]),
        ...(efforts.length>0?[['推理强度',efforts.join(' · ')] as const]:[]),
        ...(nativeCmds.length>0?[['原生命令',nativeCmds.map((c)=>`/${c.replace(/^\//,'')}`).join(' ')] as const]:[]),
        ['登录凭据',isCodex?'支持下方独立多账号与浏览器 / 设备码登录管理':'使用引擎自带工具，不在此界面管理']]}/>
        {!ready(h)&&<p className="p6-inline-note">{engineGuidance(h)}</p>}
        <div className="side-footer"><Btn style="primary" disabled={!app.connected||busy} onClick={()=>void detect()}>
          {busy?'正在探测…':'检测引擎'}</Btn></div></Surface></div>
    <NativeConfigSurface app={app} harness={h} />
    {isCodex && (
      <CodexAccountsPanel
        app={app}
        providerInstanceId={h.providerInstanceId}
        focusHarnessId={h.id}
        variant="surface"
      />
    )}
    {profile && profile.configFields.length > 0 && h.providerInstanceId && (
      <EngineConfigSurface
        app={app}
        harness={h}
        fields={profile.configFields}
        configHint={profile.configHint}
        onSaved={detect}
      />
    )}
    {bridge && <HarnessSettingsSlots app={app} bridge={bridge} harness={h} />}
  </Page>;
}

function PluginDetail({app}:{app:DeskApp}) {
  const plugin=app.plugins.find((p)=>(p.instanceId??p.id)===app.route.id);
  const [tab,setTab]=useState('readme');
  const [busy,setBusy]=useState(false);
  const workspace=app.workspace;
  const selectedInstance=plugin?.instanceId??plugin?.id;
  const grants=useRecord(async(signal)=>{
    if(!app.connected||!selectedInstance||!workspace||tab!=='readme')return null;
    return (await app.api.get<{permissions:PluginPermission[]}>('/api/v1/plugins/'+id(selectedInstance)+'/permissions?workspaceId='+id(workspace.id),signal)).permissions;
  },`plugin-permissions:${selectedInstance??''}:${workspace?.id??''}:${tab}:${app.connected}`);
  if(!plugin)return <Connections app={app} forcedTab="plugins"/>;
  const peers=app.plugins.filter((p)=>p.id===plugin.id);
  const toggle=async(item:InstalledPluginInfo)=>{
    if(item.builtin||busy||!app.connected)return;
    setBusy(true);
    try {
      if(!await app.confirm(item.enabled?'停用插件实例':'启用插件实例',item.name+'（不会改变已有权限或批准代码。）'))return;
      await app.api.request('/api/v1/plugins/'+id(item.instanceId??item.id),{method:'PATCH',body:{enabled:!item.enabled}});
      await app.refresh();app.notify('实例启用状态已更新','ok');
    } catch(e){app.notify(e instanceof Error?e.message:'实例状态未更新','error');}
    finally{setBusy(false);}
  };
  return <Page page="plugin-detail" title={plugin.name} description="扩展本体和工作区实例可以分别查看。"
    returnTo={{label:'返回插件列表',onClick:()=>app.go('connect',undefined,'plugins')}}>
    <div className="p6-extension-pass"><span className="p6-extension-icon"><Icon name="plugin" size={25}/></span><div className="fit">
      <div className="p6-annotation">扩展通行证 / LOCAL PLUGIN</div><h2>{plugin.name}</h2><p>{plugin.description??plugin.id}</p>
    </div><Badge style={isActive(plugin)?'good':''}>{pluginStatus(plugin)}</Badge></div>
    <Tabs entries={[['readme','插件详情'],['instances','实例设置']]} value={tab} onChange={setTab} label="插件详情"/>
    {tab==='readme'&&<PluginCustomization key={plugin.id} app={app} plugin={plugin}/>}
    <div className="detail-cols">{tab==='readme'?<>
      <Surface title="功能与权限"><Facts rows={[[ '声明的权限',plugin.permissions?.join('、')||'无显式声明'],
        ['运行方式',({in_process:'进程内',isolated:'隔离沙箱',hybrid:'混合模式',trusted:'受信任进程内'} as Record<string,string>)[plugin.runtimeMode??'']??plugin.runtimeMode??'未提供'],['实例',String(peers.length)],['版本',plugin.version],
        ['来源',pluginSource(plugin)],['目录',plugin.devSourceDir||plugin.sourcePath||'未提供'],['包摘要',plugin.packageDigest||'未提供']]}/>
        <p className="p6-inline-note"><Icon name="shield" size={13}/>声明不是实际授权；实际权限仍由工作区与后端校验。</p>
        <h3>当前工作区授权</h3>
        <p className="meta">{workspace?.name??'未选择工作区'}</p>
        <ErrorNote error={grants.error}/>
        {!app.connected?<p>本地服务未连接。</p>:!workspace?<p>先选择工作区，再查看实际授权。</p>:
          grants.value?grants.value.length?grants.value.map((permission)=><Row key={permission.capability+':'+(permission.scope??'')}
            title={permission.capability} detail={(permission.scope==='global'?'全局授权':'工作区授权')+(permission.coverFuture?' · 覆盖未来版本':'')}
            action={<Badge style={permission.granted?'good':''}>{permission.granted?'已授权':'未授权'}</Badge>}/>):
            <p>此实例没有返回权限记录。权限仍由后端判定。</p>:
          !grants.error&&<p role="status">正在读取工作区授权…</p>}
      </Surface>
      <Surface title="运行状态"><Row title={pluginStatus(plugin)} detail={(({ACTIVE:'运行中',DISPOSED:'已停止',FAILED:'加载失败',PENDING:'等待依赖',LOADING:'加载中',UNLOADING:'正在卸载'} as Record<string,string>)[plugin.runtimeState??'']??plugin.runtimeState??'未报告运行状态')}/>
        {plugin.loadError&&<p role="alert" className="p6-inline-note">{plugin.loadError}</p>}
        {!!plugin.missingServices?.length&&<p className="p6-inline-note">缺少服务：{plugin.missingServices.join('、')}</p>}
        {app.openManagement&&<div className="side-footer">
          {!plugin.builtin&&plugin.requiresReconfirmation&&<Btn disabled={!app.connected} onClick={()=>void app.openManagement?.('plugins',
            {pluginId:plugin.id,pluginTab:'installed'})}>重新确认信任</Btn>}
          {!plugin.builtin&&!plugin.devMode&&<Btn disabled={!app.connected} onClick={()=>void app.openManagement?.('plugins',
            {pluginId:plugin.id,pluginTab:'catalog'})}>查看版本与更新</Btn>}
          <Btn disabled={!app.connected} onClick={()=>void app.openManagement?.('plugins',
            {pluginId:plugin.id,pluginTab:'installed'})}>日志与管理</Btn>
        </div>}
        {plugin.builtin?<p className="p6-inline-note">此界面不修改内置插件运行状态。</p>:
          <div className="side-footer"><Btn disabled={busy||!app.connected} onClick={()=>void toggle(plugin)}>{plugin.enabled?'停用插件':'启用插件'}</Btn></div>}</Surface>
    </>:<><Surface title="实例列表">{peers.map((item)=><Row key={item.instanceId??item.id} title={item.instanceId??item.id}
      detail={[pluginStatus(item),item.loadError,item.missingServices?.join('、')].filter(Boolean).join(' · ')} action={!item.builtin&&<Btn disabled={busy||!app.connected}
      onClick={()=>void toggle(item)}>{item.enabled?'停用':'启用'}</Btn>}/>)}</Surface>
      <Surface title="新建实例"><Empty title="需要对应的实例配置能力">这里不会复制插件代码、调整授权或擅自开启旧工作页。</Empty></Surface></>}</div>
  </Page>;
}

const MCP_STATUS:Record<McpServerEntry['status'],string>={enabled:'已启用',disabled:'已停用',connected:'已连接',auth_required:'需要认证',error:'异常',unknown:'未报告'};
function useMcp(app:DeskApp, harnessId?:string) {
  const workspaceId=app.workspace?.id;
  return useRecord(async(signal)=>{
    if(!app.connected)throw new Error('本地服务未连接。');
    const scope=new URLSearchParams();
    if(workspaceId)scope.set('workspaceId',workspaceId);
    if(harnessId)scope.set('harnessInstanceId',harnessId);
    return (await app.api.get<{servers:McpServerEntry[]}>('/api/v1/mcp/servers'+(scope.size?'?'+scope:''),signal)).servers
      .filter((entry)=>!harnessId||entry.harnessId===harnessId)
      .map(({id,harnessId,harnessKind,name,transport,status,toolCount})=>({id,harnessId,harnessKind,name,transport,status,toolCount}));
  },`tools-mcp:${app.connected}:${workspaceId??''}:${harnessId??''}`);
}
function McpIndex({app}:{app:DeskApp}) {
  const engines=app.harnesses.filter(isMcpConfigurableEngine);
  const active=engines.find((h)=>h.id===app.route.id);
  const current=useMcp(app,active?.id);
  return <Surface title="已记录服务">
    {engines.length>1&&<div className="filters"><label className="field">按引擎筛选 MCP 服务
      <AtelierSelect aria-label="按引擎筛选 MCP 服务" value={active?.id??''} onChange={(e)=>app.go('connect',e.target.value||undefined,'mcp')}>
        <option value="">所有引擎</option>{engines.map((h)=><option key={h.id} value={h.id}>{h.displayName}</option>)}
      </AtelierSelect></label></div>}
    <ErrorNote error={current.error}/>
    {current.value?.length?current.value.map((m)=><Row key={m.harnessId+':'+m.id} title={m.name}
      detail={m.transport.toUpperCase()+' · '+(app.harnesses.find((h)=>h.id===m.harnessId)?.displayName??m.harnessId)}
      action={<div className="flex"><Badge style={m.status==='connected'?'good':''}>{MCP_STATUS[m.status]}</Badge>
        <Btn onClick={()=>app.go('mcp-detail',m.id,m.harnessId)}>打开配置</Btn></div>}/>):
      current.value?<Empty title="未配置服务">可在这里按当前引擎登记 MCP 服务。</Empty>:!current.error&&<p role="status">正在读取连接状态…</p>}
    <div className="side-footer"><Btn onClick={current.refresh}>刷新本地记录</Btn></div>
  </Surface>;
}
function McpDetail({app}:{app:DeskApp}) {
  const current=useMcp(app,app.route.id==='new'?undefined:app.route.tab);
  const m=current.value?.find((entry)=>entry.id===app.route.id&&entry.harnessId===app.route.tab);
  const fresh=app.route.id==='new';
  const [transport,setTransport]=useState<AddMcpServerRequest['transport']>('http');
  const [name,setName]=useState('');
  const [endpoint,setEndpoint]=useState('');
  const [harness,setHarness]=useState('');
  const [args,setArgs]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState<unknown>();
  const targets=app.harnesses.filter(isMcpConfigurableEngine);
  const selectedEngine=targets.find((entry)=>entry.id===harness);
  const sseAllowed=supportsMcpTransport(selectedEngine,'sse');
  const add=async(e:FormEvent)=>{
    e.preventDefault();
    if(busy||!app.connected||!harness||!endpoint.trim()||!name.trim())return;
    setError(undefined);setBusy(true);
    try {
      if(!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(name.trim()))throw new Error('服务名称限 64 个字符，使用英文、数字、下划线、点和连字符。');
      if(!supportsMcpTransport(selectedEngine,transport))throw new Error('当前目标引擎不支持所选 MCP 传输方式。');
      let inputArgs:string[]=[];
      if(transport==='stdio'&&args.trim()){
        const parsed:unknown=JSON.parse(args);
        if(!Array.isArray(parsed)||!parsed.every((v)=>typeof v==='string'))throw new Error('命令参数必须是字符串数组。');
        inputArgs=parsed;
      }
      let url:string|undefined;
      if(transport!=='stdio'){
        const parsed=new URL(endpoint.trim());
        if(!['http:','https:'].includes(parsed.protocol)||parsed.username||parsed.password)throw new Error('仅支持不含用户名或密码的 HTTP(S) 地址。');
        url=parsed.href;
      }
      if(!await app.confirm('登记 MCP 服务',
        `将在 ${selectedEngine?.displayName??harness} 登记「${name.trim()}」。引擎可能在登记后立即连接地址或启动程序。请先核对来源并信任该服务。`))return;
      const result=await app.api.request<{results:{ok:boolean}[]}>('/api/v1/mcp/servers',{method:'POST',body:{
        targetHarnesses:[harness],name:name.trim(),transport, ...(url?{url}:{command:endpoint.trim()}),args:inputArgs,
      } satisfies AddMcpServerRequest});
      if(!result.results.length||result.results.some((item)=>!item.ok))throw new Error('引擎未确认登记；请检查其 MCP 配置。');
      app.notify('已登记 MCP 服务','ok');app.go('connect',undefined,'mcp');
    } catch(e){setError(e);} finally{setBusy(false);}
  };
  const change=async(remove:boolean)=>{
    if(!m||busy||!app.connected||!(remove?mcpEntryCanModify(m):mcpEntryCanToggle(m)))return;
    setBusy(true);setError(undefined);
    try{
      const engineLabel=app.harnesses.find(h=>h.id===m.harnessId)?.displayName??m.harnessId;
      if(!await app.confirm(remove?'移除 MCP 服务':'更改 MCP 启用状态',m.name+' · '+engineLabel))return;
      const result=await app.api.request<{result:{ok:boolean}}>(remove?'/api/v1/mcp/servers/'+id(m.harnessId)+'/'+id(m.name):'/api/v1/mcp/servers/toggle',
        remove?{method:'DELETE'}:{method:'PATCH',body:{harnessId:m.harnessId,name:m.name,enabled:m.status==='disabled'}});
      if(!result.result.ok)throw new Error('引擎未确认该修改。');
      if(remove)app.go('connect',undefined,'mcp');else current.refresh();
    }catch(e){setError(e);}finally{setBusy(false);}
  };
  return <Page page="mcp-detail" title={m?m.name+' · 服务配置':fresh?'添加 MCP 服务':'MCP 服务配置'} description="先记录连接参数，再单独查看状态。"
    returnTo={{label:'返回 MCP 服务',onClick:()=>app.go('connect',m?.harnessId,'mcp')}}>
    <div className="detail-cols"><Surface title="连接参数">
      {fresh?<form className="detail-form" onSubmit={(e)=>void add(e)}>
        <label className="field">服务名称<input required maxLength={64} value={name} title="英文、数字、下划线、点和连字符" onChange={(e)=>setName(e.target.value)}/></label>
        <label className="field">目标引擎<AtelierSelect required value={harness} onChange={(e)=>{
          const next=targets.find((entry)=>entry.id===e.target.value);
          setHarness(e.target.value);
          if(transport==='sse'&&!supportsMcpTransport(next,'sse'))setTransport('http');
          setError(undefined);
        }}><option value="">请选择</option>
          {targets.map((h)=><option key={h.id} value={h.id}>{h.displayName}</option>)}</AtelierSelect></label>
        {!targets.length&&<p className="p6-inline-note">当前没有支持写入 MCP 配置的已注册引擎。</p>}
        <label className="field">传输方式<AtelierSelect value={transport} onChange={(e)=>setTransport(e.target.value as AddMcpServerRequest['transport'])}>
          <option value="stdio">stdio</option><option value="http">HTTP</option>
          <option value="sse" disabled={!sseAllowed}>{sseAllowed?'SSE':'SSE（仅 Claude Code）'}</option></AtelierSelect></label>
        <label className="field">{transport==='stdio'?'可执行文件':'地址'}<input required type={transport==='stdio'?'text':'url'} value={endpoint}
          onChange={(e)=>setEndpoint(e.target.value)}/></label>
        {transport==='stdio'&&<label className="field">命令参数（JSON 字符串数组）<input value={args} placeholder='[]' onChange={(e)=>setArgs(e.target.value)}/></label>}
        <button className="btn primary" disabled={!app.connected||busy||!selectedEngine}>添加服务</button>
      </form>:m?<><Facts rows={[[ '服务名称',m.name],['传输方式',m.transport.toUpperCase()],['目标引擎',app.harnesses.find(h=>h.id===m.harnessId)?.displayName??m.harnessId]]}/>
        <p className="p6-inline-note">这里不回显命令、地址或认证材料。现有端点修改请通过对应引擎的配置流程。</p></>:current.value||current.error?<Empty title="未读取到服务">请返回服务列表，或刷新登记状态。</Empty>:
        <p role="status">正在读取登记状态…</p>}
      <ErrorNote error={error??current.error}/>
    </Surface><Surface title="验证状态">
      <Pass icon="nodes" kicker="SERVICE SIGNAL / 当前状态" title={m?MCP_STATUS[m.status]:'待配置'} description="反映引擎记录，不冒充连通性测试。"/>
      <StepList steps={['填写参数','保存配置','引擎确认连接']} active={m?.status==='connected'?2:m?1:0} label="MCP 配置进度"/>
      {!fresh&&<div className="side-footer"><Btn disabled={busy} onClick={current.refresh}>刷新登记状态</Btn>
        {m&&mcpEntryCanToggle(m)&&<Btn disabled={busy||!app.connected} onClick={()=>void change(false)}>
          {m.status==='disabled'?'启用服务':'停用服务'}</Btn>}
        {m&&mcpEntryCanModify(m)&&<Btn style="caution" disabled={busy||!app.connected} onClick={()=>void change(true)}>移除服务</Btn>}</div>}
      {!fresh&&m&&!mcpEntryCanToggle(m)&&<p className="p6-inline-note">{!mcpEntryCanModify(m)?
        '这是只读运行时记录，不一定写入了可编辑的配置。':
        m.harnessKind!=='agy'?'此引擎不支持从工作台直接启停，刷新只读取登记状态。':'当前状态不支持直接启停。'}</p>}
    </Surface></div>
  </Page>;
}

type PairInfo=Pick<RemoteAccessStatus,'lanEnabled'|'lanAddresses'|'tailscaleAddresses'|'remoteTlsConfigured'|'remoteUrl'|'tlsFingerprint256'|'tlsValidTo'|'tlsDiagnostic'|'restartRequired'|'pairedDevices'> & {
  activePairing: Pick<NonNullable<RemoteAccessStatus['activePairing']>,'code'|'expiresAt'|'qrUri'> | null;
};
const REMOTE_HTTPS_TEMPLATE=[
  'tailscale cert <your-machine>.ts.net',
  '$env:HARNESSMATE_LAN_HTTPS_URL = "https://<your-machine>.ts.net:8443"',
  '$env:HARNESSMATE_LAN_HTTPS_CERT = "D:\\certs\\<your-machine>.ts.net.crt"',
  '$env:HARNESSMATE_LAN_HTTPS_KEY = "D:\\certs\\<your-machine>.ts.net.key"',
].join('\n');
const REMOTE_STATUS_POLL_MS=3_000;
function safeRemoteUrl(value:string|undefined):string|undefined {
  if(!value)return undefined;
  try{
    const u=new URL(value);
    return u.protocol==='https:'&&!u.username&&!u.password&&u.pathname==='/'&&!u.search&&!u.hash?u.origin:undefined;
  }catch{return undefined;}
}
function usePair(app:DeskApp){
  const api=useRef(app.api);
  api.current=app.api;
  const [data,setData]=useState<{value?:PairInfo;error?:unknown;loading:boolean}>({loading:true});
  const current=useRef<AbortController|null>(null);
  const refresh=()=>{
    current.current?.abort();
    if(!app.connected)return;
    const ctrl=new AbortController();
    current.current=ctrl;
    setData((old)=>({...old,loading:true}));
    void api.current.get<RemoteAccessStatus>('/api/v1/remote/status',ctrl.signal).then((result)=>{
      if(ctrl.signal.aborted)return;
      const {lanEnabled,lanAddresses,tailscaleAddresses,remoteTlsConfigured,tlsFingerprint256,tlsValidTo,tlsDiagnostic,restartRequired,pairedDevices,activePairing}=result;
      const remoteUrl=safeRemoteUrl(result.remoteUrl);
      setData({loading:false,value:{lanEnabled,lanAddresses:lanAddresses??[],tailscaleAddresses:tailscaleAddresses??[],remoteTlsConfigured,remoteUrl,tlsFingerprint256,tlsValidTo,tlsDiagnostic,restartRequired,pairedDevices,
        activePairing:remoteUrl&&lanEnabled&&remoteTlsConfigured&&activePairing?
          {code:activePairing.code,expiresAt:activePairing.expiresAt,qrUri:activePairing.qrUri}:null}});
    },(error:unknown)=>{
      if(!ctrl.signal.aborted)setData({loading:false,error});
    });
  };
  useEffect(()=>{
    if(!app.connected){setData({loading:false});return;}
    refresh();
    return()=>current.current?.abort();
  // The API bridge is read from a ref; session changes do not reuse a request after disconnect.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[app.connected]);
  return {...(app.connected?data:{loading:false,error:new Error('本地服务未连接。')}),refresh};
}
export function PairingQrCard({ qr, onCopy }: { qr: string; onCopy: () => void }) {
  return (
    <div className="v10-qr-wrap">
      <div className="v10-qr-frame">
        <QRCodeSVG
          value={qr}
          size={208}
          marginSize={4}
          level="M"
          bgColor="#FFFFFF"
          fgColor="#000000"
          className="v10-qr-svg"
          style={{ stroke: 'none', strokeWidth: 0, display: 'block' }}
          title="手机扫码配对桌面端"
        />
      </div>
      <div className="flex" style={{ gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
        <Btn style="subtle" onClick={onCopy}>复制配对链接</Btn>
      </div>
    </div>
  );
}

function MobileIndex({app}:{app:DeskApp}) {
  const pair=usePair(app);
  const [now,setNow]=useState(Date.now);
  const [error,setError]=useState<unknown>();
  const [working,setWorking]=useState(false);
  const [setupOpen,setSetupOpen]=useState(false);
  const [tlsHost,setTlsHost]=useState('');
  const [tlsPort,setTlsPort]=useState('8443');
  const busy=useRef(false);
  const val=pair.value;
  const detectedHosts=[...(val?.lanAddresses??[]),...(val?.tailscaleAddresses??[])];
  useEffect(()=>{
    if(!tlsHost&&detectedHosts.length>0)setTlsHost(detectedHosts[0]!);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[detectedHosts.join(',')]);
  const invitation=val?.activePairing;
  const live=invitation&&invitation.expiresAt>Math.max(now,Date.now())&&!working?invitation:null;
  useEffect(()=>{
    if(!invitation)return;
    setNow(Date.now());
    const clock=setInterval(()=>setNow(Date.now()),1_000);
    const poll=setInterval(()=>{if(!busy.current)pair.refresh();},REMOTE_STATUS_POLL_MS);
    return()=>{clearInterval(clock);clearInterval(poll);};
  // Don't restart the interval when each poll returns a new object for the same invite.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[invitation?.code,invitation?.expiresAt,app.connected]);
  const act=async(kind:'activate'|'issue'|'setupTls')=>{
    if(!val||busy.current||!app.connected)return;
    busy.current=true;setError(undefined);setWorking(true);
    try {
      if(kind==='setupTls'){
        const chosenHost=(tlsHost.trim()||detectedHosts[0]||'').trim();
        const chosenPort=Number.parseInt(tlsPort.trim()||'8443',10);
        if(!chosenHost)throw new Error('请填写本机局域网 IP 或域名（例如 192.168.x.x）。');
        if(!Number.isInteger(chosenPort)||chosenPort<1024||chosenPort>65535)throw new Error('HTTPS 端口须在 1024 到 65535 之间。');
        await app.api.request<RemoteAccessStatus>('/api/v1/remote/tls/setup',{
          method:'POST',
          body:{host:chosenHost,port:chosenPort,issuePairing:true},
        });
        setSetupOpen(false);
        app.notify('已生成本机 HTTPS 证书并开启远程配对。','ok');
      } else if(kind==='activate'){
        const enabling=!val.lanEnabled;
        if(enabling&&!val.remoteTlsConfigured)return;
        if(!await app.confirm(enabling?'启用局域网访问':'关闭局域网访问',enabling?
          '此设置会立即开放已配置的 HTTPS 远程监听，供已配对手机连接。':'关闭会中断现有手机连接并撤回尚未使用的配对码，不删除设备记录。'))return;
        await app.api.request('/api/v1/remote/config',{method:'PATCH',body:{lanEnabled:enabling}});
      } else if(val.lanEnabled&&val.remoteUrl&&val.remoteTlsConfigured){
        const response=await app.api.request<RemoteAccessStatus>('/api/v1/pair/create',{method:'POST',body:{}});
        if(!response.activePairing||response.activePairing.expiresAt<=Date.now())throw new Error('未收到有效配对码。');
      }
      pair.refresh();
    }catch(e){setError(e);pair.refresh();}finally{busy.current=false;setWorking(false);}
  };
  const canPair=!!(val?.lanEnabled&&val.remoteTlsConfigured&&val.remoteUrl);
  const qr=confirmedPairingQr(live,val?.remoteUrl,val?.tlsFingerprint256);
  const showSetupForm=Boolean(val&&(!val.remoteTlsConfigured||setupOpen));
  const copyPairingUri=async()=>{
    if(!qr)return;
    try{
      await navigator.clipboard.writeText(qr);
      app.notify('已复制配对链接，可在手机端粘贴配对。','ok');
    }catch{
      app.notify('复制失败，请检查剪贴板权限或直接扫码。','error');
    }
  };
  const status=val?(!val.remoteTlsConfigured?'点击下方按钮即可自动生成本机局域网 HTTPS 证书并开启手机扫码配对（无需额外工具或重启）。':
    !val.lanEnabled?'局域网访问已关闭。':
    val.remoteUrl?'HTTPS 监听已就绪。':'局域网开关已启用；若监听未启动，请尝试重新生成证书或检查端口占用。'):
    pair.loading?'正在读取桌面端配对状态…':undefined;
  const expiry=val?.tlsValidTo&&Number.isFinite(Date.parse(val.tlsValidTo))
    ?new Date(Date.parse(val.tlsValidTo)).toLocaleDateString('zh-CN'):undefined;
  return <div className="detail-cols p6-pair-cols"><Surface title="创建配对">
    <StepList steps={['生成配对码','手机确认','设备列表']} active={live?1:val?.pairedDevices.some((d)=>!d.revokedAt)?2:0} label="配对进度"/>
    <div className="p6-ticket"><div className="p6-ticket-left"><span className="p6-ticket-glyph"><Icon name="phone" size={28}/></span>
      <div><p>LOCAL HANDSHAKE</p><strong>{live?'等待手机确认':'从这里添加设备'}</strong></div></div>
      {live&&<div className="p6-ticket-right"><div className="pairing-code" aria-label="配对码">{live.code}</div>
        <p>剩余 {Math.max(0,Math.ceil((live.expiresAt-now)/1000))} 秒</p></div>}</div>
    <ErrorNote error={error??pair.error}/>
    {status&&<p role="status">{status}</p>}
    {canPair&&<><p>桌面服务地址：<code>{val?.remoteUrl}</code></p>
      {val?.tlsFingerprint256&&<p className="p6-inline-note">TLS 证书指纹 (SHA-256){expiry?` · 有效期至 ${expiry}`:''}：<code>{val.tlsFingerprint256}</code></p>}
      {qr&&<PairingQrCard qr={qr} onCopy={()=>void copyPairingUri()} />}
      <p className="p6-inline-note">{qr?'打开手机端桌面配对，扫码或粘贴完整配对链接后核对上方地址与证书指纹，再确认连接。仅手动输入 HTTPS 地址和 6 位配对码要求手机系统信任该证书，自签名证书需扫码或粘贴配对链接；若超时请检查 Windows 防火墙是否放行端口。':'在手机端桌面配对页输入上方 HTTPS 地址和配对码（自签名证书需使用含指纹的 v2 配对链接），并核对证书指纹。'} 配对码仅供自己的设备使用。</p></>}
    {showSetupForm&&<div className="stack" style={{gap:10,margin:'10px 0'}}>
      {detectedHosts.length>0&&<div className="flex" style={{flexWrap:'wrap',gap:6,alignItems:'center'}}>
        <span className="meta">检测到本机地址：</span>
        {detectedHosts.map((ip)=><button key={ip} type="button" className={tlsHost===ip?'btn primary':'btn subtle'}
          style={{minHeight:26,padding:'2px 10px',fontSize:12}} disabled={working} onClick={()=>setTlsHost(ip)}>{ip}</button>)}
      </div>}
      <div className="flex" style={{gap:8,flexWrap:'wrap',alignItems:'flex-end'}}>
        <label className="field" style={{flex:'2 1 180px',minWidth:0}}>局域网 IP 或域名
          <input style={{width:'100%',minWidth:0}} value={tlsHost} placeholder="例如 192.168.1.10" disabled={working} onChange={(e)=>setTlsHost(e.target.value)}/>
        </label>
        <label className="field" style={{flex:'0 1 112px',minWidth:88}}>HTTPS 端口
          <input style={{width:'100%',minWidth:0}} value={tlsPort} inputMode="numeric" placeholder="8443" disabled={working} onChange={(e)=>setTlsPort(e.target.value)}/>
        </label>
      </div>
      {val?.tlsDiagnostic?.hint&&<p className="p6-inline-note" role="status"><Icon name="alert" size={13}/>{val.tlsDiagnostic.hint}</p>}
      <div className="flex" style={{gap:8,flexWrap:'wrap'}}>
        <Btn style="primary" disabled={working||pair.loading||!app.connected||!(tlsHost.trim()||detectedHosts[0])} onClick={()=>void act('setupTls')}>
          {working?'正在生成证书并启动…':val?.remoteTlsConfigured?'更新地址并重签证书':'一键生成证书并开启远程配对'}
        </Btn>
        {val?.remoteTlsConfigured&&<Btn disabled={working} onClick={()=>setSetupOpen(false)}>取消</Btn>}
      </div>
    </div>}
    {val&&!val.remoteTlsConfigured&&<details className="p6-inline-note"><summary>高级：手动配置 Tailscale / 自定义 CA 证书环境变量</summary>
      <p>如希望使用 Tailscale 或自有受信任证书，也可设置以下环境变量并重启桌面端：</p>
      <pre>{REMOTE_HTTPS_TEMPLATE}</pre></details>}
    <div className="side-footer">
      {val?.remoteTlsConfigured&&<Btn style="primary" disabled={working||pair.loading||!canPair} onClick={()=>void act('issue')}>
        {live?'更换配对码':'生成配对码'}</Btn>}
      {val?.remoteTlsConfigured&&!setupOpen&&<Btn disabled={working||pair.loading} onClick={()=>setSetupOpen(true)}>更换地址/重签证书</Btn>}
      {val&&(val.remoteTlsConfigured||val.lanEnabled)&&<Btn disabled={working||pair.loading} onClick={()=>void act('activate')}>{val.lanEnabled?'关闭局域网访问':'启用局域网访问'}</Btn>}
      <Btn disabled={working||pair.loading||!app.connected} onClick={pair.refresh}>刷新设备列表</Btn>
    </div>
  </Surface><Surface title="已配对设备">
    {val?.pairedDevices.length?val.pairedDevices.map((device)=><Row key={device.id} title={device.deviceName} detail={device.revokedAt?'已撤销':device.platform+' · 已配对'}
      action={<Btn onClick={()=>app.go('device-detail',device.id)}>设备详情</Btn>}/>):
      val?<Empty title="没有已配对设备">配对确认后，设备会出现在这里。</Empty>:
        pair.loading?<p role="status">正在读取设备列表…</p>:<Empty title="设备状态不可用">待桌面服务可用后刷新。</Empty>}
  </Surface></div>;
}
function DeviceDetail({app}:{app:DeskApp}) {
  const pair=usePair(app);
  const d=pair.value?.pairedDevices.find((x)=>x.id===app.route.id);
  const [busy,setBusy]=useState(false);
  const revoke=async()=>{
    if(!d||d.revokedAt||busy||!app.connected)return;
    setBusy(true);
    try{
      if(!await app.confirm('解除设备配对',d.deviceName+' 将失去当前桌面的设备访问授权。'))return;
      const response=await app.api.request<{revoked:boolean}>('/api/v1/remote/devices/'+id(d.id),{method:'DELETE'});
      if(!response.revoked)throw new Error('未确认撤销设备。');
      app.notify('设备配对已撤销','ok');pair.refresh();
    }catch(e){app.notify(e instanceof Error?e.message:'没有完成撤销','error');}
    finally{setBusy(false);}
  };
  return <Page page="device-detail" title={d?.deviceName??'移动设备详情'} description="配对记录由本地守护服务管理。"
    returnTo={{label:'返回移动配对',onClick:()=>app.go('connect',undefined,'mobile')}}>
    <ErrorNote error={pair.error}/>
    {d?<><div className="p6-device-grid"><section className="p6-device-profile"><span className="p6-phone-object" aria-hidden="true">
      <span/><Icon name="phone" size={47}/><i/></span><div className="fit"><span className="p6-annotation">DEVICE PASS / {d.platform.toUpperCase()}</span>
      <h2>{d.deviceName}</h2><Badge style={d.revokedAt?'warn':'good'}>{d.revokedAt?'已撤销':'已配对'}</Badge></div></section>
      <Surface title="权限与边界"><Facts rows={[[ '平台',d.platform],['授权状态',d.revokedAt?'已撤销':'已配对'],
        ['最近连接',d.lastSeenAt?new Date(d.lastSeenAt).toLocaleString():'尚未记录'],['凭据','不回显长期令牌']]}/>
        <StepList steps={['创建配对','手机确认','记录设备']} active={2} label="配对状态"/></Surface></div>
      {!d.revokedAt&&<section className="p6-revoke"><div className="fit"><h2>解除设备配对</h2><p>撤销此设备与当前桌面的访问授权，不删除手机数据。</p></div>
        <Btn style="caution" disabled={busy||pair.loading||!app.connected} onClick={()=>void revoke()}>解除配对</Btn></section>}</>:
      !pair.error&&(!pair.value?<p role="status">正在加载配对记录…</p>:<Empty title="未找到设备">请返回设备列表。</Empty>)}
  </Page>;
}

type BuilderTask = { taskId:string; status:string; error?:string; createdAt?:number; result?:Partial<import('@harnessmate/protocol').BuilderV2Result>&{prompt?:string;stage?:string}; };
type BuilderResolution = { status:string; instanceId?:string | null; message?:string; };
async function resolveBuilder(app: Pick<DeskApp,'api'>, workspaceId:string|undefined, signal?:AbortSignal):Promise<BuilderResolution> {
  const params=new URLSearchParams({contract:'developer.tools.v1',allowSingleCandidate:'0'});
  if(workspaceId)params.set('workspaceId',workspaceId);
  return app.api.get<BuilderResolution>('/api/v1/plugins/services/resolve?'+params,signal);
}
function BuilderPanel({app}:{app:DeskApp}) {
  const [description,setDescription]=useState('');
  const [harness,setHarness]=useState('');
  const [task,setTask]=useState<BuilderTask>();
  const [taskId,setTaskId]=useState('');
  const [taskOwner,setTaskOwner]=useState('');
  const [problem,setProblem]=useState<unknown>();
  const [busy,setBusy]=useState(false);
  const workspaceId=app.workspace?.id;
  const resolved=useRecord(async(signal)=>app.connected?resolveBuilder(app,workspaceId,signal):null,
    `builder:${app.connected}:${workspaceId??''}`);
  const bound=resolved.value?.status==='ready'?resolved.value.instanceId:null;
  const route=bound?'/api/v1/plugin-instances/'+id(bound)+'/routes/tasks':null;
  const reports=useRecord(async(signal)=>route&&app.connected?(await app.api.get<{tasks:BuilderTask[]}>(route,signal)).tasks:null,
    `builder-tasks:${route??''}:${app.connected}`);
  const [background,setBackground]=useState(false);
  // Only cancel tasks submitted by this particular page. Opening a report
  // from a previous visit never transfers ownership of its execution.
  const owner=useRef<{closed:boolean;pending:Set<string>}>({closed:false,pending:new Set()});
  useEffect(()=>{
    const page={closed:false,pending:new Set<string>()};
    owner.current=page;
    function leave(){
      if(page.closed)return;
      page.closed=true;
      for(const path of page.pending){
        void app.api.request(path+'/cancel',{method:'POST',body:{}}).catch(()=>app.notify('取消任务未确认，请在插件工坊核对状态','error'));
      }
      page.pending.clear();
    }
    window.addEventListener('pagehide',leave);
    return ()=>{window.removeEventListener('pagehide',leave);leave();};
  },[app.api,route,workspaceId]);
  const trackedTask=taskOwner===route?task:undefined;
  const [model,setModel]=useState('');
  const engine=app.harnesses.find(h=>h.id===harness&&ready(h));
  const active=trackedTask?.status==='queued'||trackedTask?.status==='running';
  const backgroundActive=reports.value?.some((item)=>item.status==='queued'||item.status==='running');
  useEffect(()=>{
    if(route&&taskId&&trackedTask&&!active)owner.current.pending.delete(route+'/'+id(taskId));
    if(!backgroundActive||active)return;
    const timer=window.setTimeout(()=>reports.refresh(),2500);
    return ()=>window.clearTimeout(timer);
  },[active,backgroundActive,route,taskId,trackedTask,reports.value]);
  useEffect(()=>{
    if(!route||!taskId||!active||taskOwner!==route)return;
    const controller=new AbortController();
    let pending=false;
    const timer=setInterval(()=>{
      if(pending)return;pending=true;
      void app.api.get<{task:BuilderTask}>(route+'/'+id(taskId),controller.signal).then(({task:value})=>{
        if(!controller.signal.aborted){
          setProblem(undefined);setTask(value);
          if(value.status!=='running'&&value.status!=='queued')reports.refresh();
        }
      },(e:unknown)=>{if(!controller.signal.aborted)setProblem(e);}).finally(()=>{pending=false;});
    },1200);
    return()=>{clearInterval(timer);controller.abort();};
  },[app.api,route,taskId,active,taskOwner]);
  const submit=async(e:FormEvent)=>{
    e.preventDefault();if(!route||!bound||!app.workspace||!engine||busy||active||backgroundActive||description.trim().length<3)return;
    const page=owner.current;
    const wanted=crypto.randomUUID();
    setBusy(true);setProblem(undefined);
    try{
      if(!await app.confirm('生成插件草稿','会使用选定的真实引擎和工作区，可能消耗模型额度。只生成并验证草稿，不安装或授予权限。'))return;
      const current=await resolveBuilder(app,workspaceId);
      if(current.status!=='ready'||current.instanceId!==bound){
        resolved.refresh();throw new Error('已绑定的开发工具发生变化。请重新核对后再开始。');
      }
      if(page.closed)return;
      const response=await app.api.request<{task:BuilderTask}>(route,{method:'POST',body:{
        taskId:wanted,kind:'generate',input:{description:description.trim(),harnessId:harness,workspaceId:app.workspace.id,tier:'auto',...(model?{model}:{})},
        closePolicy:background?'background':'cancel',autoDeploy:false,
      }});
      const path=route+'/'+id(response.task.taskId||wanted);
      if(!background&&['queued','running'].includes(response.task.status)){
        if(page.closed){
          await app.api.request(path+'/cancel',{method:'POST',body:{}})
            .catch(()=>app.notify('取消任务未确认，请在插件工坊核对状态','error'));
          return;
        }
        page.pending.add(path);
      }
      if(page.closed)return;
      setTaskOwner(route);setTaskId(response.task.taskId||wanted);setTask(response.task);reports.refresh();app.notify('插件草稿任务已提交','ok');
    }catch(e){setProblem(e);}finally{setBusy(false);}
  };
  return <div className="detail-cols"><Surface title="插件草稿">
    {!route?<><ErrorNote error={resolved.error}/>
      <Empty title="插件开发工具未就绪">{!app.connected?'桌面服务未连接。':
        resolved.value===undefined&&!resolved.error?'正在确认当前工作区绑定…':'当前工作区没有已绑定的开发工具实例。不会自动使用其它实例。'}</Empty>
      <div className="side-footer"><Btn disabled={!app.connected} onClick={resolved.refresh}>重新检查绑定</Btn></div></>:
      <form className="detail-form" onSubmit={(e)=>void submit(e)}><label className="field">工作区
        <input value={app.workspace?.name??'未选择工作区'} readOnly/></label>
        <label className="field">生成引擎<AtelierSelect required value={harness} onChange={(e)=>{setHarness(e.target.value);setModel('');}}>
          <option value="">请选择已就绪引擎</option>{app.harnesses.filter(ready).map((engine)=><option key={engine.id} value={engine.id}>{engine.displayName}</option>)}</AtelierSelect>
          {!harness&&<small className="meta">请先选择一个已就绪引擎以生成草稿。</small>}</label>
        {engine&&<label className="field">生成模型<AtelierSelect value={model} onChange={e=>setModel(e.target.value)}>
          <option value="">引擎默认</option>{engine.models.map(m=><option key={m.id} value={m.id}>{m.displayName||m.id}</option>)}</AtelierSelect></label>}
        <label className="field">插件需求<textarea required value={description} minLength={3} maxLength={8000} placeholder="描述你想制作的插件功能、界面和交互方式（至少 3 个字符）…" onChange={(e)=>setDescription(e.target.value)}/></label>
        <label className="task-item"><input type="checkbox" checked={background} disabled={busy||active||backgroundActive}
          onChange={e=>setBackground(e.currentTarget.checked)}/>离开工坊后继续在后台生成</label>
        <button className="btn primary" disabled={!app.connected||busy||active||backgroundActive||!app.workspace||!engine||description.trim().length<3}>生成插件草稿</button>
      </form>}
  </Surface><Surface title="生成与验证">
    {route&&<div className="side-footer"><Btn disabled={!app.connected||busy} onClick={reports.refresh}>刷新任务状态</Btn></div>}
    <ErrorNote error={reports.error}/>
    {backgroundActive&&!active&&<p role="status">有任务正在执行，状态将自动刷新。</p>}
    {route&&!!reports.value?.length&&<label className="field">找回生成记录
      <AtelierSelect disabled={busy||!!(active&&taskOwner&&owner.current.pending.size)} value={taskOwner===route?taskId:''} onChange={e=>{
        const item=reports.value?.find(t=>t.taskId===e.target.value);
        if(item){setTask(item);setTaskId(item.taskId);setTaskOwner(route);setProblem(undefined);}
      }}>
        <option value="" disabled>选择历史或后台任务</option>
        {[...reports.value].reverse().map(t=>{
          const statusZh=({queued:'排队中',running:'执行中',completed:'已完成',failed:'未通过',cancelled:'已取消'} as Record<string,string>)[t.status]??t.status;
          return <option key={t.taskId} value={t.taskId}>{statusZh} · {t.result?.prompt?.slice(0,44)||'未命名任务'}</option>;
        })}
      </AtelierSelect></label>}
    <StepList steps={['填写需求','生成草稿','查看验证结果']} active={trackedTask?.status==='completed'?2:trackedTask?1:0} label="插件工坊进度"/>
    <ErrorNote error={problem}/>
    {trackedTask?<><Row title={trackedTask.status==='completed'?'任务已完成':trackedTask.status==='failed'?'任务未通过':trackedTask.status==='cancelled'?'任务已取消':'任务执行中'}
      detail={trackedTask.error??(trackedTask.result?.verified?'服务报告验证通过':'服务未报告通过验证')}/>
      {trackedTask.result?.digest&&<p className="meta">草稿摘要：<code>{trackedTask.result.digest}</code></p>}
      {bound&&trackedTask.result&&!active&&<DraftReview key={trackedTask.taskId} app={app} result={trackedTask.result}
        completed={trackedTask.status==='completed'} instance={bound} verifyOwner={async()=>{
          const live=await resolveBuilder(app,workspaceId);
          return live.status==='ready'&&live.instanceId===bound;
        }}/>}
      {route&&active&&<Btn disabled={busy} onClick={()=>{
        setBusy(true);void app.api.request<{task:BuilderTask}>(route+'/'+id(taskId)+'/cancel',{method:'POST',body:{}})
          .then((response)=>{setTask(response.task);reports.refresh();}).catch(setProblem).finally(()=>setBusy(false));
      }}>取消生成</Btn>}</>:<p>未在此页启动任务。</p>}
    <p className="p6-inline-note"><Icon name="shield" size={14}/>生成后可先审阅代码，安装需单独确认。工作区权限在插件中心管理。</p>
  </Surface></div>;
}

function Settings({app}:{app:DeskApp}) {
  const [prefs,setPrefs]=useState(readV10Preferences);
  const [feedback,setFeedback]=useState('');
  const field=(name:'compact'|'enterSend'|'showBranch'|'motion',label:string)=><label className="task-item" key={name}>
    <input type="checkbox" checked={prefs[name]} onChange={(e)=>{
      setPrefs((prev)=>({...prev,[name]: e.target.checked}));setFeedback('');
    }}/><span>{label}</span></label>;
  const updateNotifPref=(patch:Partial<V10Preferences>,msg:string)=>{
    setPrefs((prev)=>{
      const next={...prev,...patch};
      if(saveV10Preferences(next))setFeedback(msg);
      return next;
    });
  };
  return <Page page="settings" title="偏好与运行时" description="这些设置保存在当前桌面配置。">
    
    <div className="detail-cols"><Surface title="日常偏好"><form className="detail-form" onSubmit={(e)=>{
      e.preventDefault();if(saveV10Preferences(prefs)){app.setReducedMotion(!prefs.motion);setFeedback('偏好已保存在此桌面。');}
      else setFeedback('当前窗口不能保存偏好。');
    }}>
      <fieldset className="p7-control"><legend>外观（即时生效）</legend><div className="p7-pill-grid">
        {(['light','dark'] as const).map((mode)=><label key={mode}><input type="radio" name="theme" checked={app.tone===mode}
          onChange={()=>app.setTone(mode)}/><span>{mode==='light'?'亮色':'深色'}</span></label>)}
      </div></fieldset>
      <fieldset className="p7-control"><legend>输入框灵动场景（即时生效，悬停自动复原）</legend><div className="p7-pill-grid hm-scene-picker">
        {COMPOSER_SCENE_OPTIONS.map((opt)=><label key={opt.id}><input type="radio" name="composerScene" checked={prefs.composerScene===opt.id}
          onChange={()=>{const next={...prefs,composerScene:opt.id};setPrefs(next);if(saveV10Preferences(next))setFeedback('已切换输入框场景：'+opt.label);}}/><span>{opt.label}</span></label>)}
      </div></fieldset>
      <fieldset className="p7-control"><legend>Windows 桌面通知与自定义提示音（即时生效）</legend>
        <div className="hm-notif-box">
          <label className="task-item"><input type="checkbox" checked={prefs.desktopNotifications}
            onChange={(e)=>updateNotifPref({desktopNotifications:e.target.checked},e.target.checked?'已启用 Windows 静音通知':'已关闭 Windows 通知')}/>
            <span>任务完成或需要审批时发送 Windows 通知（静音，不使用系统默认音）</span></label>
          <label className="task-item"><input type="checkbox" checked={prefs.notificationSound}
            onChange={(e)=>updateNotifPref({notificationSound:e.target.checked},e.target.checked?'已启用自定义提示音':'已静音自定义提示音')}/>
            <span>播放 HarnessMate 原创合成提示音</span></label>
          <label className="task-item"><input type="checkbox" checked={prefs.notifyOnlyWhenUnfocused}
            onChange={(e)=>updateNotifPref({notifyOnlyWhenUnfocused:e.target.checked},e.target.checked?'已改为仅在后台/未聚焦时通知':'已改为前后台均通知')}/>
            <span>仅在窗口未聚焦或最小化时通知</span></label>
          <label className="hm-notif-vol"><span>提示音音量：{Math.round(prefs.notificationVolume*100)}%</span>
            <input type="range" min={0} max={100} step={5} value={Math.round(prefs.notificationVolume*100)}
              onChange={(e)=>updateNotifPref({notificationVolume:Number(e.target.value)/100},`提示音音量：${e.target.value}%`)}/></label>
          <div className="flex" style={{flexWrap:'wrap',gap:8}}>
            <Btn style="subtle" onClick={()=>{sendTestNotification('completed',prefs.notificationVolume);setFeedback('已触发完成通知与提示音试听');}}>试听 / 测试完成通知</Btn>
            <Btn style="subtle" onClick={()=>{sendTestNotification('approval',prefs.notificationVolume);setFeedback('已触发审批通知与提示音试听');}}>试听 / 测试审批通知</Btn>
          </div>
        </div>
      </fieldset>
      <fieldset className="p7-control"><legend>新会话默认引擎</legend><div className="p7-engine-cards">
        {app.harnesses.map((h)=><label className="p7-engine-card" data-engine={h.kind} key={h.id}>
          <input type="radio" name="defaultEngine" checked={prefs.defaultEngine===h.id} disabled={!ready(h)} onChange={()=>{
            setPrefs((p)=>({...p,defaultEngine:h.id}));setFeedback('');
          }}/><span className="p7-card-main"><EngineLogo kind={h.kind} id={h.id} size={16}/>
            <span><strong>{h.displayName}</strong><small>{engineStatus(h)}</small></span>
            <span className="p7-engine-seal"><Icon name="check" size={11}/></span></span></label>)}
      </div><button type="button" className="text-btn" onClick={()=>{setPrefs((p)=>({...p,defaultEngine:null}));setFeedback('');}}>
        {prefs.defaultEngine===null?'当前：自动选择就绪引擎':'恢复自动选择'}</button></fieldset>
      {field('compact','紧凑项目列表')}{field('enterSend','Enter 发送')}{field('showBranch','显示分支')}
      {field('motion','状态动效（遵循系统的减少动效设置）')}
      <div className="side-footer"><button className="btn primary">保存偏好</button><span role="status">{feedback}</span></div>
    </form></Surface><Surface title="快捷键与服务状态">
      <Row title="快速查找 / 命令面板" detail="Ctrl / ⌘ + K"/>
      <Row title="收起 / 展开左侧栏" detail="Ctrl / ⌘ + B"/>
      <Row title="切换右侧检查器" detail="Ctrl / ⌘ + ."/>
      <Row title="插入提示词模板" detail="Ctrl / ⌘ + /"/>
      <Row title="新建会话" detail="Alt + N"/>
      <Row title="输入框历史翻阅" detail="Alt + ↑ / ↓"/>
      <Row title="发送消息" detail={prefs.enterSend?'Enter（Shift + Enter 换行）':'Ctrl / ⌘ + Enter'}/>
      <Row title="关闭浮层" detail="Esc"/>
      <Row title="本地服务" detail={app.connected?'已连接':'未连接'}/>
      <div className="side-footer">
        <Btn onClick={()=>void app.refresh()}>刷新服务状态</Btn>
        <Btn style="subtle" onClick={()=>app.go('tool-detail','diagnostics')}><Icon name="shield" size={13}/> 系统健康体检</Btn>
      </div>
    </Surface></div>
    <PolicyEditor app={app}/>
  </Page>;
}

function ProjectSettingsForm({app,w}:{app:DeskApp;w:Workspace}) {
  type Settings={workspace:Workspace;canRename:boolean;canChangeRoot:boolean;rootChangeReason?:string};
  const route='/api/v1/workspaces/'+encodeURIComponent(w.id)+'/settings';
  const [info,setInfo]=useState<Settings>();
  const [name,setName]=useState(w.name),[directory,setDirectory]=useState(w.rootPath);
  const [loadError,setLoadError]=useState(''),[saveError,setSaveError]=useState(''),[busy,setBusy]=useState(false),[saved,setSaved]=useState(false),[revision,refresh]=useState(0);
  const submitLock=useRef(false);
  useEffect(()=>{
    if(!app.connected)return;
    const controller=new AbortController();
    app.api.get<Settings>(route,controller.signal).then(next=>{
      if(controller.signal.aborted)return;
      setInfo(next);setName(next.workspace.name);setDirectory(next.workspace.rootPath);setLoadError('');
    },err=>{if(!controller.signal.aborted)setLoadError(err instanceof Error?err.message:String(err));});
    return ()=>controller.abort();
  },[app.api,app.connected,route,revision]);
  const canRename=Boolean(info?.canRename&&app.connected&&!loadError);
  const canChangeRoot=Boolean(info?.canChangeRoot&&canRename);
  const nameDirty=Boolean(info&&info.workspace.name!==name.trim());
  const dirDirty=Boolean(info&&info.workspace.rootPath!==directory.trim());
  const submit=async(e:FormEvent)=>{
    e.preventDefault();
    if(!info||!canRename||submitLock.current||!name.trim()||(!nameDirty&&!dirDirty)||(dirDirty&&!canChangeRoot))return;
    submitLock.current=true;setBusy(true);setSaveError('');setSaved(false);
    try {
      if(dirDirty&&!await app.confirm('更改项目目录','只会更新项目记录的指向，不会搬移、复制或删除文件。'))return;
      const result=await app.api.request<{workspace:Workspace}>(route,{method:'PATCH',body:{
        expectedRootPath:info.workspace.rootPath,
        ...(nameDirty?{name:name.trim()}:{}),
        ...(dirDirty?{rootPath:directory.trim()}:{}),
      }});
      setInfo({...info,workspace:result.workspace});
      setName(result.workspace.name);setDirectory(result.workspace.rootPath);setSaved(true);
      app.notify('已保存项目设置','ok');
      await app.refresh();
    } catch(err){setSaveError(err instanceof Error?err.message:String(err));}
    finally{submitLock.current=false;setBusy(false);}
  };
  return <form className="detail-form" data-form="project-save" onSubmit={e=>void submit(e)}>
    <label className="field">项目名称<input name="name" aria-label="项目名称" value={name} maxLength={120} required readOnly={!canRename||busy} onChange={e=>{setName(e.target.value);setSaved(false);}}/></label>
    <label className="field">目录<input name="path" aria-label="目录" aria-describedby="project-root-note" value={directory} maxLength={4096} required readOnly={!canChangeRoot||busy} onChange={e=>{setDirectory(e.target.value);setSaved(false);}}/></label>
    <p id="project-root-note" className="p6-inline-note">{info?.rootChangeReason||'仅空项目可重指向已有本地目录。更改只更新项目记录，不会移动文件。'}</p>
    {!info&&!loadError&&<p role="status">{app.connected?'正在核对项目设置…':'离线时只能查看项目。'}</p>}
    {(loadError||saveError)&&<p className="p6-inline-note" role="alert">{loadError||saveError}</p>}
    {saved&&<p className="p6-inline-note" role="status">项目设置已保存。</p>}
    {loadError?<Btn onClick={()=>refresh(x=>x+1)} disabled={!app.connected}>重新加载</Btn>:
      <button type="submit" className="btn primary" disabled={!canRename||busy||!name.trim()||(dirDirty&&(!canChangeRoot||!directory.trim()))||(!nameDirty&&!dirDirty)}>{busy?'正在保存…':'保存项目设置'}</button>}
  </form>;
}

function ProjectDetail({app}:{app:DeskApp}) {
  const w=app.route.id?app.workspaces.find((item)=>item.id===app.route.id):app.workspace;
  const sessions=app.sessions.filter((item)=>item.workspaceId===w?.id);
  return <Page page="project-detail" title="项目设置" description={w?.name??'尚未选择项目。'}
    returnTo={{label:'返回项目总览',onClick:()=>app.go('home')}}>
    {!w?<Empty title="没有选中的项目">返回总览后选择本地项目。</Empty>:<div className="detail-cols">
      <Surface title="基本信息"><ProjectSettingsForm key={w.id} app={app} w={w}/></Surface>
      <Surface title="当前项目"><Row title="会话数" detail={String(sessions.length)}/><Row title="Git 分支" detail={w.gitBranch??'暂无绑定'}/>
        <div className="side-footer"><Btn style="primary" onClick={()=>{app.chooseWorkspace(w.id);app.go('home');}}>打开这个项目</Btn></div>
      </Surface>
    </div>}
  </Page>;
}

export function ToolsPages({app,bridge}:{app:DeskApp;bridge?:TrustedModulePageBridge}) {
  switch(app.route.page){
    case 'tools':return <ToolsIndex app={app}/>;
    case 'tool-detail':return <ToolDetail app={app}/>;
    case 'connect':return <Connections app={app} bridge={bridge}/>;
    case 'engine-detail':return <EngineDetail app={app} bridge={bridge}/>;
    case 'plugin-detail':return <PluginDetail key={app.route.id} app={app}/>;
    case 'mcp-detail':return <McpDetail key={app.route.id} app={app}/>;
    case 'device-detail':return <DeviceDetail key={app.route.id} app={app}/>;
    case 'settings':return <Settings app={app}/>;
    case 'project-detail':return <ProjectDetail app={app}/>;
    default:return null;
  }
}
