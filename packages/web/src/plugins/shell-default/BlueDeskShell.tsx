import type { HarnessInfo, Session, Workspace } from '@harnessmate/protocol';
import {
  Archive, ArrowLeft, ArrowRight, Bell, Box, ChevronRight, CircleHelp, Columns2, Command,
  FileText, Folder, GitBranch, LayoutGrid, PanelsTopLeft, Plus, Search, Settings2, ShieldCheck,
  Smartphone, Terminal, X,
} from 'lucide-react';
import { useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { BrandIcon, inferBrandKind } from '../../components/BrandMark';
import { PluginWorkspaceLinks } from '../../slots/PluginWorkspace';
import { BLUE_FOLD_APPEARANCE, BLUE_DESK_APPEARANCE, type ShellAppearance } from '../../lib/blue-fold-appearance';

export type DeskSection = 'overview' | 'approvals' | 'chat' | 'workpage' | 'parallel' | 'ledger';

export const deskPending = (session: Session) => session.status === 'awaiting_approval' || session.pendingApprovalCount > 0;

export function BlueDeskAppearanceMenu({ appearance, onChange, utilities, compact = false }: {
  appearance?: ShellAppearance;
  onChange: (value: ShellAppearance | undefined) => void;
  utilities?: ReactNode;
  compact?: boolean;
}) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const modes = [
    { id: BLUE_DESK_APPEARANCE, label: '蓝白 V10 · 完整布局' },
    { id: BLUE_FOLD_APPEARANCE, label: '旧浅蓝 · 仅换色' },
    { id: undefined, label: '原版工作台' },
  ] as const;
  return <>
    <button ref={trigger} type="button" popoverTarget={id} aria-label="外观与运行时"
      className={compact ? 'hm-v10-icon' : 'hm-liquid-pill inline-flex h-8 cursor-pointer items-center gap-1 rounded-full px-2 text-[11px] text-[var(--text-secondary)]'}
      title="外观与运行时">
      {compact ? <Settings2 size={15} aria-hidden="true" /> : <><PanelsTopLeft size={13} aria-hidden="true" /><span>外观</span></>}
    </button>
    <div id={id} ref={panel} popover="auto" className="hm-v10-appearance-panel" aria-label="外观与运行时">
      <div className="hm-v10-menu-head"><strong>工作台外观</strong><button type="button" aria-label="关闭外观菜单" onClick={() => {
        panel.current?.hidePopover();
        trigger.current?.focus();
      }}><X size={13} /></button></div>
      {modes.map((mode) => <button type="button" key={mode.id ?? 'legacy'}
        aria-pressed={mode.id === appearance} onClick={() => {
          panel.current?.hidePopover();
          onChange(mode.id);
        }}>{mode.label}</button>)}
      {utilities && <div className="hm-v10-menu-utilities">{utilities}</div>}
    </div>
  </>;
}

export function BlueDeskHeader({ connected, railOpen, hasPrevious, onBack, onHome, onToggleRail,
  onOpenApprovals, pending, appearance, onAppearance, utilities }: {
  connected: boolean;
  railOpen: boolean;
  hasPrevious: boolean;
  onBack: () => void;
  onHome: () => void;
  onToggleRail: () => void;
  onOpenApprovals: () => void;
  pending: number;
  appearance?: ShellAppearance;
  onAppearance: (value: ShellAppearance | undefined) => void;
  utilities?: ReactNode;
}) {
  return <header className="hm-v10-top app-drag" data-testid="blue-desk-header">
    <div className="hm-v10-top-left app-no-drag">
      <button type="button" className="hm-v10-icon" aria-label={railOpen ? '收起项目栏' : '打开项目栏'}
        aria-controls="hm-v10-project-rail" aria-expanded={railOpen} onClick={onToggleRail}>
        <PanelsTopLeft size={15} aria-hidden="true" />
      </button>
      <button type="button" className="hm-v10-icon" aria-label="返回上一会话" title="返回上一会话"
        disabled={!hasPrevious} onClick={onBack}><ArrowLeft size={16} aria-hidden="true" /></button>
      <button type="button" className="hm-v10-brand" aria-label="HarnessMate 项目总览" onClick={onHome}>
        <span className="hm-v10-brand-mark" aria-hidden="true">
          <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.25"><path d="M3.2 6.8h10.7l2.9 6.4H6.1L3.2 6.8Z"/><path d="M6.5 9h5.8m-4.6 2.2h5.8"/></svg>
        </span>
        <strong>HarnessMate</strong><small>BLUE</small>
      </button>
    </div>
    <div className="hm-v10-top-center" aria-hidden="true">多引擎工作台 <b>✦</b> BLUE 10</div>
    <div className="hm-v10-top-right app-no-drag">
      {pending > 0 && <button type="button" className="hm-v10-top-alert" onClick={onOpenApprovals}
        aria-label={`审批中心，${pending} 项待处理`}><Bell size={13} /><span>{pending} 项待处理</span></button>}
      <span className="hm-v10-top-cap">桌面工作台</span>
      <span role="status" className="hm-v10-connect" data-connected={connected} title={connected ? '本地守护服务已连接' : '本地守护服务未连接'}>
        <i aria-hidden="true" /><span>{connected ? '已连接' : '未连接'}</span>
      </span>
      <BlueDeskAppearanceMenu appearance={appearance} onChange={onAppearance} utilities={utilities} compact />
    </div>
  </header>;
}

