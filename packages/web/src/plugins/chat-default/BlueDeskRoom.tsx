import type { Session } from '@harnessmate/protocol';
import { ChevronRight, Circle, Folder, GitBranch, Sparkle } from 'lucide-react';
import type { ReactNode } from 'react';

const CLOCK = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

export function BlueDeskTime({ at }: { at?: number }) {
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0 || at > 8.64e15) return null;
  const time = new Date(at);
  return <time className="hm-v10-time" dateTime={time.toISOString()} title={time.toLocaleString()}>{CLOCK.format(time)}</time>;
}

const STATUS: Record<Session['status'], string> = {
  idle: '已就绪', running: '执行中', awaiting_approval: '等待审批', error: '执行有误', archived: '已归档',
};

export function BlueDeskMasthead({ session, workspace, heading, actions, connected }: {
  session: Session;
  workspace: string;
  heading: ReactNode;
  actions: ReactNode;
  connected: boolean;
}) {
  return <header className="hm-v10-mast app-drag" data-testid="blue-desk-masthead">
    <svg className="hm-v10-mast-art" viewBox="0 0 784 132" preserveAspectRatio="none" aria-hidden="true">
      <g fill="none" stroke="#6b96d0" strokeWidth=".72">
        {Array.from({ length: 12 }, (_, index) => {
          const lift = index * 4.1;
          return <path key={index} opacity={index % 3 === 0 ? '.46' : '.26'}
            d={`M0 ${139 + lift} C 117 ${138 + lift} 196 ${121 + lift} 268 ${92 + lift} S 352 ${39 + lift} 426 ${78 + lift} S 535 ${118 + lift} 617 ${82 + lift} S 722 ${32 + lift} 784 ${31 + lift}`} />;
        })}
        <path opacity=".45" d="M422 108 784 20M537 111 690 65" strokeDasharray="3 5" />
        <path opacity=".56" d="M456 42 535 20 606 45 527 68Z M456 42v58l71 24 79-24V45M527 68v56m8-104v61l-79 19m79-19 71 19" />
        <path opacity=".39" d="m536 13 87 30v57l-86 23M390 34v12m-6-6h12m258 22v11m-5-5h10M581 112v14m-7-7h14" />
        <circle cx="526" cy="68" r="3.5" opacity=".36" />
      </g>
    </svg>
    <div className="hm-v10-room-path">
      <div><Folder size={13} aria-hidden="true" /><span>{workspace}</span>
        {session.worktreeBranch && <><ChevronRight size={11} aria-hidden="true" /><code>{session.worktreeBranch}</code></>}
      </div>
      <code title={session.id}>{session.id.slice(0, 9).toUpperCase()}</code>
    </div>
    <div className="hm-v10-mast-middle">
      <h1 className="hm-v10-room-title app-no-drag">{heading}</h1>
      <div className="hm-v10-room-actions app-no-drag">{actions}</div>
    </div>
    <div className="hm-v10-mast-foot">
      <span className="hm-v10-mast-flag" data-status={connected ? session.status : 'offline'}>
        <Circle size={6} fill="currentColor" aria-hidden="true" />
        {connected ? STATUS[session.status] : '本地服务未连接'}
      </span>
      {session.actualModel && <span className="hm-v10-mast-model" title={session.modelReroutedReason ?? '当前 CLI 已确认的实际模型'}>{session.actualModel}</span>}
      {(session.importMode === 'mirror' || session.importMode === 'attach') && <span>{session.importMode === 'mirror' ? '只读镜像' : '接管会话'}</span>}
    </div>
  </header>;
}

export function BlueDeskCue({ session, connected, syncing, showRequests, requestsOpen, onRequests, onFiles, tasks, onLedger }: {
  session: Session;
  connected: boolean;
  syncing: boolean;
  showRequests: boolean;
  requestsOpen: boolean;
  onRequests: () => void;
  onFiles: () => void;
  tasks?: { done: number; total: number };
  onLedger: () => void;
}) {
  const pending = session.pendingApprovalCount > 0 || session.status === 'awaiting_approval';
  const label = !connected ? '草稿可继续编辑' : syncing ? '会话暂未同步' : pending
    ? session.pendingApprovalCount > 0 ? `${session.pendingApprovalCount} 项需人工确认` : '需要人工确认'
    : session.status === 'running' ? '运行期间可继续编辑草稿' : '暂无待处理请求';
  return <div className="hm-v10-cue" data-testid="blue-fold-session-status"
    data-status={!connected ? 'offline' : syncing ? 'syncing' : session.status}>
    <span className="hm-v10-cue-title"><Sparkle size={13} aria-hidden="true" /> 此刻</span>
    <div className="hm-v10-cue-text">
      {showRequests && <button type="button" data-alert={pending || undefined} aria-expanded={requestsOpen} onClick={onRequests}>
        {pending ? '审阅待批操作' : '请求与审批'}
      </button>}
      <span role="status">{label}</span>
    </div>
    <div className="hm-v10-cue-end">
      <button type="button" onClick={onFiles}><Folder size={13} aria-hidden="true" />文件</button>
      {tasks && <button type="button" onClick={onLedger}><GitBranch size={13} aria-hidden="true" />任务{tasks.total > 0 ? ` ${tasks.done}/${tasks.total}` : ''}</button>}
    </div>
  </div>;
}
