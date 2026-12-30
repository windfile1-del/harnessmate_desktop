import { EditDirectories } from './EditDirectories';
import { TaskLog } from './TaskLog';
import type { LiveToolActivity } from './RoomProjection';
import { FileView, fileViewUrl, type SessionFileViewResponse } from './FileView';
import { publicDaemonOrigin } from './desk-api';
import { classifyPreviewKind, type PreviewKind } from './file-links';
import { formatCliModelFallbackLabel, getCliEngineVisual } from './engine-profiles';
import { AtelierSelect } from './AtelierSelect';
import { listDataPanels } from './data-panels';
import { DataPanel } from './DataPanel';
import { FailoverPanel } from './Failover';
import { CheckpointReview, GitWorkspaceActions } from './GitActions';
import { TerminalPanel, cleanOutput } from './TerminalPanel';
import { useCallback,useEffect,useMemo,useRef,useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import type { CanonicalEvent, GitStatusSummary, GitFileDiffResult, SessionCheckpointRecord, SessionTaskState, TaskLedgerCompareInputsResult, WorkspaceFileEntry } from '@harnessmate/protocol';
import type { TrustedModulePageBridge } from '../../slots/TrustedPluginModuleHost';
import type { PublicSlotItemSummary } from '../../slots/surface-mounter';
import type { DeskApp } from './desk-types';
import { disabledProvider, ServiceNotice } from './OptionalService';
import { SideChat, InstructionList, Compression } from './SessionExtras';
import { Icon } from './blue-ui';
import { RoomReviewCard } from './WorkPages';
import { buildTimeline,type Step } from './RoomProjection';
import { MountedPage } from './WorkspacePages';
import { VerificationRecords } from './VerificationRecords';
import {
  createCompareInputsController,
  latestSessionLedgerEventKey,
  makeCompareContextKey,
  planTasksLedgerSync,
  type CompareInputsController,
  type CompareInputsControllerState,
  type TasksLedgerSyncState,
} from './verification-records';

export type InspectTab=`panel:${string}`|`slot:${string}`|'agy-subagents'|'codex-subagents'|'side-chat'|'rules'|'compression'|'git'|'files'|'terminal'|'task-log'|'tasks'|'usage'|'overview'|'split'|'relay-marks'|'review'|'file-detail'|'checkpoint';
export interface InspectView {tab:InspectTab; log?:LiveToolActivity; path?:string; line?:number; endLine?:number; diff?:boolean; staged?:boolean; checkpoint?:SessionCheckpointRecord; requestId?:string; agySurface?:string; agySubagentId?:string; codexTab?:string; codexThreadId?:string}
interface LocalPathInfo {
  exists: boolean;
  path: string;
  relativePath: string;
  isFile: boolean;
  isDirectory: boolean;
  outsideWorkspace: boolean;
  previewKind: PreviewKind;
  line?: number;
  endLine?: number;
}
const nativeTabs=[['git','审查'],['files','文件'],['terminal','终端'],['tasks','任务'],['usage','用量'],['overview','概览'],['split','对照'],['relay-marks','步骤标记'],['side-chat','侧聊'],['rules','规则与技能'],['compression','上下文压缩']] as const;
export const humanError=(err:unknown)=>err instanceof Error?err.message:String(err);
const enc=encodeURIComponent;
export const sessionUrl=(id:string)=>'/api/v1/sessions/'+enc(id);
export async function attachPath(app:DeskApp,id:string,path:string) {
  if(app.session?.id!==id)throw Error('会话已切换，未附加文件。');
  await app.attachReference(path);
}

export function useInspection<T>(app:DeskApp,url?:string,rev=0) {
  const [state,setState]=useState<{url:string;data?:T;error?:string}>({url:''});
  useEffect(()=>{
    if(!url||!app.connected)return;
    const ctl=new AbortController();
    app.api.get<T>(url,ctl.signal).then(data=>{if(!ctl.signal.aborted)setState({url,data});},err=>{if(!ctl.signal.aborted)setState({url,error:humanError(err)});});
    return()=>ctl.abort();
  },[app.api,app.connected,url,rev]);
  return state.url===url?state:{url:url||''};
}
export function usePeerLedger(app:DeskApp,sessionId?:string,workspaceId?:string,active=true,rev=0) {
  const key=active&&sessionId?`${sessionId}:${workspaceId??''}`:'';
  const requestSeq=useRef(0);
  const [state,setState]=useState<{key:string;data?:SessionTaskState;error?:string;refreshing?:boolean}>({key:''});
  useEffect(()=>{
    if(!key||!sessionId||!app.connected)return;
    const reqId=++requestSeq.current;
    const ctl=new AbortController();
    setState(prev=>prev.key===key?{...prev,refreshing:true}:{key,refreshing:true});
    app.api.invoke<SessionTaskState>('session.ledger.v1','get',[sessionId],{sessionId,workspaceId,signal:ctl.signal})
      .then(data=>{
        if(ctl.signal.aborted||reqId!==requestSeq.current)return;
        if(data&&typeof data==='object'&&typeof data.sessionId==='string'&&data.sessionId!==sessionId)return;
        setState({key,data,refreshing:false});
      },err=>{
        if(ctl.signal.aborted||reqId!==requestSeq.current)return;
        setState({key,error:humanError(err),refreshing:false});
      });
    return()=>{
      ctl.abort();
      if(reqId===requestSeq.current)requestSeq.current+=1;
    };
  },[app.api,app.connected,key,sessionId,workspaceId,rev]);
  return state.key===key?state:{key,refreshing:false};
}

export interface PeerLedgerCompareState {
  comparing: boolean;
  result: TaskLedgerCompareInputsResult | null;
  error: string | null;
  notice: string | null;
  run: () => void;
  clear: () => void;
}

export function usePeerLedgerCompare(
  app: DeskApp,
  sessionId?: string,
  workspaceId?: string,
  ledgerData?: SessionTaskState,
  ledgerRefreshing = false,
  active = true,
): PeerLedgerCompareState {
  const ledgerVersion = ledgerData?.version ?? null;
  const contextKey = active && app.connected ? makeCompareContextKey(sessionId, ledgerVersion) : '';
  const apiRef = useRef(app.api);
  apiRef.current = app.api;
  const controllerRef = useRef<CompareInputsController | null>(null);
  const [state, setState] = useState<CompareInputsControllerState>({
    key: '',
    comparing: false,
    result: null,
    error: null,
    notice: null,
  });

  useEffect(() => {
    const controller = createCompareInputsController({
      invoke: (contract, method, args, scope) => apiRef.current.invoke(contract, method, args, scope),
      onChange: (next) => setState(next),
    });
    controllerRef.current = controller;
    return () => {
      controller.dispose();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    controllerRef.current?.syncContext({
      sessionId: sessionId ?? '',
      workspaceId,
      ledgerVersion,
      verifications: ledgerData?.verifications,
      connected: app.connected,
      active,
      ledgerRefreshing,
    });
  }, [sessionId, workspaceId, ledgerVersion, ledgerData?.verifications, app.connected, active, ledgerRefreshing]);

  const run = useCallback(() => {
    controllerRef.current?.trigger();
  }, []);

  const clear = useCallback(() => {
    controllerRef.current?.clear();
  }, []);

  if (!contextKey || state.key !== contextKey) {
    return { comparing: false, result: null, error: null, notice: null, run, clear };
  }
  return {
    comparing: state.comparing,
    result: state.result,
    error: state.error,
    notice: state.notice,
    run,
    clear,
  };
}
const Loading=({error}:{error?:string})=><p className="aside-note" role="status">{error??'正在读取真实记录…'}</p>;
function Card({title,icon='paper',top,children}:{title:string;icon?:string;top?:ReactNode;children:ReactNode}) {
  return <section className="panel-card"><div className="cardtop"><h3>{title}</h3>{top??<Icon name={icon} size={14}/>}</div>{children}</section>;
}
function Surface({title,icon='paper',children}:{title:string;icon?:string;children:ReactNode}) {
  return <section className="surface"><header className="p6-surface-head"><span className="p6-surface-symbol"><Icon name={icon} size={15}/></span><h2>{title}</h2></header><div className="p6-surface-body">{children}</div></section>;
}
const Fact=({name,children}:{name:string;children:ReactNode})=><p className="kv"><span>{name}</span><span>{children}</span></p>;
const PathButton=({path,run}:{path:string;run:()=>void;})=><button className="file-row" type="button" onClick={run}><Icon name="paper" size={14}/><span>{path}</span><Icon name="chevron" size={11}/></button>;
const localTime=(at:number)=>new Date(at).toLocaleString('zh-CN');
type Result={stdout:string;stderr:string;exitCode:number;timedOut:boolean};

interface AgyNativeSubagentMessage {
  stepIndex: number;
  role: 'user' | 'assistant' | 'system' | 'tool';
  text: string;
  thinking?: string;
  model?: string;
  toolCalls?: Array<{ name: string; summary?: string }>;
  createdAt?: string;
}

interface AgyNativeSubagentSummary {
  id: string;
  conversationId?: string;
  role?: string;
  typeName?: string;
  status: string;
  summary?: string;
  updatedAt?: number;
  model?: string;
  swarmRosterName?: string;
  isSwarmMember?: boolean;
}

interface AgyNativeSubagentDetail extends AgyNativeSubagentSummary {
  transcriptLines: string[];
  messages?: AgyNativeSubagentMessage[];
  rawText?: string;
  truncated: boolean;
}

interface AgyNativeSwarmHint {
  title: string;
  members: Array<{ name: string; role: string; phase: string; killed?: boolean }>;
  totalBoardMessages?: number;
}

export function AgyNativeSubagentsCard({
  app,
  sessionId,
  initialOpen = false,
  selectedSubagentId,
  onOpenWorkbench,
}: {
  app: DeskApp;
  sessionId: string;
  initialOpen?: boolean;
  selectedSubagentId?: string;
  onOpenWorkbench?: (surface: string, agentId?: string) => void;
}) {
  const [open, setOpen] = useState(initialOpen || Boolean(selectedSubagentId));
  const [rev, setRev] = useState(0);
  const [expandedId, setExpandedId] = useState<string | null>(selectedSubagentId ?? null);
  const [details, setDetails] = useState<Record<string, { loading: boolean; data?: AgyNativeSubagentDetail; error?: string }>>({});
  const listUrl = open && sessionId ? `${sessionUrl(sessionId)}/agy/subagents` : undefined;
  const list = useInspection<{ subagents: AgyNativeSubagentSummary[]; swarm?: AgyNativeSwarmHint | null }>(app, listUrl, rev);

  const loadDetail = useCallback((subagentId: string) => {
    if (!app.connected || !sessionId) return;
    setDetails((prev) => ({ ...prev, [subagentId]: { loading: true, data: prev[subagentId]?.data } }));
    void app.api
      .get<{ subagent: AgyNativeSubagentDetail }>(
        `${sessionUrl(sessionId)}/agy/subagents/${enc(subagentId)}`,
      )
      .then(
        (res) => setDetails((prev) => ({ ...prev, [subagentId]: { loading: false, data: res.subagent } })),
        (err) => setDetails((prev) => ({ ...prev, [subagentId]: { loading: false, error: humanError(err) } })),
      );
  }, [app.api, app.connected, sessionId]);

  useEffect(() => {
    if (!selectedSubagentId) return;
    setOpen(true);
    setExpandedId(selectedSubagentId);
    loadDetail(selectedSubagentId);
  }, [selectedSubagentId, loadDetail]);

  const toggleDetail = (subagentId: string) => {
    if (expandedId === subagentId) {
      setExpandedId(null);
      return;
    }
    setExpandedId(subagentId);
    if (details[subagentId]?.data || details[subagentId]?.loading || !app.connected) return;
    loadDetail(subagentId);
  };

  const swarm = list.data?.swarm ?? null;

  return (
    <Card
      title="AGY 原生子代理"
      top={
        <div className="flex" style={{ gap: 6, alignItems: 'center' }}>
          <span className="badge">CLI 原生</span>
          {open && (
            <button
              type="button"
              className="text-btn"
              onClick={() => {
                setDetails({});
                setRev((n) => n + 1);
                if (expandedId) loadDetail(expandedId);
              }}
            >
              刷新
            </button>
          )}
          {!initialOpen && (
            <button
              type="button"
              className="text-btn"
              data-act="agy-native-subagents-toggle"
              aria-expanded={open}
              onClick={() => setOpen((v) => !v)}
            >
              {open ? '收起' : '展开'}
            </button>
          )}
        </div>
      }
    >
      <p className="aside-note">点击任意 Antigravity 原生子代理或 Swarm 成员，即可在侧边栏直接查看其真实对话轨迹。</p>
      {open && swarm && (
        <div className="v10-agy-swarm-banner">
          <div>
            <strong>Swarm 蜂群：{swarm.title}</strong>
            <small>{Math.max(0, swarm.members.length - 1)} 成员 · {swarm.totalBoardMessages ?? 0} 条看板消息</small>
          </div>
          {onOpenWorkbench && (
            <button type="button" className="btn subtle" onClick={() => onOpenWorkbench('swarm')}>
              打开蜂群视图
            </button>
          )}
        </div>
      )}
      {open && (
        list.error ? (
          <p className="aside-note" role="status">读取 AGY 原生子 Agent 失败：{list.error}</p>
        ) : !list.data ? (
          <p className="aside-note" role="status">正在读取 AGY 原生子 Agent 记录…</p>
        ) : list.data.subagents.length === 0 ? (
          <p className="aside-note">当前会话暂无 CLI 原生子 Agent 记录。</p>
        ) : (
          <div className="v10-agy-subagent-list" data-testid="v10-agy-native-subagents">
            {list.data.subagents.map((sub) => {
              const isExp = expandedId === sub.id || (sub.conversationId && expandedId === sub.conversationId);
              const det = details[sub.id] ?? (sub.conversationId ? details[sub.conversationId] : undefined);
              const msgs = det?.data?.messages ?? [];
              const detailText = det?.data
                ? (det.data.transcriptLines?.length
                    ? det.data.transcriptLines.join('\n')
                    : (det.data.rawText || '暂无轨迹详情'))
                : '';
              return (
                <div key={sub.id} className="v10-agy-subagent-item">
                  <button
                    type="button"
                    className="file-row"
                    aria-expanded={Boolean(isExp)}
                    onClick={() => toggleDetail(sub.id)}
                  >
                    <Icon name="spark" size={13} />
                    <span>
                      <strong>{sub.role || sub.swarmRosterName || sub.typeName || sub.id.slice(0, 10)}</strong>
                      {sub.isSwarmMember && <> · <span className="badge">Swarm</span></>}
                      {' · '}
                      <small>{sub.status}</small>
                    </span>
                    <Icon name={isExp ? 'down' : 'chevron'} size={11} />
                  </button>
                  {sub.summary && <p className="aside-note" style={{ marginTop: 2 }}>{sub.summary}</p>}
                  {isExp && (
                    <div className="v10-agy-subagent-detail">
                      {det?.loading ? (
                        <span>正在加载子 Agent 对话…</span>
                      ) : det?.error ? (
                        <span>加载失败：{det.error}</span>
                      ) : msgs.length > 0 ? (
                        <div className="v10-agy-chat-list">
                          {msgs.map((m, idx) => (
                            <article key={`${m.stepIndex}-${idx}`} className={`v10-agy-chat-msg is-${m.role}`}>
                              <header>
                                <strong>{m.role === 'assistant' ? (sub.swarmRosterName ? '@' + sub.swarmRosterName : '子代理') : m.role === 'user' ? '用户' : m.role === 'system' ? '任务指令' : '工具输出'}</strong>
                                {m.createdAt && <small>{new Date(m.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</small>}
                              </header>
                              {m.thinking && (
                                <details className="v10-agy-chat-think">
                                  <summary>思考过程</summary>
                                  <pre>{m.thinking}</pre>
                                </details>
                              )}
                              {m.text && <pre className="v10-agy-chat-body">{m.text}</pre>}
                              {m.toolCalls && m.toolCalls.length > 0 && (
                                <div className="v10-agy-chat-tools">
                                  {m.toolCalls.map((tc, ti) => <code key={ti}>{tc.name}</code>)}
                                </div>
                              )}
                            </article>
                          ))}
                          {det?.data?.truncated && <p className="aside-note">…（较早消息已截断）</p>}
                        </div>
                      ) : (
                        <>
                          {detailText}
                          {det?.data?.truncated && '\n…（轨迹已截断）'}
                        </>
                      )}
                      {onOpenWorkbench && (
                        <div style={{ marginTop: 6 }}>
                          <button type="button" className="text-btn" onClick={() => onOpenWorkbench(sub.isSwarmMember ? 'swarm' : 'subagents', sub.conversationId || sub.id)}>
                            在 AGY 工作台中展开 →
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )
      )}
    </Card>
  );
}

interface CodexDesktopSubagent {
  id: string;
  threadId?: string;
  role: string;
  actionLabel: string;
  status: 'running' | 'completed' | 'failed';
  model?: string | null;
  reasoningEffort?: string | null;
  prompt?: string;
  summary: string;
}

interface CodexTranscriptMsg {
  index: number;
  role: 'user' | 'assistant' | 'tool' | 'system';
  text: string;
  thinking?: string;
  toolCalls?: Array<{ name: string; summary?: string }>;
  createdAt?: string;
}

export function codexDesktopRouteUrl(app: DeskApp, sessionId: string, extra = ''): string | undefined {
  const s = app.session;
  if (!s || s.id !== sessionId || s.harnessKind !== 'codex') return undefined;
  const h = app.harnesses.find((item) => item.id === s.harnessId) ?? app.harnesses.find((item) => item.kind === 'codex');
  const inst = h?.providerInstanceId || 'harness-codex';
  return `/api/v1/plugin-instances/${enc(inst)}/routes/desktop?sessionId=${enc(sessionId)}${extra}`;
}

export function CodexNativeSubagentsCard({
  app,
  sessionId,
  initialOpen = false,
  selectedThreadId,
  onOpenWorkbench,
}: {
  app: DeskApp;
  sessionId: string;
  initialOpen?: boolean;
  selectedThreadId?: string;
  onOpenWorkbench?: (tab: string, threadId?: string) => void;
}) {
  const [open, setOpen] = useState(initialOpen || Boolean(selectedThreadId));
  const [rev, setRev] = useState(0);
  const [expandedId, setExpandedId] = useState<string | null>(selectedThreadId ?? null);
  const [details, setDetails] = useState<Record<string, { loading: boolean; messages?: CodexTranscriptMsg[]; truncated?: boolean; error?: string }>>({});
  const listUrl = open ? codexDesktopRouteUrl(app, sessionId, '&action=snapshot') : undefined;
  const list = useInspection<{ ok?: boolean; value?: { subagents?: CodexDesktopSubagent[] } }>(app, listUrl, rev);
  const subagents = list.data?.value?.subagents ?? [];

  const loadDetail = useCallback((threadId: string) => {
    const url = codexDesktopRouteUrl(app, sessionId, `&action=subagent-transcript&threadId=${enc(threadId)}`);
    if (!url || !app.connected) return;
    setDetails((prev) => ({ ...prev, [threadId]: { loading: true, messages: prev[threadId]?.messages } }));
    void app.api
      .get<{ ok?: boolean; value?: { messages?: CodexTranscriptMsg[]; truncated?: boolean } }>(url)
      .then(
        (res) => setDetails((prev) => ({ ...prev, [threadId]: { loading: false, messages: res?.value?.messages ?? [], truncated: res?.value?.truncated } })),
        (err) => setDetails((prev) => ({ ...prev, [threadId]: { loading: false, error: humanError(err) } })),
      );
  }, [app, sessionId]);

  useEffect(() => {
    if (!selectedThreadId) return;
    setOpen(true);
    setExpandedId(selectedThreadId);
    loadDetail(selectedThreadId);
  }, [selectedThreadId, loadDetail]);

  const toggleDetail = (sub: CodexDesktopSubagent) => {
    const key = sub.threadId || sub.id;
    if (expandedId === key) { setExpandedId(null); return; }
    setExpandedId(key);
    if (!sub.threadId || details[key]?.messages || details[key]?.loading) return;
    loadDetail(sub.threadId);
  };

  return (
    <Card
      title="Codex 原生子代理"
      top={
        <div className="flex" style={{ gap: 6, alignItems: 'center' }}>
          <span className="badge">Codex 原生</span>
          {open && (
            <button type="button" className="text-btn" onClick={() => { setDetails({}); setRev((n) => n + 1); }}>
              刷新
            </button>
          )}
          {!initialOpen && (
            <button type="button" className="text-btn" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
              {open ? '收起' : '展开'}
            </button>
          )}
        </div>
      }
    >
      <p className="aside-note">查看 Codex 通过 <code>spawn_agent</code> 启动的原生子代理协作与独立对话记录。</p>
      {open && (
        list.error ? (
          <p className="aside-note" role="status">读取 Codex 子代理失败：{list.error}</p>
        ) : !list.data ? (
          <p className="aside-note" role="status">正在读取 Codex 原生子代理…</p>
        ) : subagents.length === 0 ? (
          <p className="aside-note">当前会话暂无 Codex 原生子代理记录。</p>
        ) : (
          <div className="v10-agy-subagent-list" data-testid="v10-codex-native-subagents">
            {subagents.map((sub) => {
              const key = sub.threadId || sub.id;
              const isExp = expandedId === key;
              const det = details[key];
              const msgs = det?.messages ?? [];
              return (
                <div key={key} className="v10-agy-subagent-item">
                  <button type="button" className="file-row" aria-expanded={isExp} onClick={() => toggleDetail(sub)}>
                    <Icon name="nodes" size={13} />
                    <span>
                      <strong>{sub.role}</strong>
                      {' · '}
                      <small>{sub.status === 'running' ? '运行中' : sub.status === 'failed' ? '失败' : '已完成'}</small>
                    </span>
                    <Icon name={isExp ? 'down' : 'chevron'} size={11} />
                  </button>
                  {(sub.prompt || sub.summary) && <p className="aside-note" style={{ marginTop: 2 }}>{(sub.prompt || sub.summary).slice(0, 140)}</p>}
                  {isExp && (
                    <div className="v10-agy-subagent-detail">
                      {det?.loading ? (
                        <span>正在加载子代理对话…</span>
                      ) : det?.error ? (
                        <span>加载失败：{det.error}</span>
                      ) : msgs.length > 0 ? (
                        <div className="v10-agy-chat-list">
                          {msgs.map((m, idx) => (
                            <article key={`${m.index}-${idx}`} className={`v10-agy-chat-msg is-${m.role}`}>
                              <header>
                                <strong>{m.role === 'assistant' ? sub.role : m.role === 'user' ? '任务输入' : m.role === 'tool' ? '工具输出' : '系统'}</strong>
                                {m.createdAt && <small>{new Date(m.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</small>}
                              </header>
                              {m.thinking && <details className="v10-agy-chat-think"><summary>推理摘要</summary><pre>{m.thinking}</pre></details>}
                              {m.text && <pre className="v10-agy-chat-body">{m.text}</pre>}
                              {m.toolCalls && m.toolCalls.length > 0 && (
                                <div className="v10-agy-chat-tools">{m.toolCalls.map((tc, ti) => <code key={ti}>{tc.name}</code>)}</div>
                              )}
                            </article>
                          ))}
                        </div>
                      ) : (
                        <span>{sub.summary || '尚未生成可读取的独立子线程 Rollout 对话。'}</span>
                      )}
                      {onOpenWorkbench && (
                        <div style={{ marginTop: 6 }}>
                          <button type="button" className="text-btn" onClick={() => onOpenWorkbench('agents', sub.threadId || sub.id)}>
                            在 Codex 工作台中展开 →
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )
      )}
    </Card>
  );
}

const INSPECTOR_SLOT_CONTEXT = { slotPresentation: 'inspector' };
export function RoomInspector({app,bridge,inspectorSlots=[],activity,autoLaunch,view,choose,close,marks,jump,openFile,onTasksChanged}:{app:DeskApp;bridge?:TrustedModulePageBridge;inspectorSlots?:readonly PublicSlotItemSummary[];activity?:string;autoLaunch?:{kind:'web'|'windows';grantId:string;url?:string};view:InspectView;choose:(v:InspectView)=>void;close:()=>void;marks:readonly Step[];jump:(id:string)=>void;openFile:(path:string,diff?:boolean,staged?:boolean)=>void;onTasksChanged:()=>void}) {
  const {session:s,workspace:w}=app;
  const id=s?.id||'';const root=sessionUrl(id);
  const panel=useRef<HTMLElement>(null);
  const [q,setQ]=useState(''),[compare,setCompare]=useState(''),[revision,setRevision]=useState(0);
  const [busy,setBusy]=useState(false),[command,setCommand]=useState(''),[terminalOutput,setTerminalOutput]=useState<Result>();
  const [newTask,setNewTask]=useState('');
  const [checkpointLabel,setCheckpointLabel]=useState('');
  const tab=view.tab;
  const panels=listDataPanels(app.plugins).filter(entry=>entry.title!=='任务账本');
  const coreTabs: Array<readonly [InspectTab,string]>=[...nativeTabs];
  if(s?.harnessKind==='agy')coreTabs.unshift(['agy-subagents','AGY 子代理']);
  if(s?.harnessKind==='codex')coreTabs.unshift(['codex-subagents','Codex 子代理']);
 if(view.log)coreTabs.splice(3,0,['task-log','任务日志']);
  const extTabs=[
    ...panels.map(entry=>[entry.tab,entry.title] as const),
    ...inspectorSlots.map(item=>[`slot:${item.registrationKey}` as const,item.title] as const),
  ];
  const tabs=[...coreTabs,...extTabs];
  const [lineLimit,setLineLimit]=useState(800);
  const [previewMode,setPreviewMode]=useState<'render'|'source'>('render');
  const [previewNonce,setPreviewNonce]=useState(0);
  const [draggingInspect,setDraggingInspect]=useState(false);
  const [wideInspect,setWideInspect]=useState(false);
  useEffect(()=>setLineLimit(800),[view.path,view.diff,view.staged]);
  useEffect(()=>{
    setPreviewMode(/\.(?:html?|svg)$/i.test(view.path??'')?'render':'source');
    setPreviewNonce(0);
  },[view.path,view.diff]);
  useEffect(()=>{
    const clampSaved=()=>{
      const layout=panel.current?.closest<HTMLElement>('.layout');
      if(!layout)return;
      try{
        const saved=Number(localStorage.getItem('hm.v10.inspectW'));
        if(Number.isFinite(saved)&&saved>=320&&saved<=1600){
          const maxAllowed=Math.max(360,Math.round(window.innerWidth*0.85));
          layout.style.setProperty('--inspect-w',`${Math.min(saved,maxAllowed)}px`);
        }
      }catch{/* optional */}
    };
    clampSaved();
    window.addEventListener('resize',clampSaved);
    return ()=>window.removeEventListener('resize',clampSaved);
  },[]);
  const toggleWideInspect=()=>{
    const layout=panel.current?.closest<HTMLElement>('.layout');
    if(!layout)return;
    setWideInspect(prev=>{
      const next=!prev;
      if(next){
        const widePx=Math.max(520,Math.min(1480,Math.round(window.innerWidth*0.72)));
        layout.style.setProperty('--inspect-w',`${widePx}px`);
      }else{
        layout.style.removeProperty('--inspect-w');
        try{
          const saved=Number(localStorage.getItem('hm.v10.inspectW'));
          if(Number.isFinite(saved)&&saved>=320&&saved<=1200)layout.style.setProperty('--inspect-w',`${saved}px`);
        }catch{/* optional */}
      }
      return next;
    });
  };
  const startInspectResize=(e:ReactPointerEvent<HTMLDivElement>)=>{
    const aside=panel.current;
    const layout=aside?.closest<HTMLElement>('.layout');
    if(!aside||!layout)return;
    e.preventDefault();
    const startX=e.clientX;
    const startW=aside.getBoundingClientRect().width;
    const maxW=Math.max(520,Math.round(window.innerWidth*0.85));
    setDraggingInspect(true);
    setWideInspect(false);
    const el=e.currentTarget;
    el.setPointerCapture?.(e.pointerId);
    const apply=(clientX:number)=>{
      const next=Math.max(320,Math.min(maxW,Math.round(startW+(startX-clientX))));
      layout.style.setProperty('--inspect-w',`${next}px`);
      return next;
    };
    const onMove=(ev:globalThis.PointerEvent)=>{apply(ev.clientX);};
    const onUp=(ev:globalThis.PointerEvent)=>{
      setDraggingInspect(false);
      el.releasePointerCapture?.(ev.pointerId);
      window.removeEventListener('pointermove',onMove);
      window.removeEventListener('pointerup',onUp);
      window.removeEventListener('pointercancel',onUp);
      const finalW=apply(ev.clientX);
      try{localStorage.setItem('hm.v10.inspectW',String(finalW));}catch{/* optional */}
    };
    window.addEventListener('pointermove',onMove);
    window.addEventListener('pointerup',onUp);
    window.addEventListener('pointercancel',onUp);
  };
  const resetInspectWidth=()=>{
    const layout=panel.current?.closest<HTMLElement>('.layout');
    layout?.style.removeProperty('--inspect-w');
    try{localStorage.removeItem('hm.v10.inspectW');}catch{/* optional */}
  };
  const ledgerActive=tab==='tasks'||tab==='overview';
  const ledgerEventKey=useMemo(()=>latestSessionLedgerEventKey(app.events,id),[app.events,id]);
  const ledgerSyncRef=useRef<TasksLedgerSyncState>({sessionId:'',key:null,active:false});
  const ledgerRefreshTimerRef=useRef<number|null>(null);
  const cancelLedgerRefreshTimer=()=>{
    if(ledgerRefreshTimerRef.current!==null){
      window.clearTimeout(ledgerRefreshTimerRef.current);
      ledgerRefreshTimerRef.current=null;
    }
  };
  const refreshLedgerNow=()=>{
    cancelLedgerRefreshTimer();
    ledgerSyncRef.current={sessionId:id,key:ledgerEventKey,active:ledgerActive};
    setRevision(i=>i+1);
  };
  useEffect(()=>{
    const decision=planTasksLedgerSync(ledgerSyncRef.current,{
      sessionId:id,
      connected:app.connected,
      ledgerActive,
      tasksTabOpen:tab==='tasks',
      eventKey:ledgerEventKey,
    });
    if(decision.kind==='reset'){
      cancelLedgerRefreshTimer();
      ledgerSyncRef.current=decision.next;
      return;
    }
    if(decision.kind==='cancel'){
      cancelLedgerRefreshTimer();
      return;
    }
    if(decision.kind==='schedule_refresh'){
      cancelLedgerRefreshTimer();
      ledgerRefreshTimerRef.current=window.setTimeout(()=>{
        ledgerRefreshTimerRef.current=null;
        ledgerSyncRef.current={sessionId:id,key:ledgerEventKey,active:true};
        setRevision(i=>i+1);
      },120);
    }
    return()=>cancelLedgerRefreshTimer();
  },[tab,id,app.connected,ledgerEventKey,ledgerActive]);
  const files=useInspection<{files:WorkspaceFileEntry[]}>(app,tab==='files'&&id?root+'/files?q='+enc(q):undefined,revision);
  const git=useInspection<{git:GitStatusSummary}>(app,tab==='git'&&id?root+'/git':undefined,revision);
  const checkpoints=useInspection<{checkpoints:SessionCheckpointRecord[]}>(app,tab==='git'&&id?root+'/checkpoints':undefined,revision);
  const ledger=usePeerLedger(app,id,s?.workspaceId,ledgerActive,revision);
  const ledgerCompare=usePeerLedgerCompare(app,id,s?.workspaceId,ledger.data,Boolean(ledger.refreshing),tab==='tasks');
  const clearCompareRef=useRef(ledgerCompare.clear);
  clearCompareRef.current=ledgerCompare.clear;
  const refreshLedgerAndClearCompare=()=>{
    clearCompareRef.current();
    refreshLedgerNow();
  };
  const rawKind:PreviewKind=view.path?classifyPreviewKind(view.path):'text';
  const localInfo=useInspection<LocalPathInfo>(app,tab==='file-detail'&&id&&view.path&&!view.diff?root+'/resolve-local-path?path='+enc(view.path):undefined);
  const effectiveKind:PreviewKind=localInfo.data?.previewKind??rawKind;
  const needTextView=tab==='file-detail'&&id&&view.path&&!view.diff&&(effectiveKind==='text'||(effectiveKind==='html'&&previewMode==='source'));
  const text=useInspection<SessionFileViewResponse>(app,needTextView?fileViewUrl(id,view.path!):undefined);
  const diff=useInspection<GitFileDiffResult>(app,tab==='file-detail'&&view.path&&view.diff?root+'/git/file-diff?path='+enc(view.path)+'&staged='+(view.staged?'1':'0'):undefined);
  const options=app.sessions.filter(x=>x.id!==id&&x.status!=='archived');
  const option=options.find(x=>x.id===compare)??options[0];
  const side=useInspection<{events:CanonicalEvent[]}>(app,tab==='split'&&option?sessionUrl(option.id)+'/events?afterSeq=0':undefined);
  useEffect(()=>{
    const node=panel.current?.querySelector<HTMLElement>('.inspect-tab.current')
      ??panel.current?.querySelector<HTMLElement>('.inspect-body .p6-drawer-hero h2')
      ??panel.current?.querySelector<HTMLElement>('.close-inspect');
    if(node?.tagName==='H2')node.tabIndex=-1;
    node?.focus({preventScroll:true});
  },[tab,view.path]);
  useEffect(()=>{setQ('');setCompare('');setCommand('');setTerminalOutput(undefined);},[id]);
  if(!s)return null;
  const locked=s.status!=='idle'||s.importMode==='mirror'||!app.connected;
  const steps=ledger.data?.steps??[], done=steps.filter(x=>x.status==='done').length;
  const execute=async(fn:()=>Promise<void>)=>{if(busy)return;setBusy(true);try{await fn();}catch(err){app.notify(humanError(err),'error');}finally{setBusy(false);}};
  const updateTask=async(index:number,title:string,checked:boolean)=>{
    await execute(async()=>{
      const scope={sessionId:id,workspaceId:s.workspaceId};
      const taskState=await app.api.invoke<SessionTaskState>('session.ledger.v1','get',[id],scope);
      if(index>=0&&!taskState.steps.some(x=>x.id===steps[index]?.id))throw Error('任务已更新，请刷新后重试。');
      const next=index<0?[...taskState.steps,{id:crypto.randomUUID(),title,status:'pending',updatedAt:Date.now()}]:taskState.steps.map(x=>x.id===steps[index]?.id?{...x,status:checked?'done':'pending',updatedAt:Date.now()}:x);
      await app.api.invoke<SessionTaskState>('session.ledger.v1','update',[id,{steps:next}],scope);
      clearCompareRef.current();
      setNewTask('');setRevision(i=>i+1);onTasksChanged();
    });
  };
  const usage=app.verifiedContext;
  const agyRuntimeSlot=inspectorSlots.find(item=>item.key==='agy-native-runtime');
  const codexSlot=inspectorSlots.find(item=>item.key==='codex-activity');
  const openAgyWorkbenchSurface=(surface:string,agentId?:string)=>{
    if(agyRuntimeSlot)choose({tab:`slot:${agyRuntimeSlot.registrationKey}`,agySurface:surface,agySubagentId:agentId});
    else app.go('plugin-pages');
  };
  const openCodexWorkbenchTab=(codexTab:string,threadId?:string)=>{
    if(codexSlot)choose({tab:`slot:${codexSlot.registrationKey}`,codexTab,codexThreadId:threadId});
    else app.go('plugin-pages');
  };
  let body:ReactNode;
  switch(tab) {
    case 'agy-subagents':
      body=s.harnessKind==='agy'
        ?<AgyNativeSubagentsCard key={'agy-sub-tab:'+id} app={app} sessionId={id} initialOpen selectedSubagentId={view.agySubagentId} onOpenWorkbench={openAgyWorkbenchSurface}/>
        :<p className="aside-note">当前会话未绑定 Antigravity CLI 引擎。</p>;
      break;
    case 'codex-subagents':
      body=s.harnessKind==='codex'
        ?<CodexNativeSubagentsCard key={'codex-sub-tab:'+id} app={app} sessionId={id} initialOpen selectedThreadId={view.codexThreadId} onOpenWorkbench={openCodexWorkbenchTab}/>
        :<p className="aside-note">当前会话未绑定 Codex 引擎。</p>;
      break;
    case 'side-chat':
      body=<SideChat app={app} path={root+'/side-chat'}/>;break;
    case 'rules':
      body=<InstructionList app={app} path={root+'/rules'} open={path=>openFile(path)}/>;break;
    case 'compression':
      body=<Compression app={app} path={root+'/compression'}/>;break;
    case 'git':
      body=<>{git.data?<><Card title="当前分支" icon="git"><Fact name="当前分支"><code>{git.data.git.branch??'未绑定分支'}</code></Fact><Fact name="工作树"><span className="badge">{git.data.git.isGitRepo?`${git.data.git.changes.length} 处未提交`:'非 Git 项目'}</span></Fact></Card><GitWorkspaceActions app={app} root={root} git={git.data.git} locked={locked} onChanged={()=>{setRevision(i=>i+1);void app.refresh();}}/><Card title="变更文件" top={<span className="badge">{git.data.git.changes.length} 项</span>}>{git.data.git.changes.length?git.data.git.changes.map(f=><PathButton key={f.path+f.staged} path={f.path} run={()=>openFile(f.path,true,f.staged)}/>):<p className="aside-note">没有可审查的工作树变更。</p>}</Card></>:<Loading error={git.error}/>}
      <Surface title="会话检查点" icon="history">{checkpoints.data?checkpoints.data.checkpoints.length?checkpoints.data.checkpoints.map(c=>{
        const note=(()=>{try{const m=JSON.parse(localStorage.getItem('hm.v10.ckpt-labels')||'{}') as Record<string,string>;return m[c.checkpointId]||'';}catch{return '';}})();
        const phaseLabel=({manual:'手动',turn_pre:'执行前',turn_post:'执行后',pre_revert:'还原前'} as Record<string,string>)[c.phase]??'';
        return <button className="file-row" key={c.checkpointId} type="button" onClick={()=>choose({tab:'checkpoint',checkpoint:c})}><Icon name="history" size={14}/><span>{note?`${note} · ${localTime(c.createdAt)}`:`${phaseLabel?phaseLabel+' · ':''}${localTime(c.createdAt)}`}</span><Icon name="chevron" size={11}/></button>;
      }):<p className="aside-note">暂无检查点。</p>:<Loading error={checkpoints.error}/>}
      <form className="inline-form" onSubmit={e=>{e.preventDefault();if(busy||locked||!git.data?.git.isGitRepo)return;void execute(async()=>{const lbl=checkpointLabel.trim();if(!await app.confirm('新增检查点',lbl?`将保存名称为「${lbl}」的工作树检查点，不会提交或合并变更。`:'保存当前工作树的检查点，不会提交或合并变更。'))return;const created=await app.api.request<{checkpoint?:{checkpointId?:string}}>(root+'/checkpoints',{method:'POST',body:{}});if(lbl&&created?.checkpoint?.checkpointId){try{const m=JSON.parse(localStorage.getItem('hm.v10.ckpt-labels')||'{}') as Record<string,string>;m[created.checkpoint.checkpointId]=lbl;localStorage.setItem('hm.v10.ckpt-labels',JSON.stringify(m));}catch{/* optional */}}setCheckpointLabel('');setRevision(i=>i+1);});}}><input aria-label="检查点备注名称（可选）" placeholder="检查点名称（可选）" maxLength={80} value={checkpointLabel} onChange={e=>setCheckpointLabel(e.target.value)} disabled={busy||locked||!git.data?.git.isGitRepo}/><button type="submit" className="btn" disabled={busy||locked||!git.data?.git.isGitRepo}><Icon name="plus" size={13}/>新增检查点</button></form></Surface></>;break;
    case 'files':
      body=<Surface title="工作区文件"><div className="p6-side-caption"><Icon name="folder" size={14}/><span>{w?.name}</span>{files.data&&<span className="badge">{files.data.files.length} 个文件</span>}</div><label className="search"><Icon name="search" size={14}/><input type="search" id="file-search" aria-label="筛选文件" placeholder="搜索路径、文件名" value={q} onChange={e=>setQ(e.target.value)}/></label><div id="file-list">{files.data?files.data.files.length?files.data.files.map(f=><PathButton key={f.relativePath} path={f.relativePath} run={()=>openFile(f.relativePath)}/>):<p className="aside-note">没有匹配文件。</p>:<Loading error={files.error}/>}</div></Surface>;break;
    case 'file-detail': {
      const data=view.diff?diff:text; const value=view.diff?diff.data?.diff:undefined;
      const lines=value?.split('\n')??[];
      const basename=view.path?.split(/[\\/]/).at(-1);
      const isOutside=localInfo.data?localInfo.data.outsideWorkspace:/^(?:\/)?[a-z]:[\\/]/i.test(view.path??'');
      const isMissing=Boolean(!view.diff&&localInfo.data&&!localInfo.data.exists);
      const kind:PreviewKind=view.diff?'text':effectiveKind;
      const isHtmlPreviewable=!view.diff&&kind==='html';
      const targetLocalPath=localInfo.data?.path??view.path??'';
      const desktopBridge=typeof window!=='undefined'?window.harnessMateBridge:undefined;
      const canReveal=Boolean(targetLocalPath&&desktopBridge?.revealInFolder);
      const canOpenLocal=Boolean(targetLocalPath&&desktopBridge?.openLocalPath);
      const encodedRel=(localInfo.data&&!localInfo.data.outsideWorkspace?localInfo.data.relativePath:(view.path??'')).replace(/\\/g,'/').replace(/^\/+/,'').split('/').map(encodeURIComponent).join('/');
      const previewRelUrl=id&&view.path
        ? (isOutside?`${root}/local-preview?path=${enc(localInfo.data?.path??view.path)}`:(encodedRel?`${root}/preview/${encodedRel}`:''))
        : '';
      const daemonOrigin=(()=>{try{return publicDaemonOrigin();}catch{return window.location.origin;}})();
      const previewFullUrl=previewRelUrl?new URL(previewRelUrl,daemonOrigin).href:'';
      const previewIframeUrl=previewFullUrl?`${previewFullUrl}${previewNonce?(previewFullUrl.includes('?')?'&':'?')+`v=${previewNonce}`:''}`:'';
      const revealTarget=async()=>{
        if(!desktopBridge?.revealInFolder||!targetLocalPath)return;
        const res=await desktopBridge.revealInFolder(targetLocalPath);
        if(!res.ok)app.notify(res.error??'无法在文件管理器中定位','error');
      };
      const openLocally=async()=>{
        if(!desktopBridge?.openLocalPath||!targetLocalPath)return;
        const res=await desktopBridge.openLocalPath(targetLocalPath);
        if(!res.ok)app.notify(res.error??'无法用系统默认程序打开','error');
      };
      const openInBuiltInBrowser=async()=>{
        if(!previewFullUrl||isOutside)return;
        await execute(async()=>{
          try{
            await app.api.invoke('browser.v1','open',[previewFullUrl,id],{sessionId:id,workspaceId:s.workspaceId});
            app.notify('已在内置桌面浏览器打开页面预览','ok');
            app.go('plugin-pages');
          }catch{
            window.open(previewFullUrl,'_blank','noopener,noreferrer');
          }
        });
      };
      const previewTag=view.diff?'逐行差异 / DIFF'
        :kind==='html'?'页面预览 / LIVE HTML'
        :kind==='video'?'视频预览 / VIDEO'
        :kind==='audio'?'音频预览 / AUDIO'
        :kind==='image'?'图片预览 / IMAGE'
        :kind==='pdf'?'文档预览 / PDF'
        :kind==='binary'?'本地文件 / FILE'
        :'文件预览 / SOURCE';
      const localActionButtons=(canReveal||canOpenLocal)?<div className="p6-file-local-actions">
        {canReveal&&<button type="button" className="btn subtle" onClick={()=>void revealTarget()}><Icon name="folder" size={13}/>在文件管理器中定位</button>}
        {canOpenLocal&&<button type="button" className="btn subtle" onClick={()=>void openLocally()}><Icon name="play" size={13}/>系统默认程序打开</button>}
      </div>:null;
      body=<article className="p6-file-view"><div className="p6-drawer-hero"><span className="p6-surface-symbol"><Icon name={view.diff?'git':'paper'} size={19}/></span><div className="fit"><p className="p6-annotation">{previewTag}{isOutside?' · 工作区外':''}</p><h2 aria-label={view.diff?'逐行差异':'文件预览'}>{basename}</h2></div></div><div className="p6-file-path"><Icon name="folder" size={13}/><code>{localInfo.data?.path??view.path}</code></div>{localActionButtons}{isMissing?<div className="p6-code-frame"><p role="status" className="aside-note" style={{padding:'12px'}}>文件不存在或已移动，无法预览。</p></div>:isHtmlPreviewable?<div className="p6-code-frame"><div className="p6-preview-bar"><div className="p6-preview-seg" role="group" aria-label="预览模式"><button type="button" aria-pressed={previewMode==='render'} onClick={()=>setPreviewMode('render')}>页面预览</button><button type="button" aria-pressed={previewMode==='source'} onClick={()=>setPreviewMode('source')}>源码</button></div><div className="flex">{previewMode==='render'&&<button type="button" className="text-btn" onClick={()=>setPreviewNonce(n=>n+1)}>刷新</button>}{!isOutside&&<button type="button" className="text-btn" disabled={busy} onClick={()=>void openInBuiltInBrowser()}>在内置浏览器打开</button>}</div></div>{previewMode==='render'?<div className="p6-html-frame-wrap"><iframe key={previewIframeUrl} className="p6-html-frame" title={`${basename??'HTML'} 实时预览`} src={previewIframeUrl} sandbox="allow-scripts allow-forms allow-modals allow-popups"/></div>:text.data?<FileView key={text.url} result={text.data} highlightLine={view.line} endLine={view.endLine}/>:<Loading error={text.error}/>}</div>
        :!view.diff&&kind==='video'?<div className="p6-code-frame"><div className="p6-media-video-wrap"><video key={previewFullUrl} className="p6-media-video" controls preload="metadata" src={previewFullUrl}>当前视图不支持播放此视频格式。</video></div></div>
        :!view.diff&&kind==='audio'?<div className="p6-code-frame"><div className="p6-media-audio-wrap"><audio key={previewFullUrl} className="p6-media-audio" controls preload="metadata" src={previewFullUrl}>当前视图不支持播放此音频格式。</audio></div></div>
        :!view.diff&&kind==='image'?<div className="p6-code-frame"><div className="p6-media-image-wrap"><img key={previewFullUrl} className="p6-media-image" src={previewFullUrl} alt={basename??'图片预览'}/></div></div>
        :!view.diff&&kind==='pdf'?<div className="p6-code-frame"><div className="p6-html-frame-wrap"><iframe key={previewFullUrl} className="p6-html-frame" title={`${basename??'PDF'} 预览`} src={previewFullUrl}/></div></div>
        :!view.diff&&kind==='binary'?<div className="p6-code-frame"><p className="aside-note" style={{padding:'12px'}}>{localInfo.data?.isDirectory?'这是一个目录，请点击上方「在文件管理器中定位」打开查看。':'此文件类型暂不支持在侧边栏直接预览，可使用上方按钮到本地查看。'}</p></div>
        :!view.diff&&text.data?<div className="p6-code-frame"><FileView key={text.url} result={text.data} highlightLine={view.line} endLine={view.endLine}/></div>:
        value===undefined?<Loading error={data.error}/>:<div className="p6-code-frame"><div className="p6-code-head"><Icon name={view.diff?'git':'paper'} size={13}/><span>{basename}</span><span className="badge">{lines.length} 行</span>{diff.data?.binary&&<span className="badge warn">二进制文件</span>}{diff.data?.truncated&&<span className="badge warn">差异已截断</span>}</div>{diff.data?.binary?<p className="aside-note" style={{padding:'12px'}}>此文件为二进制内容，无法逐行展示文本差异。</p>:<div className="p6-code-grid" aria-label={view.diff?'文件差异':'文件内容'}>{lines.slice(0,lineLimit).map((line,idx)=><div className={'p6-code-line'+(view.diff&&line.startsWith('+')&&!line.startsWith('+++')?' add':view.diff&&line.startsWith('-')&&!line.startsWith('---')?' del':'')} key={idx}><span>{idx+1}</span><code>{line||' '}</code></div>)}</div>}{lines.length>lineLimit&&<button className="text-btn" type="button" onClick={()=>setLineLimit(n=>n+800)}>继续显示（剩余 {lines.length-lineLimit} 行）</button>}</div>}<div className="p6-drawer-actions"><button type="button" className="btn subtle" onClick={()=>choose({tab:view.diff?'git':'files'})}><Icon name="back" size={13}/>{view.diff?'返回审查':'返回文件列表'}</button>{isHtmlPreviewable&&!isOutside&&<button type="button" className="btn" disabled={busy} onClick={()=>void openInBuiltInBrowser()}><Icon name="play" size={13}/>内置浏览器打开</button>}{view.diff&&view.path&&!locked&&<button type="button" className="btn caution" disabled={busy} onClick={()=>void execute(async()=>{if(!await app.confirm('还原文件改动',`将丢弃 ${view.path} 的未提交更改，此操作不可撤销。`))return;await app.api.request(root+'/git/discard',{method:'POST',body:{filePath:view.path}});app.notify('已还原文件改动','ok');setRevision(i=>i+1);choose({tab:'git'});})}>还原改动</button>}{view.path&&!view.diff&&!isOutside&&text.data&&!locked&&<button className="btn primary" type="button" disabled={busy} onClick={()=>void execute(async()=>{await attachPath(app,id,view.path!);app.notify('已加入上下文','ok');close();})}><Icon name="plus" size={13}/>加入上下文</button>}</div></article>;break;
    }
    case 'review':
      body=view.requestId?<><RoomReviewCard app={app} requestId={view.requestId}/><EditDirectories app={app} id={id} cwd={s.cwd}/></>:<p className="aside-note">未找到当前请求。</p>;break;
    case 'checkpoint':
      body=view.checkpoint&&<CheckpointReview key={view.checkpoint.checkpointId} app={app} checkpoint={view.checkpoint} root={root} locked={locked} back={()=>choose({tab:'git'})} changed={()=>setRevision(i=>i+1)}/>;break;
    case 'tasks':
      body=<><Card title="任务账本" top={<span className="badge good">{done} / {steps.length}</span>}>{ledger.data?<>{steps.map((x,i)=><label key={x.id} className={'task-item'+(x.status==='done'?' done':'')}><input type="checkbox" checked={x.status==='done'} disabled={locked||busy} onChange={e=>void updateTask(i,'',e.target.checked)}/><span>{x.title}</span></label>)}<form className="inline-form" onSubmit={e=>{e.preventDefault();if(newTask.trim())void updateTask(-1,newTask.trim(),false);}}><input aria-label="新增任务标题" placeholder="添加一个任务" maxLength={80} value={newTask} onChange={e=>setNewTask(e.target.value)} disabled={locked||busy}/><button className="btn" aria-label="添加任务" disabled={locked||busy||!newTask.trim()}><Icon name="plus" size={14}/></button></form></>:<Loading error={ledger.error}/>}</Card><VerificationRecords key={id} verifications={ledger.data?.verifications} loading={!ledger.data&&!ledger.error} refreshing={Boolean(ledger.refreshing)} error={ledger.error} onRefresh={refreshLedgerAndClearCompare} refreshDisabled={!app.connected||Boolean(ledger.refreshing)} onCompare={ledgerCompare.run} comparing={ledgerCompare.comparing} compareDisabled={!app.connected||!ledger.data||Boolean(ledger.refreshing)||ledgerCompare.comparing} compareResult={ledgerCompare.result} compareError={ledgerCompare.error} compareNotice={ledgerCompare.notice}/></>;break;
    case 'task-log':
      body=view.log?<TaskLog key={view.log.stepId} app={app} id={id} tool={view.log} openFile={p=>openFile(p)}/>:null;break;
    case 'terminal':
      if(disabledProvider(app,'terminal.workspace.v1')){
        body=<ServiceNotice app={app} service="terminal.workspace.v1" label="会话终端"/>;break;
      }
      body=<div className="p6-terminal"><TerminalPanel key={id} app={app} session={s}/><details><summary>单次命令</summary><Card title="会话终端" icon="terminal"><pre className="console" aria-label="命令输出">{terminalOutput?[cleanOutput(terminalOutput.stdout),cleanOutput(terminalOutput.stderr),`退出码：${terminalOutput.exitCode}${terminalOutput.timedOut?' · 超时':''}`].filter(Boolean).join('\n'):'尚未运行命令。'}</pre><form className="inline-form" onSubmit={e=>{e.preventDefault();const value=command.trim();if(!value||locked)return;void execute(async()=>{if(!await app.confirm('运行本地终端命令',`将在当前会话工作区执行：\n${value}`))return;const {result}=await app.api.request<{result:Result}>(root+'/terminal',{method:'POST',body:{command:value}});setTerminalOutput(result);});}}><input aria-label="本地终端命令" placeholder="输入命令" value={command} onChange={e=>setCommand(e.target.value)} disabled={busy||locked}/><button className="btn" aria-label="运行终端命令" disabled={!command.trim()||busy||locked}><Icon name="play" size={13}/></button></form><p className="aside-note">只在你确认后通过已有终端服务执行当前输入。</p></Card></details></div>;break;
    case 'usage':
      body=<><Card title="会话用量" top={<span className="badge">{usage?'引擎报告':'未提供'}</span>}><Fact name="消息回合">{app.events.filter(e=>e.sessionId===id&&e.type==='message.user').length}{app.eventsMore?'（已载入）':''}</Fact><Fact name="上下文占用">{usage?`${usage.contextTokens.toLocaleString()} / ${usage.modelContextWindow.toLocaleString()} Token`:'当前引擎未提供可验证数据'}</Fact>{usage&&<div className="meter"><i style={{width:`${Math.min(100,100*usage.contextTokens/usage.modelContextWindow)}%`}}/></div>}<p className="aside-note">不是供应商账号余额或累计用量。</p></Card><FailoverPanel key={id+s.harnessId} app={app} root={root} locked={locked&&(s.importMode==='mirror'||!['failed','error'].includes(s.status))}/></>;break;
    case 'split':
      body=<div className="p6-compare"><div className="p6-drawer-hero"><span className="p6-surface-symbol"><Icon name="columns" size={19}/></span><div className="fit"><p className="p6-annotation">会话对照 / SIDE BY SIDE</p><h2>分屏对照会话</h2></div></div><div className="p6-compare-origin"><span>A</span><div className="fit"><p>主会话 · {w?.name}</p><strong>{s.title}</strong></div></div>{option?<><div className="p6-compare-origin alt"><span>B</span><div className="fit"><label htmlFor="split-session">选择对照会话</label><AtelierSelect id="split-session" aria-label="分屏对照会话" value={option.id} onChange={e=>setCompare(e.target.value)}>{options.map(x=><option value={x.id} key={x.id}>{x.title}</option>)}</AtelierSelect></div></div><div className="p6-compare-head"><h3>B · 最近记录</h3><span>{app.workspaces.find(x=>x.id===option.workspaceId)?.name}</span></div><div className="p6-compare-list">{side.data?buildTimeline(side.data.events,option.id).slice(-3).map((item,i)=>{const actor=item.kind==='user'?'你':item.kind==='event'?'会话事件':(app.harnesses.find(h=>h.id===item.engine||h.kind===item.engine)?.displayName??(item.engine?getCliEngineVisual(item.engine).displayNameFallback:'引擎'));const plain=item.kind==='run'?`${item.steps.length} 条工具记录`:item.text.replace(/\[([^\]]+)\]\([^)]+\)/g,'$1');return <article className="p6-compare-msg" key={i}><header><strong>{actor}</strong><small>{localTime(item.at)}</small></header><p>{plain}</p></article>;}):<Loading error={side.error}/>}</div><div className="p6-drawer-actions"><button className="btn primary" type="button" onClick={()=>app.openSession(option.id)}><Icon name="switch" size={13}/>交换主会话</button></div></>:<p className="aside-note">至少有两条会话，才能对照。</p>}</div>;break;
    case 'relay-marks':
      body=<Surface title="步骤标记">{marks.length?marks.map(m=><button type="button" className="file-row" key={m.id} onClick={()=>{close();requestAnimationFrame(()=>jump(m.id));}}><Icon name="pin" size={14}/><span>{m.title}</span><Icon name="chevron" size={11}/></button>):<p className="aside-note">当前会话没有已标记的步骤。</p>}</Surface>;break;
    default:
      if(tab.startsWith('slot:')){
        const key=tab.slice(5);
        const slotItem=inspectorSlots.find(item=>item.registrationKey===key);
        const agyExtra=slotItem?.key==='agy-native-runtime'
          ?{...(view.agySurface?{initialSurface:view.agySurface}:{}),...(view.agySubagentId?{selectedAgentId:view.agySubagentId}:{})}
          :slotItem?.key==='codex-activity'
            ?{...(view.codexTab?{initialTab:view.codexTab}:{}),...(view.codexThreadId?{selectedThreadId:view.codexThreadId}:{})}
            :{};
        body=slotItem&&bridge
          ?<MountedPage key={slotItem.registrationKey+(view.agySurface?':'+view.agySurface:'')+(view.agySubagentId?':'+view.agySubagentId:'')+(view.codexTab?':'+view.codexTab:'')+(view.codexThreadId?':'+view.codexThreadId:'')} bridge={bridge} page={slotItem} app={app} context={slotItem.key?.startsWith('interaction.')?{...INSPECTOR_SLOT_CONTEXT,activity,canControl:s.permissionMode!=='plan'&&s.status!=='archived'&&s.importMode!=='mirror',...(slotItem.key==='interaction.web'&&autoLaunch?.kind==='web'?{autoConnectGrant:autoLaunch.grantId,...(autoLaunch.url?{autoUrl:autoLaunch.url}:{})}:{})}:{...INSPECTOR_SLOT_CONTEXT,...agyExtra}}/>
          :<p role="status">插件检视页已停用或不可用。</p>;
        break;
      }
      if(tab.startsWith('panel:')){
        const entry=panels.find(p=>p.tab===tab);
        body=entry?<DataPanel app={app} entry={entry} onOpen={close}/>:<p role="status">插件面板已停用或不可用。</p>;
        break;
      }
      body=<><EditDirectories app={app} id={id} cwd={s.cwd}/><Card title="当前接力点" icon="switch"><Fact name="当前引擎">{app.harnesses.find(h=>h.id===s.harnessId)?.displayName??s.harnessId}</Fact><Fact name="当前模型">{formatCliModelFallbackLabel(s.actualModel??s.model)??'引擎默认值'}</Fact><Fact name="连接"><span className={'badge '+(app.connected?'good':'bad')}>{app.connected?'本地在线':'本地离线'}</span></Fact></Card>{s.harnessKind==='agy'&&<AgyNativeSubagentsCard key={'agy-sub:'+id} app={app} sessionId={id} onOpenWorkbench={openAgyWorkbenchSurface}/>}{s.harnessKind==='codex'&&<CodexNativeSubagentsCard key={'codex-sub:'+id} app={app} sessionId={id} onOpenWorkbench={openCodexWorkbenchTab}/>}<Card title="任务进展" top={<button className="text-btn" type="button" onClick={()=>choose({tab:'tasks'})}>看账本 <Icon name="chevron" size={11}/></button>}><div className="meter"><i style={{width:steps.length? `${Math.floor(100*done/steps.length)}%`:'0%'}}/></div><p className="meter-label"><span>会话任务</span><span className="mono">{done} / {steps.length}</span></p>{steps.slice(0,3).map(x=><p className="task-mini" key={x.id}><Icon name={x.status==='done'?'check':'circle'} size={12}/>{x.title}</p>)}</Card><Card title="等待你处理" icon="shield"><button type="button" className="text-btn" onClick={()=>app.go('approval')}>打开审批队列 ({s.pendingApprovalCount}) <Icon name="chevron" size={11}/></button></Card></>;
  }
  return <aside ref={panel} id="inspector" className="inspector open" aria-label="会话侧录" onKeyDown={e=>{if(e.key==='Escape'&&!e.nativeEvent.isComposing){e.stopPropagation();close();}else if(e.key==='ArrowLeft'||e.key==='ArrowRight'){if(!(e.target instanceof HTMLButtonElement)||!e.target.classList.contains('inspect-tab'))return;const idx=tabs.findIndex(t=>t[0]===tab);const next=(idx+(e.key==='ArrowRight'?1:tabs.length-1)+tabs.length)%tabs.length;const nextTab=tabs[next];if(!nextTab)return;e.preventDefault();choose({tab:nextTab[0]});panel.current?.querySelector<HTMLButtonElement>('[data-tab="'+CSS.escape(nextTab[0])+'"]')?.focus();}}}><div role="separator" aria-orientation="vertical" aria-label="调整右侧工具面板宽度" title="拖拽调整宽度（双击还原）" className={`inspector-resizer${draggingInspect?' is-dragging':''}`} onPointerDown={startInspectResize} onDoubleClick={resetInspectWidth}/><div className="inspect-head"><div className="inspect-title"><div className="inspect-title-copy"><span className="inspect-kicker">INSPECTOR</span><h2>会话工具</h2></div><div className="inspect-head-actions">{(tab==='git'||tab==='files'||tab==='tasks'||tab==='overview')&&<button type="button" className="iconbtn inspect-icon-btn" aria-label="刷新" title={tab==='tasks'?'刷新账本（仅读取账本，不运行命令）':'刷新'} onClick={()=>{if(tab==='tasks')refreshLedgerAndClearCompare();else setRevision(i=>i+1);}}><Icon name="history" size={14}/></button>}<button type="button" className="iconbtn inspect-icon-btn" aria-label={wideInspect?'恢复侧窗默认宽度':'展开宽屏视图'} aria-pressed={wideInspect} title={wideInspect?'恢复侧窗默认宽度':'展开宽屏视图'} onClick={toggleWideInspect}><Icon name="columns" size={14}/></button><button type="button" className="iconbtn inspect-icon-btn close-inspect" aria-label="关闭侧窗" title="关闭侧窗" onClick={close}><Icon name="close" size={15}/></button></div></div><nav className="inspect-tabs" aria-label="侧录分类"><div className="inspect-tabs-row inspect-tabs-core">{coreTabs.map(([key,label])=><button type="button" className={'inspect-tab'+(key===tab?' current':'')} data-tab={key} aria-pressed={key===tab} key={key} onClick={()=>choose({tab:key})}>{label}</button>)}</div>{extTabs.length>0&&<div className="inspect-tabs-row inspect-tabs-ext" aria-label="扩展视图"><span className="inspect-ext-label">扩展</span>{extTabs.map(([key,label])=><button type="button" className={'inspect-tab inspect-tab-ext'+(key===tab?' current':'')} data-tab={key} aria-pressed={key===tab} key={key} onClick={()=>choose({tab:key})}>{label}</button>)}</div>}</nav></div><div className="inspect-body" data-slot-mode={tab.startsWith('slot:')?'true':undefined} key={tab}>{!app.connected?<p className="aside-note">本地服务未连接。</p>:body}</div></aside>;
}