function IconButton({ children, label, onClick }: { children: ReactNode; label: string; onClick: () => void }) {
  return <button type="button" className="hm-v10-icon" aria-label={label} title={label} onClick={onClick}>{children}</button>;
}

type RailAction = 'new' | 'palette' | 'overview' | 'search' | 'history' | 'approvals' | 'add' |
  'ledger' | 'inbox' | 'parallel' | 'worktools' | 'connections' | 'runtime';

export function BlueDeskRail({ workspaces, sessions, harnesses, pinned, selectedId, currentSection, open, isDrawer,
  onClose, onAction, onSession, onNewIn }: {
  workspaces: readonly Workspace[];
  sessions: readonly Session[];
  harnesses: readonly HarnessInfo[];
  pinned: ReadonlySet<string>;
  selectedId: string | null;
  currentSection: DeskSection;
  open: boolean;
  isDrawer: boolean;
  onClose: () => void;
  onAction: (action: RailAction) => void;
  onSession: (id: string) => void;
  onNewIn: (workspaceId: string) => void;
}) {
  const [folded, setFolded] = useState<Set<string>>(() => new Set());
  const grouped = useMemo(() => {
    const byWorkspace = new Map<string, Session[]>();
    for (const session of sessions) {
      if (session.status === 'archived') continue;
      const items = byWorkspace.get(session.workspaceId);
      if (items) items.push(session);
      else byWorkspace.set(session.workspaceId, [session]);
    }
    for (const group of byWorkspace.values()) {
      group.sort((a, b) => Number(pinned.has(b.id)) - Number(pinned.has(a.id)) || b.updatedAt - a.updatedAt);
    }
    return byWorkspace;
  }, [sessions, pinned]);
  const byHarness = useMemo(() => new Map(harnesses.map((h) => [h.id, h])), [harnesses]);
  const pending = sessions.reduce((sum, session) => sum + (deskPending(session) ? Math.max(1, session.pendingApprovalCount) : 0), 0);
  const nav = (id: RailAction, label: string, glyph: ReactNode, extra?: ReactNode) => (
    <button type="button" className="hm-v10-nav" data-active={currentSection === id ? 'true' : undefined}
      aria-current={currentSection === id ? 'page' : undefined} onClick={() => onAction(id)}>
      {glyph}<span>{label}</span>{extra}
    </button>
  );
  if (!open) return null;
  return <aside id="hm-v10-project-rail" aria-label="项目与会话" data-testid="blue-desk-project-rail"
    data-drawer={isDrawer ? 'true' : undefined} className="hm-v10-rail">
    <div className="hm-v10-rail-inner">
      <div className="hm-v10-rail-stamp"><span><b>✦</b> BLUE DESK</span><i>10</i></div>
      <nav className="hm-v10-nav-list" aria-label="主导航">
        {nav('new', '新建会话', <Plus size={16} />)}
        {nav('palette', '快速查找', <Search size={14} />, <kbd>Ctrl K</kbd>)}
        {nav('overview', '项目总览', <LayoutGrid size={14} />)}
        {nav('search', '全局会话搜索', <Search size={14} />)}
        {nav('history', '会话档案', <Archive size={14} />)}
        {nav('approvals', '审批中心', <ShieldCheck size={14} />, pending ? <small>{pending}</small> : undefined)}
      </nav>
      <div className="hm-v10-rail-label">
        <h2>项目</h2>
        <IconButton label="添加项目" onClick={() => onAction('add')}><Plus size={16} /></IconButton>
        {isDrawer && <IconButton label="关闭项目栏" onClick={onClose}><X size={15} /></IconButton>}
      </div>
      <div className="hm-v10-tree" data-testid="blue-desk-project-tree">
        {!workspaces.length && <p className="hm-v10-tree-empty">还没有添加项目。</p>}
        {workspaces.map((workspace) => {
          const sessions = grouped.get(workspace.id) ?? [];
          const isOpen = !folded.has(workspace.id);
          return <section key={workspace.id}>
            <div className="hm-v10-project-head">
              <button type="button" className="hm-v10-project-toggle" aria-expanded={isOpen}
                aria-label={`${isOpen ? '收起' : '展开'} ${workspace.name}`}
                onClick={() => setFolded((current) => {
                  const next = new Set(current);
                  if (!next.delete(workspace.id)) next.add(workspace.id);
                  return next;
                })}>
                <ChevronRight size={11} /><Folder size={14} /><span title={workspace.name}>{workspace.name}</span>
              </button>
              <IconButton label={`在 ${workspace.name} 新建会话`} onClick={() => onNewIn(workspace.id)}><Plus size={13} /></IconButton>
            </div>
            {isOpen && <div className="hm-v10-sessions">
              {sessions.length ? sessions.map((session) => {
                const current = selectedId === session.id && currentSection === 'chat';
                const engine = byHarness.get(session.harnessId);
                const pending = deskPending(session);
                const running = session.status === 'running';
                return <button type="button" key={session.id} aria-current={current ? 'true' : undefined}
                  className="hm-v10-session" data-current={current ? 'true' : undefined}
                  title={`${session.title} · ${engine?.displayName ?? session.harnessId}`} onClick={() => onSession(session.id)}>
                  <BrandIcon brand={inferBrandKind({ harnessId: session.harnessId, harnessKind: session.harnessKind })} size={13} />
                  <span className="hm-v10-session-name">{session.title}</span>
                  {(pending || running) && <span className="hm-v10-session-signal" data-alert={pending}
                    title={pending ? '等待审批' : '执行中'} aria-label={pending ? '等待审批' : '执行中'} />}
                </button>;
              }) : <p className="hm-v10-tree-empty">暂无会话</p>}
            </div>}
          </section>;
        })}
      </div>
      <nav className="hm-v10-nav-list hm-v10-rail-bottom" aria-label="工作流导航">
        {nav('ledger', '任务账本', <FileText size={14} />)}
        {nav('inbox', '通知与分诊', <Bell size={14} />)}
        {nav('parallel', '并行工作台', <GitBranch size={14} />)}
        {nav('worktools', '工作工具', <Box size={14} />)}
      </nav>
      <details className="hm-v10-peer-pages">
        <summary><Columns2 size={13} /> 插件工作页</summary>
        <PluginWorkspaceLinks />
      </details>
      <footer className="hm-v10-rail-foot">
        {nav('connections', '连接与扩展', <Smartphone size={14} />)}
        <IconButton label="CLI 与运行时设置" onClick={() => onAction('runtime')}><Settings2 size={14} /></IconButton>
        <IconButton label="快捷键帮助" onClick={() => onAction('palette')}><CircleHelp size={14} /></IconButton>
      </footer>
    </div>
  </aside>;
}

