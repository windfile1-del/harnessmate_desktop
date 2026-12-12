import {
  Activity,
  FolderOpen,
  GitBranch,
  Pin,
  Plus,
  Puzzle,
  Search,
  ShieldAlert,
  Smartphone,
  Sparkles,
  StickyNote,
  Timer,
} from 'lucide-react';
import { dispatchHmUiEvent, playCrystalSfx } from '../../lib/atmosphere';
import type { FloatingWidgetId } from './FloatingWidgets';

export function MiniDockRail({
  attentionCount,
  drawerOpen,
  openWidgets,
  onToggleDrawer,
  onPinSidebar,
  onNewSession,
  onOpenPalette,
  onJumpAttention,
  onToggleWidget,
  onOpenPluginStudio,
  onOpenPlugins,
  onOpenUsage,
  onOpenMobile,
}: {
  attentionCount: number;
  drawerOpen: boolean;
  openWidgets: Record<FloatingWidgetId, boolean>;
  onToggleDrawer: () => void;
  onPinSidebar?: () => void;
  onNewSession: () => void;
  onOpenPalette: () => void;
  onJumpAttention: () => void;
  onToggleWidget: (id: FloatingWidgetId) => void;
  onOpenPluginStudio: () => void;
  onOpenPlugins: () => void;
  onOpenUsage: () => void;
  onOpenMobile: () => void;
}) {
  return (
    <aside
      aria-label="悬浮快捷导航坞"
      data-testid="mini-dock-rail"
      className="hm-mini-dock hm-liquid-glass"
    >
      <button
        type="button"
        onClick={() => {
          playCrystalSfx('tap');
          onNewSession();
        }}
        title="新建多引擎会话 (Ctrl+N)"
        className="hm-mini-btn hm-mini-primary"
      >
        <Plus size={18} strokeWidth={2.4} />
      </button>

      <button
        type="button"
        aria-label="悬浮会话抽屉"
        aria-expanded={drawerOpen}
        aria-controls={drawerOpen ? 'hm-floating-sessions' : undefined}
        data-active={drawerOpen ? 'true' : 'false'}
        onClick={() => {
          playCrystalSfx('tap');
          onToggleDrawer();
        }}
        title="打开 / 收起悬浮会话抽屉 (Ctrl+B)"
        className="hm-mini-btn"
      >
        <FolderOpen size={17} />
      </button>

      <button
        type="button"
        onClick={() => {
          playCrystalSfx('tap');
          onOpenPalette();
        }}
        title="命令面板 (Ctrl+K)"
        className="hm-mini-btn"
      >
        <Search size={16} />
      </button>

      {attentionCount > 0 && (
        <button
          type="button"
          onClick={() => {
            playCrystalSfx('tap');
            onJumpAttention();
          }}
          title={`${attentionCount} 个待审批/待处理会话`}
          className="hm-mini-btn"
        >
          <ShieldAlert size={16} className="text-[var(--accent-star)]" />
          <span className="font-mono-code absolute top-0.5 right-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-[var(--accent-star)] px-1 text-[9.5px] font-extrabold text-[#1d1103]">
            {attentionCount}
          </span>
        </button>
      )}

      <div className="my-0.5 h-px w-6 bg-[var(--lg-border)]" />

      <button
        type="button"
        data-active={openWidgets.note ? 'true' : 'false'}
        onClick={() => {
          playCrystalSfx('tap');
          onToggleWidget('note');
        }}
        title="悬浮灵感便签 & Prompt 片段"
        className="hm-mini-btn"
      >
        <StickyNote size={16} />
      </button>

      <button
        type="button"
        data-active={openWidgets.pomo ? 'true' : 'false'}
        onClick={() => {
          playCrystalSfx('tap');
          onToggleWidget('pomo');
        }}
        title="悬浮专注番茄钟"
        className="hm-mini-btn"
      >
        <Timer size={16} />
      </button>

      <button
        type="button"
        data-active={openWidgets.telemetry ? 'true' : 'false'}
        onClick={() => {
          playCrystalSfx('tap');
          onToggleWidget('telemetry');
        }}
        title="实时上下文能量仪表盘"
        className="hm-mini-btn"
      >
        <Activity size={16} />
      </button>

      <button
        type="button"
        data-active={openWidgets.git ? 'true' : 'false'}
        onClick={() => {
          playCrystalSfx('tap');
          onToggleWidget('git');
        }}
        title="悬浮 Git & 检查点速览"
        className="hm-mini-btn"
      >
        <GitBranch size={16} />
      </button>

      <div className="my-0.5 h-px w-6 bg-[var(--lg-border)]" />

      <button
        type="button"
        onClick={() => dispatchHmUiEvent('hm:loomi-feed')}
        title="给星鼯 Loomi 投喂一颗星糖 🌟"
        className="hm-mini-btn text-[16px]"
      >
        🌟
      </button>

      <button
        type="button"
        onClick={() => {
          playCrystalSfx('tap');
          onOpenPluginStudio();
        }}
        title="进入 AI 插件开发模式（插件工坊）"
        className="hm-mini-btn"
      >
        <Sparkles size={16} className="text-[var(--accent-cyan,var(--accent-indigo))]" />
      </button>

      <button
        type="button"
        onClick={() => {
          playCrystalSfx('tap');
          onOpenPlugins();
        }}
        title="插件中心"
        className="hm-mini-btn"
      >
        <Puzzle size={16} />
      </button>

      <button
        type="button"
        onClick={() => {
          playCrystalSfx('tap');
          onOpenMobile();
        }}
        title="手机联动"
        className="hm-mini-btn"
      >
        <Smartphone size={16} />
      </button>

      {onPinSidebar && <button
        type="button"
        onClick={() => {
          playCrystalSfx('tap');
          onPinSidebar();
        }}
        title="固定左侧完整侧边栏"
        className="hm-mini-btn"
      >
        <Pin size={14.5} />
      </button>}
    </aside>
  );
}
