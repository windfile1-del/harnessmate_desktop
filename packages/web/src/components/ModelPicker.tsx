import type { HarnessModelInfo } from '@harnessmate/protocol';
import { Check, ChevronDown, RefreshCw, Search, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { daemonApi } from '../api/client';
import { useAppStore } from '../stores/app-store';
import { formatCliModelFallbackLabel } from '../lib/cli-engine-profiles';
import { isImeComposing } from '../lib/ime';
import { BrandIcon, inferBrandKind } from './BrandMark';

export function ModelPicker({
  models: driverModels,
  value,
  defaultModelId: driverDefaultModelId,
  sessionId,
  harnessInstanceId,
  disabled,
  placement = 'top',
  compact = false,
  deskLayout = false,
  onChange,
}: {
  models: HarnessModelInfo[];
  value: string | null;
  defaultModelId?: string | null;
  sessionId?: string;
  harnessInstanceId?: string;
  disabled?: boolean;
  placement?: 'top' | 'bottom';
  compact?: boolean;
  deskLayout?: boolean;
  onChange: (modelId: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [loadedCatalog, setLoadedCatalog] = useState<{
    sessionId: string;
    data: Awaited<ReturnType<typeof daemonApi.getModelCandidates>>;
  }>();
  const plugins = useAppStore((state) => state.plugins);
  const containerRef = useRef<HTMLDivElement>(null);
  const catalogRequestRef = useRef<AbortController>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const completeChoice = (model: string | null) => {
    onChange(model);
    setOpen(false);
    if (compact) triggerRef.current?.focus();
  };

  const loadCatalog = useCallback((refresh: boolean) => {
    if (!sessionId || !harnessInstanceId) return;
    catalogRequestRef.current?.abort();
    const controller = new AbortController();
    catalogRequestRef.current = controller;
    setRefreshing(refresh);
    void daemonApi.getModelCandidates(sessionId, controller.signal, refresh)
      .then((response) => {
        if (!controller.signal.aborted && response.harnessInstanceId === harnessInstanceId) {
          setLoadedCatalog({ sessionId, data: response });
        }
      })
      .catch(() => {})
      .finally(() => {
        if (catalogRequestRef.current === controller) {
          catalogRequestRef.current = null;
          setRefreshing(false);
        }
      });
  }, [sessionId, harnessInstanceId]);

  useEffect(() => {
    if (!open) return;
    loadCatalog(false);
    return () => {
      catalogRequestRef.current?.abort();
      catalogRequestRef.current = null;
    };
  }, [open, loadCatalog, plugins]);

  const handleForceRefreshModels = () => {
    if (!refreshing) loadCatalog(true);
  };

  const catalog = loadedCatalog?.sessionId === sessionId && loadedCatalog?.data.harnessInstanceId === harnessInstanceId
    ? loadedCatalog?.data : undefined;
  const models = catalog?.models ?? driverModels;
  const defaultModelId = catalog ? catalog.defaultModelId : driverDefaultModelId;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [open]);

  const selectedModel = useMemo(
    () => models.find((m) => m.id === value) ?? null,
    [models, value],
  );

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = q
      ? models.filter(
          (m) =>
            m.id.toLowerCase().includes(q) ||
            m.displayName.toLowerCase().includes(q) ||
            (m.group ?? '').toLowerCase().includes(q) ||
            (m.description ?? '').toLowerCase().includes(q),
        )
      : models;

    const map = new Map<string, HarnessModelInfo[]>();
    for (const m of filtered) {
      const grp = m.group || '可用模型';
      const arr = map.get(grp) ?? [];
      arr.push(m);
      map.set(grp, arr);
    }
    return Array.from(map.entries());
  }, [models, query]);

  const buttonLabel = selectedModel
    ? selectedModel.displayName
    : value
      ? formatCliModelFallbackLabel(value)
      : defaultModelId
        ? `默认 (${models.find((m) => m.id === defaultModelId)?.displayName ?? formatCliModelFallbackLabel(defaultModelId)})`
        : 'CLI 默认模型';

  const activeBrand = useMemo(
    () =>
      inferBrandKind({
        model: selectedModel?.id ?? value ?? defaultModelId,
        label: selectedModel?.displayName ?? selectedModel?.group,
        harnessId: harnessInstanceId,
      }),
    [selectedModel, value, defaultModelId, harnessInstanceId],
  );

  return (
    <div ref={containerRef} className="hm-model-picker relative"
      onKeyDown={compact ? (event) => {
        if (!open || isImeComposing(event, false)) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          triggerRef.current?.focus();
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-model-choice]'));
          if (!options.length) return;
          const current = options.indexOf(document.activeElement as HTMLButtonElement);
          const position = current < 0 ? (event.key === 'ArrowDown' ? 0 : options.length - 1)
            : (current + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
          event.preventDefault();
          options[position]?.focus();
        }
      } : undefined}>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={`模型：${buttonLabel}`}
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          setQuery('');
        }}
        className="inline-flex h-7 max-w-[215px] cursor-pointer items-center gap-1.5 rounded-lg px-2 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          border: `1px solid ${open ? 'var(--border-focus)' : 'var(--border-hairline)'}`,
        }}
      >
        <BrandIcon brand={activeBrand} size={13} />
        <span className="truncate">{buttonLabel}</span>
        <ChevronDown size={11.5} className="shrink-0 text-[var(--text-muted)]" />
      </button>

      {open && (
        <div
          className={`hm-model-picker-popup ${deskLayout ? 'hm-v10-model-menu' : ''} animate-fade-up absolute left-0 z-50 w-[330px] overflow-hidden rounded-2xl ${
            placement === 'top' ? 'bottom-full mb-2' : 'top-full mt-1.5'
          }`}
          style={{
            backgroundColor: 'var(--bg-surface-solid)',
            border: '1px solid var(--border-strong)',
            boxShadow: 'var(--shadow-float)',
          }}
        >
          {deskLayout && <header className="hm-v10-model-menu-head">
            <strong>选择会话模型</strong><button type="button" aria-label="关闭模型选择"
              onClick={() => { setOpen(false); triggerRef.current?.focus(); }}><X size={13} /></button>
          </header>}
          <div
            className="flex items-center gap-2 px-3 py-2"
            style={{ borderBottom: '1px solid var(--border-hairline)' }}
          >
            <Search size={13} className="shrink-0 text-[var(--text-muted)]" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`搜索 ${models.length} 个模型...`}
              autoFocus
              className="w-full bg-transparent text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
            />
            {sessionId && (
              <button
                type="button"
                onClick={handleForceRefreshModels}
                disabled={refreshing}
                title="刷新当前实例的模型目录"
                className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                <RefreshCw size={12} className={refreshing ? 'animate-spin' : ''} />
              </button>
            )}
          </div>

          <div className="max-h-[300px] overflow-y-auto p-1.5">
            <button
              type="button"
              data-model-choice=""
              onClick={() => completeChoice(null)}
              className="flex w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] transition-colors hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: value === null ? 'var(--bg-active)' : 'transparent',
                color: value === null ? 'var(--accent-indigo)' : 'var(--text-secondary)',
              }}
            >
              <span>跟随 CLI 默认配置</span>
              {value === null && <Check size={13} />}
            </button>

            {grouped.length === 0 ? (
              <div className="py-6 text-center text-[11.5px] text-[var(--text-muted)]">
                无匹配模型
              </div>
            ) : (
              grouped.map(([groupName, items]) => (
                <div key={groupName} className="mt-2">
                  <div className="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    {groupName} ({items.length})
                  </div>
                  {items.map((m) => {
                    const active = value === m.id;
                    const itemBrand = inferBrandKind({
                      model: m.id,
                      label: `${m.displayName} ${m.group ?? ''}`,
                      harnessId: harnessInstanceId,
                    });
                    return (
                      <button
                        key={m.id}
                        type="button"
                        data-model-choice=""
                        onClick={() => completeChoice(m.id)}
                        className="flex w-full cursor-pointer items-start justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
                        style={{
                          backgroundColor: active ? 'var(--bg-active)' : 'transparent',
                        }}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <BrandIcon brand={itemBrand} size={13.5} />
                            <span
                              className="truncate text-[12.2px] font-medium"
                              style={{
                                color: active ? 'var(--accent-indigo)' : 'var(--text-primary)',
                              }}
                            >
                              {m.displayName}
                            </span>
                            {m.isDefault && (
                              <span
                                className="rounded px-1 py-0.2 text-[9.5px]"
                                style={{
                                  backgroundColor: 'var(--accent-emerald-soft)',
                                  color: 'var(--accent-emerald)',
                                }}
                              >
                                默认
                              </span>
                            )}
                          </div>
                          <div className="truncate font-mono-code text-[10.5px] text-[var(--text-muted)]">
                            {m.id}
                          </div>
                        </div>
                        {active && <Check size={13} className="mt-0.5 shrink-0 text-[var(--accent-indigo)]" />}
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>
          {deskLayout && <p className="hm-v10-model-menu-foot">仅影响后续消息。历史与已有草稿保留。</p>}
        </div>
      )}
    </div>
  );
}