export function BlueDeskProjectOverview({ workspaces, sessions, onAdd, onNew, onSession }: {
  workspaces: readonly Workspace[];
  sessions: readonly Session[];
  onAdd: () => void;
  onNew: (workspaceId: string) => void;
  onSession: (sessionId: string) => void;
}) {
  return <section className="hm-v10-page" data-testid="blue-desk-overview">
    <header className="hm-v10-page-head"><small><i /> 工作区目录 / PROJECTS</small><h1>项目总览</h1>
      <p>从已有会话继续，或在工作区开始新的任务。</p>
      <button type="button" className="hm-v10-primary" onClick={onAdd}><Plus size={15} />添加项目</button>
    </header>
    <div className="hm-v10-project-overview">
      {!workspaces.length && <p role="status">添加一个本地文件夹，把你的项目放到这里。</p>}
      {workspaces.map((workspace) => {
        const items = sessions.filter((session) => session.workspaceId === workspace.id && session.status !== 'archived')
          .sort((a, b) => b.updatedAt - a.updatedAt);
        return <section key={workspace.id}>
          <h2><Folder size={16} />{workspace.name}</h2>
          <p title={workspace.rootPath}>{workspace.rootPath}</p>
          {items.slice(0, 4).map((session) => <button type="button" key={session.id} onClick={() => onSession(session.id)}>
            <Terminal size={13} /><span>{session.title}</span><ArrowRight size={12} />
          </button>)}
          <button type="button" onClick={() => onNew(workspace.id)}><Plus size={14} />在此项目新建会话</button>
        </section>;
      })}
    </div>
  </section>;
}

export function BlueDeskApprovals({ sessions, onSelect }: { sessions: readonly Session[]; onSelect: (id: string) => void }) {
  const waiting = sessions.filter(deskPending);
  return <section className="hm-v10-page" data-testid="blue-desk-approvals">
    <header className="hm-v10-page-head"><small><i /> 请求与审批 / APPROVALS</small><h1>审批中心</h1>
      <p>选择一个待处理会话，回到原请求面板核对操作与权限。</p></header>
    <div className="hm-v10-approval-list">
      {!waiting.length && <p role="status">目前没有待处理的审批。</p>}
      {waiting.map((session) => <button type="button" key={session.id} onClick={() => onSelect(session.id)}>
        <ShieldCheck size={15} /><span>{session.title}</span>
        <small>{session.pendingApprovalCount ? `${session.pendingApprovalCount} 项待处理` : '等待审批'}</small><ArrowRight size={13} />
      </button>)}
    </div>
  </section>;
}
