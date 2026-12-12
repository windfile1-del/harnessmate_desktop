import type { Session } from '@harnessmate/protocol';
import {
  Columns2,
  Compass,
  LayoutGrid,
  MessageSquare,
  PanelLeft,
  Plus,
  Search,
  Sparkles,
  Volume2,
  VolumeX,
  Wrench,
  X,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import {
  ATMOSPHERES,
  applyAtmosphereToDocument,
  dispatchHmUiEvent,
  getSavedAtmosphere,
  getSavedParticleLevel,
  getSavedSfxEnabled,
  playCrystalSfx,
  setSavedParticleLevel,
  setSavedSfxEnabled,
  subscribeAtmosphere,
  type AtmosphereId,
  type ParticleLevel,
} from '../../lib/atmosphere';
import { BrandIcon, inferBrandKind, StarLoomCrest } from '../BrandMark';

export type SpatialMode = 'focus' | 'mission' | 'workbench' | 'studio';

const PARTICLE_ORDER: ParticleLevel[] = ['rich', 'soft', 'off'];
const PARTICLE_LABEL: Record<ParticleLevel, string> = {
  rich: '粒子: 丰富',
  soft: '粒子: 轻柔',
  off: '粒子: 静态',
};

export function TopDeck({
  sessions,
  openTabIds,
  selectedSessionId,
  spatialMode,
  splitOpen,
  sidebarCollapsed,
  onToggleSidebar,
  onToggleSplit,
  onGoHome,
  onSelectTab,
  onCloseTab,
  onNewSession,
  onSpatialModeChange,
  onOpenPalette,
  onThemeSynced,
  endControls,
}: {
  sessions: Session[];
  openTabIds: string[];
  selectedSessionId: string | null;
  spatialMode: SpatialMode;
  splitOpen: boolean;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  onToggleSplit: () => void;
  onGoHome: () => void;
  onSelectTab: (sessionId: string) => void;
  onCloseTab: (sessionId: string) => void;
  onNewSession: () => void;
  onSpatialModeChange: (mode: SpatialMode) => void;
  onOpenPalette: () => void;
  onThemeSynced?: (baseTheme: 'dark' | 'light') => void;
  endControls?: ReactNode;
}) {
  const [atmosphere, setAtmosphere] = useState<AtmosphereId>(getSavedAtmosphere);
  const [particles, setParticles] = useState<ParticleLevel>(getSavedParticleLevel);
  const [sfxEnabled, setSfxEnabled] = useState<boolean>(getSavedSfxEnabled);

  useEffect(() => {
    return subscribeAtmosphere(() => {
      setAtmosphere(getSavedAtmosphere());
      setParticles(getSavedParticleLevel());
      setSfxEnabled(getSavedSfxEnabled());
    });
  }, []);

  const sessionMap = new Map(sessions.map((s) => [s.id, s]));
  const openTabs = openTabIds
    .map((id) => sessionMap.get(id))
    .filter((s): s is Session => Boolean(s));

  const modeIdx =
    spatialMode === 'focus'
      ? 0
      : spatialMode === 'mission'
        ? 1
        : spatialMode === 'workbench'
          ? 2
          : 3;

  return (
    <header className="hm-top-deck app-drag" data-testid="shell-top-deck">
      {/* Left: Sidebar Toggle + Brand + Live Open Session Tabs */}
      <div className="hm-deck-sessions app-no-drag flex min-w-0 items-center gap-2">
        <button
          type="button"
          onClick={() => {
            playCrystalSfx('tap');
            onToggleSidebar();
          }}
          title={sidebarCollapsed ? '展开左侧边栏 (Ctrl+B)' : '收起为悬浮迷你 Dock (Ctrl+B)'}
          aria-label="切换左侧栏"
          className="hm-liquid-pill grid h-8 w-8 shrink-0 cursor-pointer place-items-center rounded-full text-[var(--text-secondary)] transition-transform hover:scale-105 hover:text-[var(--text-primary)]"
        >
          <PanelLeft size={14.5} />
        </button>

        <button
          type="button"
          onClick={() => {
            playCrystalSfx('tap');
            onGoHome();
          }}
          title="回到星织工作台首页"
          className="hm-liquid-pill hidden h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full pr-3 pl-1.5 text-[12px] font-bold text-[var(--text-primary)] transition-transform hover:scale-[1.03] sm:inline-flex"
        >
          <StarLoomCrest size={20} />
          <span>HarnessMate</span>
        </button>

        <div className="hm-tab-strip hm-liquid-pill min-w-0">
          {openTabs.map((s) => {
            const active = s.id === selectedSessionId && spatialMode !== 'mission';
            const isApproval = s.status === 'awaiting_approval' || s.pendingApprovalCount > 0;
            const isRunning = s.status === 'running';
            return (
              <div
                key={s.id}
                role="tab"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                    e.preventDefault(); onSelectTab(s.id);
                  }
                }}
                aria-selected={active}
                data-active={active ? 'true' : 'false'}
                className="hm-session-tab group"
                onClick={() => {
                  playCrystalSfx('tap');
                  onSelectTab(s.id);
                }}
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${isRunning || isApproval ? 'animate-pulse-halo' : ''}`}
                  style={{
                    backgroundColor: isApproval
                      ? 'var(--accent-star)'
                      : isRunning
                        ? 'var(--accent-emerald)'
                        : s.status === 'error'
                          ? 'var(--accent-rose)'
                          : 'var(--accent-indigo)',
                  }}
                />
                <BrandIcon
                  brand={inferBrandKind({
                    model: s.actualModel ?? s.model,
                    harnessKind: s.harnessKind,
                    harnessId: s.harnessId,
                  })}
                  size={12.5}
                />
                <span className="max-w-[120px] truncate">{s.title}</span>
                {s.pendingApprovalCount > 0 && (
                  <span className="font-mono-code text-[10px] font-bold text-[var(--accent-star)]">
                    {s.pendingApprovalCount}
                  </span>
                )}
                <button
                  type="button"
                  aria-label={`关闭标签 ${s.title}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseTab(s.id);
                  }}
                  className="ml-0.5 rounded-full p-0.5 opacity-55 hover:bg-[var(--bg-hover)] hover:opacity-100"
                >
                  <X size={10.5} />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            onClick={() => {
              playCrystalSfx('tap');
              onNewSession();
            }}
            title="新建多引擎会话 (Ctrl+N)"
            aria-label="新建会话标签"
            className="grid h-6 w-6 shrink-0 cursor-pointer place-items-center rounded-full text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Plus size={13} />
          </button>
        </div>
      </div>

      {/* Center: 3-Mode Liquid Lens Spatial Dynamic Island */}
      <nav aria-label="空间视图模式" className="hm-mode-island hm-liquid-pill app-no-drag">
        <div
          className="hm-mode-pill-bg"
          style={{ transform: `translateX(calc(${modeIdx} * (100% + 2px)))` }}
        />
        <button
          type="button"
          aria-pressed={spatialMode === 'focus'}
          data-active={spatialMode === 'focus' ? 'true' : 'false'}
          onClick={() => {
            playCrystalSfx('tap');
            onSpatialModeChange('focus');
          }}
          className="hm-mode-btn"
        >
          <MessageSquare size={12.5} />
          <span>专注对话</span>
        </button>
        <button
          type="button"
          aria-pressed={spatialMode === 'mission'}
          data-active={spatialMode === 'mission' ? 'true' : 'false'}
          onClick={() => {
            playCrystalSfx('tap');
            onSpatialModeChange('mission');
          }}
          className="hm-mode-btn"
        >
          <LayoutGrid size={12.5} />
          <span>并行总控</span>
        </button>
        <button
          type="button"
          aria-pressed={spatialMode === 'workbench'}
          data-active={spatialMode === 'workbench' ? 'true' : 'false'}
          onClick={() => {
            playCrystalSfx('tap');
            onSpatialModeChange('workbench');
          }}
          className="hm-mode-btn"
        >
          <Wrench size={12.5} />
          <span>代码工作台</span>
        </button>
        <button
          type="button"
          data-testid="enter-plugin-studio-mode"
          aria-pressed={spatialMode === 'studio'}
          data-active={spatialMode === 'studio' ? 'true' : 'false'}
          onClick={() => {
            playCrystalSfx('tap');
            onSpatialModeChange('studio');
          }}
          title="进入专属 AI 插件开发模式：自动注入 SDK & Skills，AI 全自动编写、验证、打包并热加载"
          className="hm-mode-btn"
        >
          <Sparkles size={12.5} />
          <span>插件工坊</span>
        </button>
      </nav>

      {/* Right: Split, Particles, Radial Wheel, Palette, 4-Atmosphere Switcher, SFX */}
      <div className="hm-deck-actions app-no-drag flex items-center justify-end gap-1.5">
        {endControls}
        <button
          type="button"
          data-testid="toggle-split-view"
          onClick={() => {
            playCrystalSfx('tap');
            onToggleSplit();
          }}
          aria-label="分屏"
          aria-pressed={splitOpen}
          title="一键左右双开分屏，同时对比/运行两个会话"
          className={`hm-liquid-pill inline-flex h-8 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] font-semibold transition-all hover:text-[var(--text-primary)] ${
            splitOpen
              ? 'bg-[var(--bg-active)] text-[var(--text-primary)] ring-1 ring-[var(--lg-border-strong)]'
              : 'text-[var(--text-secondary)]'
          }`}
        >
          <Columns2 size={12.5} className={splitOpen ? 'text-[var(--accent-cyan,var(--accent-indigo))]' : ''} />
          <span className="hidden md:inline">分屏</span>
        </button>

        <button
          type="button"
          onClick={() => {
            const next = PARTICLE_ORDER[(PARTICLE_ORDER.indexOf(particles) + 1) % PARTICLE_ORDER.length] ?? 'rich';
            setSavedParticleLevel(next);
            playCrystalSfx('tap');
          }}
          title="切换背景星尘粒子密度（丰富 / 轻柔 / 静态）"
          className="hm-liquid-pill hidden h-8 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] xl:inline-flex"
        >
          <Sparkles size={12} className="text-[var(--accent-cyan,var(--accent-indigo))]" />
          <span>{PARTICLE_LABEL[particles]}</span>
        </button>

        <button
          type="button"
          data-hm-radial-toggle=""
          aria-label="星轮"
          aria-haspopup="menu"
          onClick={() => dispatchHmUiEvent('hm:open-radial')}
          title="打开星轨快捷轮盘（也可在空白处右键或 Alt+Space）"
          className="hm-liquid-pill hidden h-8 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] lg:inline-flex"
        >
          <Compass size={12.5} />
          <span>星轮</span>
        </button>

        <button
          type="button"
          onClick={() => {
            playCrystalSfx('tap');
            onOpenPalette();
          }}
          aria-label="全局命令面板"
          title="全局命令面板 (Ctrl+K)"
          className="hm-liquid-pill inline-flex h-8 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        >
          <Search size={12} />
          <span className="font-mono-code hidden sm:inline">⌘K</span>
        </button>

        <div className="hm-liquid-pill inline-flex items-center gap-0.5 rounded-full p-0.5" role="group" aria-label="液态玻璃氛围主题">
          {ATMOSPHERES.map((item) => {
            const active = atmosphere === item.id;
            return (
              <button
                key={item.id}
                type="button"
                title={`液态玻璃氛围：${item.label}`}
                aria-label={`切换到${item.label}主题`}
                aria-pressed={active}
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const meta = applyAtmosphereToDocument(item.id, {
                    x: rect.left + rect.width / 2,
                    y: rect.top + rect.height / 2,
                  });
                  playCrystalSfx('tap');
                  onThemeSynced?.(meta.baseTheme);
                }}
                className={`grid h-6 w-6 cursor-pointer place-items-center rounded-full text-[12px] transition-transform hover:scale-110 ${
                  active ? 'bg-[var(--bg-active)] ring-1 ring-[var(--lg-border-strong)]' : ''
                }`}
              >
                {item.icon}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => {
            const next = !sfxEnabled;
            setSavedSfxEnabled(next);
            if (next) playCrystalSfx('purr');
          }}
          title={sfxEnabled ? '关闭水晶微交互音效' : '开启水晶微交互音效'}
          aria-label="切换微交互音效"
          className="hm-liquid-pill grid h-8 w-8 cursor-pointer place-items-center rounded-full text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        >
          {sfxEnabled ? <Volume2 size={13.5} className="text-[var(--accent-emerald)]" /> : <VolumeX size={13.5} />}
        </button>
      </div>
    </header>
  );
}
