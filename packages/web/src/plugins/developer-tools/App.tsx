import type { DeveloperTaskV1, HarnessInfo, HarnessModelInfo, ReasoningEffort, TurnOptionValue } from '@harnessmate/protocol';
import {
  ArrowUp,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  FolderOpen,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Square,
  Wand2,
  X,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { daemonApi } from '../../api/client';
import { BrandIcon, inferBrandKind } from '../../components/BrandMark';
import { sanitizeTraitValues, TraitsPicker } from '../../components/TraitsPicker';
import { resolveHarnessOptionDescriptors } from '../../lib/harness-meta';
import type { TrustedModulePageBridge } from '../../slots/TrustedPluginModuleHost';
import { useManagementStore } from '../management/store';

interface DevPluginSummary {
  id: string;
  instanceId: string;
  name: string;
  version: string;
  description?: string;
  enabled: boolean;
  runtimeState?: string;
  devSourceDir?: string;
  loadError?: string | null;
  pages: Array<{ instanceId: string; pageId: string; title: string }>;
  inspectorTabs: Array<{ instanceId: string; slotId: string; title: string }>;
}

interface DeploymentInfo {
  installedId: string;
  instanceId: string;
  dirPath: string;
  hotReloadReady: boolean;
  enabled: boolean;
  runtimeState?: string;
  loadError?: string | null;
  autoGrantedPermissions?: string[];
  pendingHighRiskPermissions?: string[];
  previewPages?: Array<{ instanceId: string; pageId: string; title: string }>;
  inspectorTabs?: Array<{ instanceId: string; slotId: string; title: string }>;
  statusbarItems?: Array<{ instanceId: string; slotId: string; title: string }>;
}

const STARTER_IDEAS = [
  {
    emoji: '🍅',
    title: '番茄专注计时页',
    subtitle: '25/5 分钟切换、进度环与今日打卡',
    prompt:
      '做一个番茄专注计时与任务打卡页面，支持 25/5 分钟切换、环形进度动画、今日完成统计和本地自动保存，界面简洁美观。',
  },
  {
    emoji: '📚',
    title: '常用提示词灵感库',
    subtitle: '分类收藏提示词，一键填入对话',
    prompt:
      '做一个常用 Prompt 提示词管理页，支持新增、编辑、搜索和分类收藏，点击「填入对话」可直接写进聊天输入框。',
  },
  {
    emoji: '⚡',
    title: '右侧效率速记板',
    subtitle: '随手记待办与进度条，随时呼出',
    prompt:
      '做一个右侧边栏效率速记板（inspector.tabs），支持快速添加待办清单、勾选完成、进度条统计与本地持久化。',
  },
  {
    emoji: '🎯',
    title: '项目里程碑倒计时',
    subtitle: '多个目标截止日期卡片与优先级',
    prompt:
      '做一个项目里程碑倒计时工作页，支持添加多个截止日期卡片、实时倒计时、优先级标签和本地保存。',
  },
];

function stageDescription(stage: string | undefined): { label: string; stepIndex: number } {
  if (!stage || stage === 'injecting_skills') {
    return { label: '正在准备插件开发规范…', stepIndex: 1 };
  }
  if (stage === 'generating') {
    return { label: 'AI 正在编写插件界面与功能代码…', stepIndex: 2 };
  }
  if (stage.startsWith('repairing')) {
    return { label: '检测到细节需要修正，AI 正在自动修复…', stepIndex: 2 };
  }
  if (stage === 'verifying') {
    return { label: '正在自动执行安全审计与沙箱运行测试…', stepIndex: 3 };
  }
  if (stage === 'deploying_hot_reload') {
    return { label: '测试通过！正在自动打包安装并热加载…', stepIndex: 4 };
  }
  return { label: 'AI 正在制作插件…', stepIndex: 2 };
}

function getTaskString(task: DeveloperTaskV1, key: string): string | undefined {
  const val = task.result?.[key];
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

function getTaskDeployment(task: DeveloperTaskV1): DeploymentInfo | undefined {
  const dep = task.result?.deployment;
  return dep && typeof dep === 'object' ? (dep as DeploymentInfo) : undefined;
}

function getTaskFiles(task: DeveloperTaskV1): string[] {
  const files = task.result?.files;
  if (!files || typeof files !== 'object') return [];
  return Object.keys(files as Record<string, unknown>);
}

function getTaskPluginTitle(task: DeveloperTaskV1): string {
  const manifest = task.result?.manifest as { name?: unknown; id?: unknown } | undefined;
  if (typeof manifest?.name === 'string' && manifest.name.trim()) return manifest.name.trim();
  const dep = getTaskDeployment(task);
  if (dep?.installedId) return dep.installedId;
  if (typeof manifest?.id === 'string' && manifest.id.trim()) return manifest.id.trim();
  return '新插件';
}

type OpenMenu = null | 'harness' | 'model' | 'workspace' | 'myPlugins';

export function DeveloperToolsApp({ bridge }: { bridge: TrustedModulePageBridge }) {
  const {
    plugins,
    workspaces,
    harnesses,
    selectedWorkspaceId: storeWorkspaceId,
    refreshPlugins,
    refreshHarnesses,
  } = useManagementStore();

  const [tasks, setTasks] = useState<DeveloperTaskV1[]>([]);
  const [devPlugins, setDevPlugins] = useState<DevPluginSummary[]>([]);
  const [prompt, setPrompt] = useState('');
  const [iteratePluginId, setIteratePluginId] = useState<string>('');
  const [selectedHarnessId, setSelectedHarnessId] = useState<string>('');
  const [selectedModelId, setSelectedModelId] = useState<string>('');
  const [traitValues, setTraitValues] = useState<Record<string, TurnOptionValue>>({});
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>('');
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const [modelSearch, setModelSearch] = useState('');
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [clearedBefore, setClearedBefore] = useState<number>(0);

  const activeTaskIdRef = useRef<string | null>(null);
  const handledCompletedTaskRef = useRef<string | null>(null);
  const rootRef = useRef<HTMLElement>(null);
  const streamEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const modelSearchRef = useRef<HTMLInputElement>(null);

  activeTaskIdRef.current = activeTaskId;

  // Auto-select default ready harness and its default model
  useEffect(() => {
    if (!selectedHarnessId && harnesses.length > 0) {
      const ready = harnesses.find((h) => h.health === 'ready') ?? harnesses[0];
      if (ready) {
        setSelectedHarnessId(ready.id);
        setSelectedModelId(ready.defaultModelId ?? '');
      }
    }
  }, [harnesses, selectedHarnessId]);

  // Auto-select active or first workspace silently
  useEffect(() => {
    if (!selectedWorkspaceId && workspaces.length > 0) {
      const preferred = storeWorkspaceId
        ? workspaces.find((w) => w.id === storeWorkspaceId)
        : undefined;
      setSelectedWorkspaceId((preferred ?? workspaces[0])!.id);
    }
  }, [workspaces, selectedWorkspaceId, storeWorkspaceId]);

  const activeHarness: HarnessInfo | undefined = useMemo(
    () => harnesses.find((h) => h.id === selectedHarnessId) ?? harnesses[0],
    [harnesses, selectedHarnessId],
  );

  const harnessModels: HarnessModelInfo[] = useMemo(
    () => activeHarness?.models ?? [],
    [activeHarness],
  );

  const activeModel: HarnessModelInfo | undefined = useMemo(
    () => harnessModels.find((m) => m.id === selectedModelId),
    [harnessModels, selectedModelId],
  );

  const traitDescriptors = useMemo(
    () => resolveHarnessOptionDescriptors(activeHarness ?? null, selectedModelId || activeHarness?.defaultModelId || null),
    [activeHarness, selectedModelId],
  );

  const effectiveTraitValues = useMemo(
    () => sanitizeTraitValues(traitDescriptors, traitValues),
    [traitDescriptors, traitValues],
  );

  const handleTraitChange = useCallback((key: string, value: TurnOptionValue | null) => {
    setTraitValues((prev) => {
      const next = { ...prev };
      if (value === null) delete next[key];
      else next[key] = value;
      return next;
    });
  }, []);

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.id === selectedWorkspaceId) ?? workspaces[0],
    [workspaces, selectedWorkspaceId],
  );

  const iteratePlugin = useMemo(
    () => devPlugins.find((p) => p.id === iteratePluginId),
    [devPlugins, iteratePluginId],
  );

  // Close popovers on outside click or Escape
  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-forge-popover]') || target?.closest('[data-forge-trigger]')) return;
      setOpenMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenMenu(null);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [openMenu]);

  useEffect(() => {
    if (openMenu === 'model') {
      setModelSearch('');
      setTimeout(() => modelSearchRef.current?.focus(), 20);
    }
  }, [openMenu]);

  // Auto-grow textarea cleanly like normal chat
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(160, Math.max(44, el.scrollHeight))}px`;
  }, [prompt]);

  const loadDevPlugins = useCallback(() => {
    void daemonApi
      .developerRoute<{ devPlugins?: DevPluginSummary[] }>('/skills', undefined, bridge.instanceId)
      .then((res) => {
        if (Array.isArray(res.devPlugins)) setDevPlugins(res.devPlugins);
      })
      .catch(() => {});
  }, [bridge.instanceId]);

  useEffect(() => {
    loadDevPlugins();
  }, [loadDevPlugins, plugins.length]);

  // If opened with an editing plugin context, switch straight into modifying it
  useEffect(() => {
    const editing = bridge.props.editing as { manifest?: { id?: unknown } } | undefined;
    const editId = typeof editing?.manifest?.id === 'string' ? editing.manifest.id : '';
    if (editId && devPlugins.some((p) => p.id === editId)) {
      setIteratePluginId(editId);
    }
  }, [bridge.props.editing, devPlugins]);

  // Poll developer tasks & automatically cancel in-flight work on page close
  useEffect(() => {
    let alive = true;
    const poll = () =>
      void daemonApi
        .developerRoute<{ tasks: DeveloperTaskV1[] }>('/tasks', undefined, bridge.instanceId)
        .then((r) => {
          if (!alive) return;
          setTasks(r.tasks);
          const curId = activeTaskIdRef.current;
          if (curId) {
            const cur = r.tasks.find((t) => t.taskId === curId);
            if (cur && cur.status !== 'running' && cur.status !== 'queued') {
              activeTaskIdRef.current = null;
              if (handledCompletedTaskRef.current !== curId) {
                handledCompletedTaskRef.current = curId;
                void refreshPlugins();
                loadDevPlugins();
                const dep = getTaskDeployment(cur);
                if (cur.status === 'completed' && dep?.installedId) {
                  setIteratePluginId(dep.installedId);
                }
              }
            }
          }
        })
        .catch(() => {});
    poll();
    const timer = setInterval(poll, 1400);
    return () => {
      alive = false;
      clearInterval(timer);
      const curId = activeTaskIdRef.current;
      if (curId) {
        void daemonApi
          .developerRoute(
            `/tasks/${curId}/cancel`,
            { method: 'POST', body: JSON.stringify({ reason: 'page_close' }) },
            bridge.instanceId,
          )
          .catch(() => {});
      }
    };
  }, [bridge.instanceId, loadDevPlugins, refreshPlugins]);

  const visibleTasks = useMemo(
    () =>
      [...tasks]
        .filter((t) => t.createdAt >= clearedBefore)
        .sort((a, b) => a.createdAt - b.createdAt),
    [tasks, clearedBefore],
  );

  const runningTask = useMemo(
    () =>
      (activeTaskId ? tasks.find((t) => t.taskId === activeTaskId && (t.status === 'running' || t.status === 'queued')) : undefined) ??
      tasks.find((t) => t.status === 'running' || t.status === 'queued'),
    [tasks, activeTaskId],
  );

  const isGenerating = Boolean(runningTask) || submitting;

  // Scroll smoothly to bottom as conversation progresses
  useEffect(() => {
    if (visibleTasks.length > 0) {
      streamEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [visibleTasks.length, runningTask?.updatedAt]);

  const handleSelectHarness = (harness: HarnessInfo) => {
    setSelectedHarnessId(harness.id);
    setSelectedModelId(harness.defaultModelId ?? '');
    setTraitValues({});
    setOpenMenu(null);
  };

  const handleRefreshAll = async () => {
    setRefreshingModels(true);
    try {
      await Promise.allSettled([refreshPlugins(), refreshHarnesses()]);
      loadDevPlugins();
    } finally {
      setRefreshingModels(false);
    }
  };

  const sendForgeMessage = async (textOverride?: string, targetPluginOverride?: string) => {
    const trimmed = (textOverride ?? prompt).trim();
    if (!trimmed || isGenerating) return;

    if (!activeHarness) {
      setError('当前没有可用的 AI 引擎，请先在插件中心启用或配置一个引擎。');
      return;
    }
    if (!activeWorkspace) {
      setError('请先添加一个工作区，再开始制作插件。');
      return;
    }

    const effectiveIterateId = targetPluginOverride !== undefined ? targetPluginOverride : iteratePluginId;
    const rawEffort = effectiveTraitValues.reasoningEffort;
    const reasoningEffort = typeof rawEffort === 'string' && rawEffort ? (rawEffort as ReasoningEffort) : undefined;
    const turnOptions = Object.keys(effectiveTraitValues).length > 0 ? effectiveTraitValues : undefined;
    setError('');
    setSubmitting(true);
    if (textOverride === undefined) setPrompt('');

    const taskId = `forge_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    try {
      const resp = await daemonApi.developerRoute<{ task: DeveloperTaskV1 }>(
        '/tasks',
        {
          method: 'POST',
          body: JSON.stringify({
            taskId,
            kind: 'generate',
            autoDeploy: true,
            iteratePluginId: effectiveIterateId || undefined,
            closePolicy: 'cancel',
            input: {
              description: trimmed,
              harnessId: activeHarness.id,
              model: selectedModelId || undefined,
              ...(reasoningEffort ? { reasoningEffort } : {}),
              ...(turnOptions ? { turnOptions } : {}),
              workspaceId: activeWorkspace.id,
              tier: effectiveIterateId ? 'tier2' : 'auto',
              maxAttempts: 3,
            },
          }),
        },
        bridge.instanceId,
      );
      handledCompletedTaskRef.current = null;
      setActiveTaskId(resp.task.taskId);
      setTasks((prev) => [...prev.filter((t) => t.taskId !== resp.task.taskId), resp.task]);
    } catch (err) {
      if (textOverride === undefined) setPrompt(trimmed);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleStop = async () => {
    if (!runningTask) return;
    await daemonApi
      .developerRoute(
        `/tasks/${runningTask.taskId}/cancel`,
        { method: 'POST', body: JSON.stringify({ reason: 'user_cancel' }) },
        bridge.instanceId,
      )
      .catch(() => {});
  };

  const handleStartNewConversation = () => {
    if (isGenerating) return;
    setClearedBefore(Date.now());
    setIteratePluginId('');
    setError('');
    setOpenMenu(null);
    textareaRef.current?.focus();
  };

  const handleOpenPluginPage = (instanceId: string, pageId: string) => {
    setOpenMenu(null);
    void bridge.navigate({
      target: { kind: 'page', instanceId, pageId },
      placement: 'primary',
    });
  };

  const handleOpenInspectorTab = (instanceId: string, slotId: string) => {
    setOpenMenu(null);
    void bridge.navigate({
      target: { kind: 'panel', pageId: 'plugins', slotId: `${instanceId}:${slotId}` },
      context: { tab: 'plugins', panelKey: `${instanceId}:${slotId}` },
      placement: 'drawer',
    });
  };

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (!q) return harnessModels;
    return harnessModels.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        m.displayName.toLowerCase().includes(q) ||
        (m.description ?? '').toLowerCase().includes(q) ||
        (m.group ?? '').toLowerCase().includes(q),
    );
  }, [harnessModels, modelSearch]);

  const groupedModels = useMemo(() => {
    const groups = new Map<string, HarnessModelInfo[]>();
    for (const m of filteredModels) {
      const key = m.group ?? '';
      const arr = groups.get(key) ?? [];
      arr.push(m);
      groups.set(key, arr);
    }
    return [...groups.entries()];
  }, [filteredModels]);

  const harnessBrand = inferBrandKind({
    harnessKind: activeHarness?.kind,
    label: activeHarness?.displayName,
    harnessId: activeHarness?.id,
  });

  const modelBrand = inferBrandKind({
    model: activeModel?.id || activeModel?.displayName || selectedModelId || activeHarness?.defaultModelId,
    harnessKind: activeHarness?.kind,
    label: activeHarness?.displayName,
    harnessId: activeHarness?.id,
  });

  const modelButtonLabel =
    activeModel?.displayName ||
    selectedModelId ||
    (activeHarness?.defaultModelId
      ? harnessModels.find((m) => m.id === activeHarness.defaultModelId)?.displayName ?? activeHarness.defaultModelId
      : '默认模型');

  return (
    <section
      ref={rootRef}
      className="hm-developer flex h-full max-h-full min-h-0 flex-1 flex-col overflow-hidden text-sm"
      data-developer-instance={bridge.instanceId}
    >
      {/* Minimal Top Bar */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[var(--lg-border)] px-4 sm:px-6">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]">
            <Sparkles size={14} />
          </span>
          <h1 className="truncate text-[14px] font-bold text-[var(--text-primary)]">AI 插件工坊</h1>

          {iteratePluginId ? (
            <span className="inline-flex max-w-[240px] items-center gap-1.5 rounded-full border border-[var(--border-focus)] bg-[var(--accent-indigo-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--accent-indigo)]">
              <Wand2 size={11} className="shrink-0" />
              <span className="truncate">正在修改：{iteratePlugin?.name ?? iteratePluginId}</span>
              <button
                type="button"
                aria-label="切换为新做插件"
                title="切换为新做插件"
                onClick={() => setIteratePluginId('')}
                className="ml-0.5 cursor-pointer rounded-full p-0.5 hover:bg-[var(--accent-indigo)]/15"
              >
                <X size={11} />
              </button>
            </span>
          ) : (
            <span className="hidden rounded-full bg-[var(--bg-elevated)] px-2.5 py-0.5 text-[11px] text-[var(--text-muted)] sm:inline-flex">
              对话式自动制作 & 热加载
            </span>
          )}
        </div>

        <div className="relative flex shrink-0 items-center gap-1.5">
          {/* My Plugins Popover Trigger */}
          <button
            type="button"
            data-forge-trigger="myPlugins"
            onClick={() => setOpenMenu((m) => (m === 'myPlugins' ? null : 'myPlugins'))}
            className="hm-ui-button inline-flex cursor-pointer items-center gap-1.5 px-3 py-1.5 text-[12px]"
          >
            <Layers size={13} className="text-[var(--accent-indigo)]" />
            <span>我的插件</span>
            {devPlugins.length > 0 && (
              <span className="rounded-full bg-[var(--accent-indigo-soft)] px-1.5 py-0.2 text-[10.5px] font-semibold text-[var(--accent-indigo)]">
                {devPlugins.length}
              </span>
            )}
          </button>

          {visibleTasks.length > 0 && (
            <button
              type="button"
              disabled={isGenerating}
              onClick={handleStartNewConversation}
              className="hm-ui-button inline-flex cursor-pointer items-center gap-1 px-2.5 py-1.5 text-[12px] disabled:opacity-45"
              title="开启新插件对话"
            >
              <Plus size={13} />
              <span className="hidden sm:inline">新做插件</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => void handleRefreshAll()}
            title="刷新模型与插件状态"
            className="hm-ui-button inline-flex h-8 w-8 cursor-pointer items-center justify-center p-0"
          >
            <RefreshCw size={13} className={refreshingModels ? 'animate-spin' : ''} />
          </button>

          {/* My Plugins Popover */}
          {openMenu === 'myPlugins' && (
            <div
              data-forge-popover="myPlugins"
              className="hm-liquid-popover absolute right-0 top-10 z-40 w-[330px] rounded-2xl border border-[var(--lg-border-strong)] p-3 shadow-2xl"
              style={{ background: 'var(--bg-surface-solid)' }}
            >
              <div className="mb-2 flex items-center justify-between px-1">
                <span className="text-[12px] font-bold text-[var(--text-primary)]">
                  我的热重载插件 ({devPlugins.length})
                </span>
                <button
                  type="button"
                  onClick={() => setOpenMenu(null)}
                  className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X size={13} />
                </button>
              </div>
              {devPlugins.length === 0 ? (
                <div className="rounded-xl bg-[var(--code-bg)] px-3 py-5 text-center text-[12px] text-[var(--text-muted)]">
                  还没有制作好的插件，直接在下方发消息让 AI 帮你做一个吧。
                </div>
              ) : (
                <div className="max-h-[320px] space-y-2 overflow-y-auto pr-0.5">
                  {devPlugins.map((dp) => (
                    <div
                      key={dp.id}
                      className="rounded-xl border border-[var(--lg-border)] bg-[var(--code-bg)] p-2.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
                            {dp.name}
                          </div>
                          <div className="font-mono-code truncate text-[10.5px] text-[var(--text-muted)]">
                            {dp.id} · v{dp.version}
                          </div>
                        </div>
                        <span
                          className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium"
                          style={{
                            backgroundColor: dp.enabled ? 'var(--accent-emerald-soft)' : 'var(--bg-elevated)',
                            color: dp.enabled ? 'var(--accent-emerald)' : 'var(--text-muted)',
                          }}
                        >
                          {dp.enabled ? '已生效' : '未启用'}
                        </span>
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        {dp.pages.map((p) => (
                          <button
                            key={`${p.instanceId}:${p.pageId}`}
                            type="button"
                            onClick={() => handleOpenPluginPage(p.instanceId, p.pageId)}
                            className="hm-ui-button inline-flex cursor-pointer items-center gap-1 px-2.5 py-1 text-[11px]"
                          >
                            <span>打开</span>
                            <ArrowUpRight size={11} />
                          </button>
                        ))}
                        {dp.inspectorTabs.map((t) => (
                          <button
                            key={`${t.instanceId}:${t.slotId}`}
                            type="button"
                            onClick={() => handleOpenInspectorTab(t.instanceId, t.slotId)}
                            className="hm-ui-button inline-flex cursor-pointer items-center gap-1 px-2.5 py-1 text-[11px]"
                          >
                            <span>打开侧栏</span>
                            <ArrowUpRight size={11} />
                          </button>
                        ))}
                        <button
                          type="button"
                          onClick={() => {
                            setIteratePluginId(dp.id);
                            setOpenMenu(null);
                            textareaRef.current?.focus();
                          }}
                          className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[var(--accent-indigo-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-indigo)] hover:opacity-90"
                        >
                          <Wand2 size={11} />
                          <span>让 AI 修改</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </header>

      {/* Main Conversational Message Stream */}
      <div className="flex-1 overflow-y-auto px-4 py-6 sm:px-6">
        <div className="mx-auto flex w-full max-w-[820px] flex-col gap-5">
          {visibleTasks.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-10 text-center sm:py-16">
              <div className="mb-4 inline-flex h-14 w-14 items-center justify-center rounded-3xl bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)] shadow-sm">
                <Sparkles size={26} />
              </div>
              <h2 className="text-[20px] font-bold tracking-tight text-[var(--text-primary)]">
                {iteratePlugin
                  ? `想怎么改造「${iteratePlugin.name}」？`
                  : '告诉我你想做什么插件'}
              </h2>
              <p className="mt-2 max-w-[480px] text-[13px] leading-relaxed text-[var(--text-secondary)]">
                像平时聊天一样说出你的想法就行。AI 会自动写代码、做安全检查、打包安装并热加载，做好直接点开用。
              </p>

              {!iteratePluginId && (
                <div className="mt-7 grid w-full max-w-[680px] grid-cols-1 gap-2.5 text-left sm:grid-cols-2">
                  {STARTER_IDEAS.map((idea) => (
                    <button
                      key={idea.title}
                      type="button"
                      disabled={isGenerating}
                      onClick={() => {
                        setPrompt(idea.prompt);
                        textareaRef.current?.focus();
                      }}
                      className="group cursor-pointer rounded-2xl border border-[var(--lg-border)] bg-[var(--bg-surface)]/80 p-3.5 transition-all hover:-translate-y-0.5 hover:border-[var(--border-focus)] hover:bg-[var(--bg-elevated)]"
                    >
                      <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--text-primary)]">
                        <span>{idea.emoji}</span>
                        <span>{idea.title}</span>
                      </div>
                      <div className="mt-1 text-[11.5px] text-[var(--text-muted)]">
                        {idea.subtitle}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            visibleTasks.map((task) => {
              const userPrompt =
                getTaskString(task, 'prompt') ??
                (getTaskString(task, 'iteratePluginId')
                  ? `修改插件 ${getTaskString(task, 'iteratePluginId')}`
                  : '制作一个新插件');
              const taskHarnessId = getTaskString(task, 'harnessId');
              const taskModel = getTaskString(task, 'model');
              const taskIterateId = getTaskString(task, 'iteratePluginId');
              const taskHarness = harnesses.find((h) => h.id === taskHarnessId);
              const taskStage = getTaskString(task, 'stage');
              const deployment = getTaskDeployment(task);
              const pluginTitle = getTaskPluginTitle(task);
              const generatedFiles = getTaskFiles(task);
              const stageInfo = stageDescription(taskStage);
              const isTaskRunning = task.status === 'running' || task.status === 'queued';
              const taskBrand = inferBrandKind({
                model: taskModel,
                harnessKind: taskHarness?.kind,
                label: taskHarness?.displayName,
                harnessId: taskHarnessId,
              });

              return (
                <div key={task.taskId} className="space-y-3">
                  {/* User Message Bubble (right) */}
                  <div className="flex flex-col items-end gap-1">
                    <div className="max-w-[85%] rounded-2xl rounded-br-md border border-[var(--border-focus)]/35 bg-[var(--accent-indigo-soft)] px-4 py-2.5 text-[13.5px] leading-relaxed whitespace-pre-wrap text-[var(--text-primary)]">
                      {userPrompt}
                    </div>
                    <div className="flex items-center gap-1.5 px-1 text-[11px] text-[var(--text-muted)]">
                      {(taskHarness || taskModel) && (
                        <span className="inline-flex items-center gap-1">
                          <BrandIcon brand={taskBrand} size={12} />
                          <span>{taskHarness?.displayName ?? taskHarnessId}</span>
                          {taskModel && <span>· {taskModel}</span>}
                        </span>
                      )}
                      {taskIterateId && (
                        <span className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.2 text-[10px]">
                          修改 {taskIterateId}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* AI Assistant Bubble (left) */}
                  <div className="flex items-start gap-3">
                    <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-[var(--bg-elevated)] text-[var(--accent-indigo)] border border-[var(--lg-border)]">
                      {isTaskRunning ? (
                        <Loader2 size={14} className="animate-spin" />
                      ) : task.status === 'completed' ? (
                        <CheckCircle2 size={14} className="text-[var(--accent-emerald)]" />
                      ) : (
                        <XCircle size={14} className="text-[var(--accent-rose)]" />
                      )}
                    </div>

                    <div className="min-w-0 flex-1 rounded-2xl rounded-tl-md border border-[var(--lg-border)] bg-[var(--bg-surface)]/90 px-4 py-3 text-[13px] leading-relaxed text-[var(--text-primary)]">
                      {isTaskRunning && (
                        <div className="space-y-2.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-[var(--text-primary)]">
                              {stageInfo.label}
                            </span>
                            <span className="text-[11px] text-[var(--text-muted)]">
                              第 {stageInfo.stepIndex}/4 步
                            </span>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                            <div
                              className="h-full rounded-full bg-[var(--accent-indigo)] transition-all duration-500"
                              style={{ width: `${Math.min(100, stageInfo.stepIndex * 24)}%` }}
                            />
                          </div>
                        </div>
                      )}

                      {task.status === 'completed' && (
                        <div className="space-y-3">
                          <p className="text-[13.5px] text-[var(--text-primary)]">
                            {deployment
                              ? `🎉 「${pluginTitle}」已经自动制作、安装并热加载生效啦！直接点击下方按钮就能体验，想改哪里随时发消息告诉我。`
                              : `「${pluginTitle}」已生成并通过安全校验。`}
                          </p>

                          {deployment && (
                            <div className="flex flex-wrap items-center gap-2">
                              {(deployment.previewPages ?? []).map((page) => (
                                <button
                                  key={`${page.instanceId}:${page.pageId}`}
                                  type="button"
                                  onClick={() => handleOpenPluginPage(page.instanceId, page.pageId)}
                                  className="hm-primary inline-flex cursor-pointer items-center gap-1.5 rounded-full px-4 py-1.5 text-[12px] font-semibold text-white"
                                >
                                  <span>打开「{page.title}」</span>
                                  <ArrowUpRight size={13} />
                                </button>
                              ))}
                              {(deployment.inspectorTabs ?? []).map((tab) => (
                                <button
                                  key={`${tab.instanceId}:${tab.slotId}`}
                                  type="button"
                                  onClick={() => handleOpenInspectorTab(tab.instanceId, tab.slotId)}
                                  className="hm-primary inline-flex cursor-pointer items-center gap-1.5 rounded-full px-4 py-1.5 text-[12px] font-semibold text-white"
                                >
                                  <span>打开侧栏「{tab.title}」</span>
                                  <ArrowUpRight size={13} />
                                </button>
                              ))}
                              {iteratePluginId !== deployment.installedId && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setIteratePluginId(deployment.installedId);
                                    textareaRef.current?.focus();
                                  }}
                                  className="hm-ui-button inline-flex cursor-pointer items-center gap-1 px-3 py-1.5 text-[12px]"
                                >
                                  <Wand2 size={12} />
                                  <span>继续修改这个插件</span>
                                </button>
                              )}
                            </div>
                          )}

                          {deployment?.pendingHighRiskPermissions &&
                            deployment.pendingHighRiskPermissions.length > 0 && (
                              <p className="rounded-xl bg-[var(--accent-star)]/10 px-3 py-2 text-[11.5px] text-[var(--accent-star)]">
                                提示：该插件包含需要手动确认的高权限（
                                {deployment.pendingHighRiskPermissions.join(', ')}
                                ），如需启用可在插件中心授权。
                              </p>
                            )}

                          {generatedFiles.length > 0 && (
                            <details className="text-[11.5px] text-[var(--text-muted)]">
                              <summary className="cursor-pointer select-none hover:text-[var(--text-secondary)]">
                                查看生成的文件（{generatedFiles.length} 个）
                              </summary>
                              <div className="font-mono-code mt-2 rounded-xl bg-[var(--code-bg)] px-3 py-2 text-[11px] text-[var(--text-secondary)]">
                                {generatedFiles.join('  ·  ')}
                              </div>
                            </details>
                          )}
                        </div>
                      )}

                      {task.status === 'failed' && (
                        <div className="space-y-2.5">
                          <p className="text-[13px] text-[var(--accent-rose)]">
                            这次制作没有成功：{task.error || 'AI 返回的内容未通过自动检测'}
                          </p>
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              disabled={isGenerating}
                              onClick={() =>
                                void sendForgeMessage(
                                  `${userPrompt}\n\n（请针对上次失败原因自动修复后重新生成：${(task.error || '校验未通过').slice(0, 260)}）`,
                                  taskIterateId ?? '',
                                )
                              }
                              className="hm-primary inline-flex cursor-pointer items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[12px] font-semibold text-white disabled:opacity-45"
                            >
                              <RotateCcw size={12.5} />
                              <span>让 AI 自动修复重试</span>
                            </button>
                          </div>
                        </div>
                      )}

                      {task.status === 'cancelled' && (
                        <p className="text-[12.5px] text-[var(--text-muted)]">
                          已停止本次制作。你可以随时调整想法后重新发送。
                        </p>
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
          <div ref={streamEndRef} />
        </div>
      </div>

      {/* Bottom Compact Chat Composer (matches normal chat) */}
      <div className="shrink-0 px-4 pb-3 pt-1.5 sm:px-6">
        <div className="mx-auto w-full max-w-[820px]">
          {error && (
            <div
              role="alert"
              className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-[var(--accent-rose)]/40 bg-[var(--accent-rose-soft)] px-3 py-1.5 text-[12px] text-[var(--accent-rose)]"
            >
              <span>{error}</span>
              <button
                type="button"
                aria-label="关闭错误提示"
                onClick={() => setError('')}
                className="cursor-pointer rounded p-0.5 hover:bg-[var(--accent-rose)]/15"
              >
                <X size={12} />
              </button>
            </div>
          )}

          <div className="relative rounded-2xl border border-[var(--lg-border-strong)] bg-[var(--bg-surface)]/95 p-3 shadow-lg transition-colors focus-within:border-[var(--border-focus)]">
            {iteratePluginId && (
              <div className="mb-2 flex items-center justify-between rounded-xl bg-[var(--accent-indigo-soft)]/70 px-2.5 py-1 text-[11.5px] text-[var(--accent-indigo)]">
                <span className="inline-flex items-center gap-1.5 truncate">
                  <Wand2 size={12} />
                  <span className="truncate">
                    当前正在持续修改「{iteratePlugin?.name ?? iteratePluginId}」，发消息即自动热更新
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => setIteratePluginId('')}
                  className="ml-2 shrink-0 cursor-pointer rounded-full px-2 py-0.5 text-[11px] font-medium hover:bg-[var(--accent-indigo)]/15"
                >
                  改为新做插件
                </button>
              </div>
            )}

            <textarea
              ref={textareaRef}
              aria-label="插件需求输入"
              rows={2}
              value={prompt}
              disabled={isGenerating}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  void sendForgeMessage();
                }
              }}
              placeholder={
                iteratePluginId
                  ? `告诉 AI 你想怎么改「${iteratePlugin?.name ?? iteratePluginId}」… Enter 发送，Shift+Enter 换行`
                  : '描述你想制作的插件，像聊天一样说就行… Enter 发送，Shift+Enter 换行'
              }
              className="w-full resize-none bg-transparent px-1 py-0.5 text-[13.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none disabled:opacity-60"
            />

            {/* Composer Controls (same ergonomics as normal chat: Engine + Model + Traits/Reasoning Effort + Workspace) */}
            <div className="mt-2 space-y-1.5 pt-1.5" style={{ borderTop: '1px solid color-mix(in srgb, var(--lg-border) 65%, transparent)' }}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                {/* Harness Picker */}
                <div className="relative">
                  <button
                    type="button"
                    data-forge-trigger="harness"
                    data-testid="forge-harness-picker"
                    disabled={isGenerating}
                    onClick={() => setOpenMenu((m) => (m === 'harness' ? null : 'harness'))}
                    className="hm-ui-button inline-flex cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] disabled:opacity-50"
                  >
                    <BrandIcon brand={harnessBrand} size={13.5} />
                    <span className="max-w-[130px] truncate font-medium">
                      {activeHarness?.displayName ?? '选择引擎'}
                    </span>
                    <ChevronDown size={11.5} className="opacity-65" />
                  </button>

                  {openMenu === 'harness' && (
                    <div
                      data-forge-popover="harness"
                      className="hm-liquid-popover absolute bottom-9 left-0 z-40 w-[230px] rounded-2xl border border-[var(--lg-border-strong)] p-1.5 shadow-2xl"
                      style={{ background: 'var(--bg-surface-solid)' }}
                    >
                      <div className="px-2 py-1 text-[10.5px] font-semibold text-[var(--text-muted)]">
                        选择 AI 引擎
                      </div>
                      {harnesses.length === 0 ? (
                        <div className="px-2 py-2 text-[11.5px] text-[var(--text-muted)]">
                          暂无可用引擎
                        </div>
                      ) : (
                        <div className="max-h-[240px] space-y-0.5 overflow-y-auto">
                          {harnesses.map((h) => {
                            const selected = h.id === activeHarness?.id;
                            const brand = inferBrandKind({
                              harnessKind: h.kind,
                              label: h.displayName,
                              harnessId: h.id,
                            });
                            return (
                              <button
                                key={h.id}
                                type="button"
                                onClick={() => handleSelectHarness(h)}
                                className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] transition-colors ${
                                  selected
                                    ? 'bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)] font-medium'
                                    : 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
                                }`}
                              >
                                <span className="flex min-w-0 items-center gap-2">
                                  <BrandIcon brand={brand} size={14} />
                                  <span className="truncate">{h.displayName}</span>
                                </span>
                                <span className="flex shrink-0 items-center gap-1">
                                  <span
                                    className="h-1.5 w-1.5 rounded-full"
                                    style={{
                                      backgroundColor:
                                        h.health === 'ready'
                                          ? 'var(--accent-emerald)'
                                          : 'var(--text-muted)',
                                    }}
                                  />
                                  {selected && <Check size={12} />}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Specific Model Picker */}
                <div className="relative">
                  <button
                    type="button"
                    data-forge-trigger="model"
                    data-testid="forge-model-picker"
                    disabled={isGenerating || !activeHarness}
                    onClick={() => setOpenMenu((m) => (m === 'model' ? null : 'model'))}
                    className="hm-ui-button inline-flex cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] disabled:opacity-50"
                    title="选择具体制作插件的 AI 模型"
                  >
                    <BrandIcon brand={modelBrand} size={13.5} />
                    <span className="max-w-[180px] truncate font-medium">{modelButtonLabel}</span>
                    <ChevronDown size={11.5} className="opacity-65" />
                  </button>

                  {openMenu === 'model' && (
                    <div
                      data-forge-popover="model"
                      className="hm-liquid-popover absolute bottom-9 left-0 z-40 w-[290px] rounded-2xl border border-[var(--lg-border-strong)] p-2 shadow-2xl"
                      style={{ background: 'var(--bg-surface-solid)' }}
                    >
                      <div className="mb-1.5 flex items-center justify-between px-1.5">
                        <span className="text-[10.5px] font-semibold text-[var(--text-muted)]">
                          选择具体模型（{activeHarness?.displayName ?? ''}）
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleRefreshAll()}
                          className="inline-flex cursor-pointer items-center gap-1 text-[10.5px] text-[var(--accent-indigo)] hover:underline"
                        >
                          <RefreshCw size={10} className={refreshingModels ? 'animate-spin' : ''} />
                          <span>刷新</span>
                        </button>
                      </div>

                      {harnessModels.length > 5 && (
                        <div className="relative mb-1.5">
                          <Search
                            size={12}
                            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
                          />
                          <input
                            ref={modelSearchRef}
                            type="text"
                            value={modelSearch}
                            onChange={(e) => setModelSearch(e.target.value)}
                            placeholder="搜索模型名称…"
                            className="w-full rounded-xl border border-[var(--lg-border)] bg-[var(--code-bg)] py-1.5 pl-7 pr-2.5 text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-focus)] focus:outline-none"
                          />
                        </div>
                      )}

                      <div className="max-h-[260px] space-y-1 overflow-y-auto pr-0.5">
                        {!modelSearch.trim() && (
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedModelId('');
                              setOpenMenu(null);
                            }}
                            className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] transition-colors ${
                              !selectedModelId
                                ? 'bg-[var(--accent-indigo-soft)] font-medium text-[var(--accent-indigo)]'
                                : 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
                            }`}
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <BrandIcon brand={harnessBrand} size={13.5} />
                              <span className="truncate">
                                默认模型
                                {activeHarness?.defaultModelId ? ` (${activeHarness.defaultModelId})` : ''}
                              </span>
                            </span>
                            {!selectedModelId && <Check size={12} className="shrink-0" />}
                          </button>
                        )}

                        {groupedModels.length === 0 ? (
                          <div className="px-2.5 py-3 text-center text-[11.5px] text-[var(--text-muted)]">
                            {harnessModels.length === 0
                              ? '当前引擎未返回可选模型列表，将自动使用默认模型'
                              : '未找到匹配的模型'}
                          </div>
                        ) : (
                          groupedModels.map(([group, models]) => (
                            <div key={group || 'default'} className="space-y-0.5">
                              {group && (
                                <div className="px-2 pt-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                                  {group}
                                </div>
                              )}
                              {models.map((m) => {
                                const selected = selectedModelId === m.id;
                                const brand = inferBrandKind({
                                  model: m.id || m.displayName,
                                  harnessKind: activeHarness?.kind,
                                  label: activeHarness?.displayName,
                                  harnessId: activeHarness?.id,
                                });
                                return (
                                  <button
                                    key={m.id}
                                    type="button"
                                    onClick={() => {
                                      setSelectedModelId(m.id);
                                      setOpenMenu(null);
                                    }}
                                    className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] transition-colors ${
                                      selected
                                        ? 'bg-[var(--accent-indigo-soft)] font-medium text-[var(--accent-indigo)]'
                                        : 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
                                    }`}
                                  >
                                    <span className="flex min-w-0 items-center gap-2">
                                      <BrandIcon brand={brand} size={13.5} />
                                      <span className="min-w-0">
                                        <span className="block truncate">{m.displayName || m.id}</span>
                                        {m.description && (
                                          <span className="block truncate text-[10px] text-[var(--text-muted)]">
                                            {m.description}
                                          </span>
                                        )}
                                      </span>
                                    </span>
                                    {selected && <Check size={12} className="shrink-0" />}
                                  </button>
                                );
                              })}
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* Subtle Workspace Picker (only shown when > 1 workspace or as compact pill) */}
                {workspaces.length > 0 && (
                  <div className="relative">
                    <button
                      type="button"
                      data-forge-trigger="workspace"
                      disabled={isGenerating}
                      onClick={() => setOpenMenu((m) => (m === 'workspace' ? null : 'workspace'))}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-[11px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-50"
                      title={`工作区：${activeWorkspace?.name ?? ''}`}
                    >
                      <FolderOpen size={12} />
                      <span className="max-w-[110px] truncate">{activeWorkspace?.name}</span>
                      {workspaces.length > 1 && <ChevronDown size={10.5} className="opacity-65" />}
                    </button>

                    {openMenu === 'workspace' && workspaces.length > 1 && (
                      <div
                        data-forge-popover="workspace"
                        className="hm-liquid-popover absolute bottom-9 left-0 z-40 w-[210px] rounded-2xl border border-[var(--lg-border-strong)] p-1.5 shadow-2xl"
                        style={{ background: 'var(--bg-surface-solid)' }}
                      >
                        <div className="px-2 py-1 text-[10.5px] font-semibold text-[var(--text-muted)]">
                          关联工作区
                        </div>
                        <div className="max-h-[200px] space-y-0.5 overflow-y-auto">
                          {workspaces.map((w) => {
                            const selected = w.id === activeWorkspace?.id;
                            return (
                              <button
                                key={w.id}
                                type="button"
                                onClick={() => {
                                  setSelectedWorkspaceId(w.id);
                                  setOpenMenu(null);
                                }}
                                className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] ${
                                  selected
                                    ? 'bg-[var(--accent-indigo-soft)] font-medium text-[var(--accent-indigo)]'
                                    : 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
                                }`}
                              >
                                <span className="truncate">{w.name}</span>
                                {selected && <Check size={12} className="shrink-0" />}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Send / Stop Primary Circle Button */}
              {isGenerating ? (
                <button
                  type="button"
                  onClick={() => void handleStop()}
                  title="停止制作"
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--accent-rose)] bg-[var(--accent-rose-soft)] px-3 text-[12px] font-semibold text-[var(--accent-rose)]"
                >
                  <Square size={11} fill="currentColor" />
                  <span>停止</span>
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="forge-autopilot-submit"
                  disabled={!prompt.trim()}
                  onClick={() => void sendForgeMessage()}
                  title="发送给 AI 开始制作"
                  className="hm-primary inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-white transition-opacity disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ArrowUp size={16} />
                </button>
              )}
              </div>

              {traitDescriptors.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <TraitsPicker
                    descriptors={traitDescriptors}
                    values={effectiveTraitValues}
                    disabled={isGenerating}
                    onChange={handleTraitChange}
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
