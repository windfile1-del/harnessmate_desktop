import { useEffect, useState } from 'react';
import type { HarnessNativeConfigInspection, PluginSettingsDescriptorV1 } from '@harnessmate/protocol';
import { RefreshCw, Plus, Trash2, X, SlidersHorizontal, FileSliders, RotateCcw } from 'lucide-react';
import type { TrustedModulePageBridge } from '../../slots/TrustedPluginModuleHost';
import { daemonApi } from '../../api/client';
import { SettingsSurface } from './SettingsView';
import { HarnessBadge } from '../../components/BrandMark';
import { getCliEngineProfile, type CliEngineConfigField } from '../../lib/cli-engine-profiles';
import { canStartHarness, describeHarnessAvailability } from '../../lib/harness-availability';
import { useManagementStore as useAppStore } from './store';
const DEFAULT_ACP_ARGS = ['acp', '--stdio'];

function CliEngineInlineConfig({
  instanceId,
  fields,
  configHint,
  onApplied,
}: {
  instanceId: string;
  fields: readonly CliEngineConfigField[];
  configHint: string;
  onApplied: () => Promise<void>;
}) {
  const [descriptor, setDescriptor] = useState<PluginSettingsDescriptorV1 | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [savedMsg, setSavedMsg] = useState('');

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    void daemonApi
      .listPluginSettings()
      .then((res) => {
        if (!active) return;
        const found = res.settings.find((item) => item.instanceId === instanceId) ?? null;
        setDescriptor(found);
        if (found) {
          const next: Record<string, string> = {};
          for (const f of fields) {
            const val = found.config[f.key];
            if (f.kind === 'lines') {
              next[f.key] = Array.isArray(val) ? val.filter((v): v is string => typeof v === 'string').join('\n') : '';
            } else if (f.kind === 'select') {
              next[f.key] = typeof val === 'string' && val ? val : (f.options?.[0]?.value ?? '');
            } else {
              next[f.key] = typeof val === 'string' ? val : '';
            }
          }
          setDraft(next);
        }
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [instanceId, fields]);

  const handleSave = async () => {
    if (!descriptor || saving) return;
    setSaving(true);
    setError('');
    setSavedMsg('');
    try {
      const nextConfig: Record<string, unknown> = { ...descriptor.config };
      for (const f of fields) {
        const raw = draft[f.key] ?? '';
        if (f.kind === 'lines') {
          const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
          if (lines.length > 0) nextConfig[f.key] = lines;
          else delete nextConfig[f.key];
        } else {
          const trimmed = raw.trim();
          if (trimmed) nextConfig[f.key] = trimmed;
          else delete nextConfig[f.key];
        }
      }
      const res = await daemonApi.savePluginSettings(instanceId, {
        config: nextConfig,
        schemaVersion: descriptor.schemaVersion,
        expectedVersion: descriptor.version,
      });
      setDescriptor(res.settings);
      setSavedMsg('已保存并重新探测');
      await onApplied();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return <p className="mt-2 text-[11px] text-[var(--text-muted)]">正在加载实例配置…</p>;
  }
  if (!descriptor) {
    return <p className="mt-2 text-[11px] text-[var(--text-muted)]">未找到对应插件实例设置（{instanceId}）。</p>;
  }

  return (
    <div className="cli-inline-config">
      <p className="cli-inline-hint">{configHint}</p>
      <div className="cli-inline-fields">
        {fields.map((f) => (
          <label key={f.key} className="cli-inline-field">
            <span>{f.label}</span>
            {f.kind === 'select' ? (
              <select
                aria-label={`${instanceId} ${f.label}`}
                value={draft[f.key] ?? f.options?.[0]?.value ?? ''}
                disabled={saving}
                onChange={(e) => setDraft((prev) => ({ ...prev, [f.key]: e.target.value }))}
              >
                {(f.options ?? []).map((opt) => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </select>
            ) : f.kind === 'lines' ? (
              <textarea
                aria-label={`${instanceId} ${f.label}`}
                rows={2}
                placeholder={f.placeholder}
                value={draft[f.key] ?? ''}
                disabled={saving}
                onChange={(e) => setDraft((prev) => ({ ...prev, [f.key]: e.target.value }))}
                className="font-mono-code"
              />
            ) : (
              <input
                aria-label={`${instanceId} ${f.label}`}
                placeholder={f.placeholder}
                value={draft[f.key] ?? ''}
                disabled={saving}
                onChange={(e) => setDraft((prev) => ({ ...prev, [f.key]: e.target.value }))}
                className="font-mono-code"
              />
            )}
          </label>
        ))}
      </div>
      {error && <p role="alert" className="text-[11.5px] text-[var(--accent-rose)]">{error}</p>}
      {savedMsg && <p role="status" className="text-[11.5px] text-[var(--accent-emerald)]">{savedMsg}</p>}
      <div className="flex justify-end">
        <button
          type="button"
          disabled={saving}
          onClick={() => void handleSave()}
          className="hm-ui-button hm-primary"
        >
          {saving ? '保存中…' : '保存并重新探测'}
        </button>
      </div>
    </div>
  );
}

function CliNativeConfigInlinePanel({
  harnessId,
  onApplied,
}: {
  harnessId: string;
  onApplied: () => Promise<void>;
}) {
  const [inspection, setInspection] = useState<HarnessNativeConfigInspection | null>(null);
  const [draft, setDraft] = useState<Record<string, string | boolean>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  const hydrate = (next: HarnessNativeConfigInspection) => {
    setInspection(next);
    const d: Record<string, string | boolean> = {};
    for (const f of next.fields) {
      const val = next.values[f.key];
      if (f.kind === 'boolean') d[f.key] = typeof val === 'boolean' ? val : Boolean(f.defaultValue);
      else d[f.key] = val === null || val === undefined ? '' : String(val);
    }
    setDraft(d);
  };

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    setStatus('');
    void daemonApi
      .getHarnessNativeConfig(harnessId)
      .then((res) => {
        if (active) hydrate(res.inspection);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [harnessId]);

  const handleSave = async () => {
    if (!inspection || !inspection.writable || saving) return;
    if (!window.confirm(`确认把修改写入底层配置文件 ${inspection.configPath}？（写入前会自动备份，可随时回退）`)) return;
    setSaving(true);
    setError('');
    setStatus('');
    try {
      const values: Record<string, string | number | boolean | null> = {};
      for (const f of inspection.fields) {
        const raw = draft[f.key];
        if (f.kind === 'boolean') values[f.key] = Boolean(raw);
        else if (f.kind === 'number') {
          const s = typeof raw === 'string' ? raw.trim() : '';
          values[f.key] = s ? Number(s) : null;
        } else {
          const s = typeof raw === 'string' ? raw.trim() : '';
          values[f.key] = s || null;
        }
      }
      const res = await daemonApi.updateHarnessNativeConfig(harnessId, { values });
      hydrate(res.inspection);
      setStatus(res.appliedKeys.length > 0 ? `已写入 ${res.appliedKeys.length} 项配置并自动生成回退快照` : '与当前文件一致，无需写入');
      await onApplied();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleRollback = async (backupId?: string) => {
    if (!inspection || rollingBack) return;
    if (!window.confirm(`确认将 ${inspection.configPath} 回退到之前的配置快照？`)) return;
    setRollingBack(true);
    setError('');
    setStatus('');
    try {
      const res = await daemonApi.rollbackHarnessNativeConfig(harnessId, backupId ? { backupId } : {});
      hydrate(res.inspection);
      setStatus('已回退到所选快照');
      await onApplied();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRollingBack(false);
    }
  };

  if (loading) return <p className="mt-2 text-[11px] text-[var(--text-muted)]">正在读取底层配置文件…</p>;
  if (!inspection) return <p className="mt-2 text-[11px] text-[var(--accent-rose)]">{error || '无法读取底层配置'}</p>;

  return (
    <div className="cli-inline-config" data-panel="management-native-config">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
        <span className="font-mono-code text-[var(--text-secondary)]">
          [{inspection.format.toUpperCase()}] {inspection.configPath ?? '只读参考'}
        </span>
        <span className="cli-cap-chip">
          默认上下文 {Math.round(inspection.defaultContextWindow / 1000)}K · 生效 {Math.round(inspection.effectiveContextWindow / 1000)}K
          {inspection.effectiveCompactThresholdPct !== null ? ` · 压缩 ${inspection.effectiveCompactThresholdPct}%` : ''}
        </span>
      </div>

      {!inspection.writable ? (
        <p className="cli-inline-hint">{inspection.readonlyReason}</p>
      ) : (
        <>
          <div className="cli-inline-fields">
            {inspection.fields.map((f) => (
              <label key={f.key} className="cli-inline-field">
                <span>
                  {f.label} <code className="font-mono-code text-[10px] opacity-75">({f.nativeKey})</code>
                </span>
                {f.kind === 'boolean' ? (
                  <input
                    type="checkbox"
                    aria-label={`${harnessId} ${f.label}`}
                    checked={Boolean(draft[f.key])}
                    disabled={saving || rollingBack}
                    onChange={(e) => setDraft((prev) => ({ ...prev, [f.key]: e.target.checked }))}
                  />
                ) : f.kind === 'select' ? (
                  <select
                    aria-label={`${harnessId} ${f.label}`}
                    value={typeof draft[f.key] === 'string' ? (draft[f.key] as string) : ''}
                    disabled={saving || rollingBack}
                    onChange={(e) => setDraft((prev) => ({ ...prev, [f.key]: e.target.value }))}
                  >
                    {(f.options ?? []).map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    type={f.kind === 'number' ? 'number' : 'text'}
                    aria-label={`${harnessId} ${f.label}`}
                    placeholder={f.placeholder}
                    value={typeof draft[f.key] === 'string' ? (draft[f.key] as string) : ''}
                    disabled={saving || rollingBack}
                    onChange={(e) => setDraft((prev) => ({ ...prev, [f.key]: e.target.value }))}
                    className="font-mono-code"
                  />
                )}
              </label>
            ))}
          </div>
          {error && <p role="alert" className="text-[11.5px] text-[var(--accent-rose)]">{error}</p>}
          {status && <p role="status" className="text-[11.5px] text-[var(--accent-emerald)]">{status}</p>}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {inspection.backups.length > 0 && (
              <button
                type="button"
                disabled={saving || rollingBack}
                onClick={() => void handleRollback()}
                className="hm-ui-button"
              >
                <RotateCcw size={12} className="mr-1" />
                {rollingBack ? '回退中…' : `回退上次 (${inspection.backups.length} 份快照)`}
              </button>
            )}
            <button
              type="button"
              disabled={saving || rollingBack}
              onClick={() => void handleSave()}
              className="hm-ui-button hm-primary"
            >
              {saving ? '写入中…' : '应用到底层配置'}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

export function CustomHarnessArguments({
  args,
  onChange,
}: {
  args: string[];
  onChange: (args: string[]) => void;
}) {
  return (
    <fieldset className="space-y-1.5">
      <legend className="text-[12px] text-[var(--text-primary)]">ACP 参数</legend>
      <p className="text-[11px] text-[var(--text-muted)]">
        每项对应一个参数。带空格的路径直接填在同一项，不用加引号；空项会传入空字符串。
      </p>
      {args.map((arg, index) => (
        <div className="flex gap-1.5" key={index}>
          <input
            aria-label={`ACP 参数 ${index + 1}`}
            value={arg}
            onChange={(event) => {
              const value = event.currentTarget.value;
              onChange(args.map((item, i) => i === index ? value : item));
            }}
            className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono-code text-[12px] text-[var(--text-primary)]"
          />
          <button
            type="button"
            aria-label={`移除 ACP 参数 ${index + 1}`}
            className="rounded-lg px-2 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
            onClick={() => onChange(args.filter((_, i) => i !== index))}
          >
            <X size={13} />
          </button>
        </div>
      ))}
      <button
        type="button"
        className="rounded-lg px-2 py-1 text-[12px] text-[var(--accent-indigo)] hover:bg-[var(--bg-hover)]"
        onClick={() => onChange([...args, ''])}
      >
        添加参数
      </button>
    </fieldset>
  );
}

export function HarnessCenterModal({ onOpenSettings, bridge }: {
  onClose: () => void;
  onOpenSettings: () => void;
  bridge: TrustedModulePageBridge;
}) {
  const { harnesses, harnessesLoading, harnessesError, refreshHarnesses, registerCustomHarness, deleteCustomHarness, pushToast } =
    useAppStore();
  const [expanded, expand] = useState<string>();
  const [configuring, setConfiguring] = useState<string>();
  const [nativeConfiguring, setNativeConfiguring] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [customId, setCustomId] = useState('');
  const [customName, setCustomName] = useState('');
  const [customCmd, setCustomCmd] = useState('');
  const [customArgs, setCustomArgs] = useState<string[]>(DEFAULT_ACP_ARGS);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await refreshHarnesses();
    } catch (err) {
      pushToast({
        kind: 'error',
        title: '探测 CLI 引擎失败',
        body: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setRefreshing(false);
    }
  };

  const handleAddCustom = async () => {
    if (!customId.trim() || !customName.trim() || !customCmd.trim()) return;
    try {
      await registerCustomHarness({
        id: customId.trim().toLowerCase(),
        displayName: customName.trim(),
        description: `Custom ACP CLI (${customCmd.trim()})`,
        command: customCmd.trim(),
        args: customArgs,
      });
      setShowAdd(false);
      setCustomId('');
      setCustomName('');
      setCustomCmd('');
      setCustomArgs(DEFAULT_ACP_ARGS);
    } catch (err) {
      pushToast({
        kind: 'error',
        title: '注册失败',
        body: err instanceof Error ? err.message : String(err),
      });
    }
  };

  return (
    <div>
      <div className="engine-catalog space-y-3 py-5">
        <div className="flex items-center justify-between">
          <button
            type="button"
            onClick={() => void handleRefresh()}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl px-3 py-1.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            style={{ border: '1px solid var(--border-hairline)' }}
          >
            <RefreshCw size={13} className={refreshing ? 'animate-spin' : ''} />
            重新探测 CLI 与模型
          </button>

          <button
            type="button"
            onClick={() => setShowAdd(!showAdd)}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl px-3 py-1.5 text-[12px] font-medium text-[var(--accent-indigo)] hover:bg-[var(--bg-active)]"
            style={{ border: '1px solid var(--border-focus)' }}
          >
            <Plus size={13} />
            注册自定义 ACP CLI
          </button>
        </div>

        {showAdd && (
          <div
            className="space-y-2.5 rounded-xl p-3.5"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              border: '1px solid var(--border-strong)',
            }}
          >
            <div className="grid grid-cols-2 gap-2">
              <input
                aria-label="自定义引擎 ID"
                value={customId}
                onChange={(e) => setCustomId(e.target.value)}
                placeholder="ID (如 my-acp-cli)"
                className="font-mono-code rounded-lg px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] focus:outline-none"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-hairline)',
                }}
              />
              <input
                aria-label="自定义引擎显示名"
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                placeholder="显示名 (如 My ACP CLI)"
                className="rounded-lg px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] focus:outline-none"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-hairline)',
                }}
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input
                aria-label="自定义引擎可执行命令"
                value={customCmd}
                onChange={(e) => setCustomCmd(e.target.value)}
                placeholder="可执行命令 (如 my-acp-cli)"
                className="font-mono-code rounded-lg px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] focus:outline-none"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-hairline)',
                }}
              />
            </div>
            <CustomHarnessArguments args={customArgs} onChange={setCustomArgs} />
            <div className="flex items-center justify-end gap-2">
              {(!customId.trim() || !customName.trim() || !customCmd.trim()) && (
                <span className="text-[11px] text-[var(--text-muted)]">请填写 ID、显示名与可执行命令</span>
              )}
              <button
                type="button"
                disabled={!customId.trim() || !customName.trim() || !customCmd.trim()}
                onClick={() => void handleAddCustom()}
                className="cursor-pointer rounded-lg px-3 py-1.5 text-[12px] font-medium text-white disabled:cursor-not-allowed disabled:opacity-50"
                style={{ backgroundColor: 'var(--accent-indigo)' }}
              >
                保存并探测
              </button>
            </div>
          </div>
        )}

        <div className="space-y-2.5">
          {harnesses.length === 0 && (harnessesLoading || refreshing) && (
            <div
              className="flex items-center justify-center gap-2 rounded-xl px-4 py-8 text-[12.5px] text-[var(--text-secondary)]"
              style={{ backgroundColor: 'var(--bg-elevated)', border: '1px solid var(--border-hairline)' }}
            >
              <RefreshCw size={14} className="animate-spin text-[var(--accent-indigo)]" />
              正在探测本机 CLI 引擎与可用模型，请稍候…
            </div>
          )}
          {harnesses.length === 0 && !harnessesLoading && !refreshing && (
            <div
              className="rounded-xl px-4 py-6 text-center text-[12.5px] text-[var(--text-muted)]"
              style={{ backgroundColor: 'var(--bg-elevated)', border: '1px solid var(--border-hairline)' }}
            >
              <div>{harnessesError ? `探测引擎失败：${harnessesError}` : '暂未探测到可用的 CLI 引擎。'}</div>
              <button
                type="button"
                onClick={() => void handleRefresh()}
                className="mt-2.5 inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium text-[var(--accent-indigo)] hover:bg-[var(--bg-active)]"
                style={{ border: '1px solid var(--border-focus)' }}
              >
                <RefreshCw size={12} />
                重新探测
              </button>
            </div>
          )}
          {harnesses.map((h) => {
            const ready = canStartHarness(h);
            const status = describeHarnessAvailability(h);
            const profile = getCliEngineProfile(h);
            const canInlineConfigure = Boolean(profile && profile.configFields.length > 0 && h.providerInstanceId);
            return (
              <div
                key={h.id}
                className="engine-entry"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2 [overflow-wrap:anywhere]">
                    <HarnessBadge kind={h.kind} label={h.displayName} presentation={h.presentation} />
                    <span
                      className="text-[11.5px] font-medium"
                      style={{
                        color: ready ? 'var(--accent-emerald)' : 'var(--accent-rose)',
                      }}
                    >
                      {status.label}{h.version ? ` · v${h.version}` : ''}{ready ? ` · ${h.models.length} 模型` : ''}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      aria-expanded={nativeConfiguring === h.id}
                      onClick={() => setNativeConfiguring(nativeConfiguring === h.id ? undefined : h.id)}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-[var(--accent-indigo)] hover:bg-[var(--bg-hover)]"
                      style={{ border: '1px solid var(--border-hairline)' }}
                    >
                      <FileSliders size={11.5} />
                      {nativeConfiguring === h.id ? '收起上下文配置' : '模型与上下文'}
                    </button>
                    {canInlineConfigure && (
                      <button
                        type="button"
                        aria-expanded={configuring === h.id}
                        onClick={() => setConfiguring(configuring === h.id ? undefined : h.id)}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-[var(--accent-indigo)] hover:bg-[var(--bg-hover)]"
                        style={{ border: '1px solid var(--border-hairline)' }}
                      >
                        <SlidersHorizontal size={11.5} />
                        {configuring === h.id ? '收起参数' : '配置 CLI'}
                      </button>
                    )}
                    {h.isCustom && (
                      <button
                        type="button"
                        aria-label={'移除自定义引擎 ' + h.displayName}
                        onClick={() => { if (window.confirm('移除自定义引擎 ' + h.displayName + '？')) void deleteCustomHarness(h.id); }}
                        className="cursor-pointer rounded p-1 text-[var(--text-muted)] hover:text-[var(--accent-rose)]"
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                </div>

                <div className="mt-2 space-y-1 text-[11.5px] text-[var(--text-secondary)]">
                  {h.protocolLabel && <div>协议：{h.protocolLabel}</div>}
                  {profile?.cliCommand && (
                    <div className="font-mono-code text-[10.5px] text-[var(--text-muted)]">
                      默认命令：{profile.cliCommand}
                    </div>
                  )}
                  {h.driverId && (
                    <div className="font-mono-code text-[10.5px] text-[var(--text-muted)]">
                      驱动：{h.driverId} · 实例：{h.instanceId ?? h.id}
                      {h.capabilitiesV2?.transport ? ` · ${h.capabilitiesV2.transport}` : ''}
                    </div>
                  )}
                  {h.accountSummary && <div>账号 / 网关：{h.accountSummary}</div>}
                  <div className="break-all font-mono-code text-[11px] text-[var(--text-muted)]">
                    可执行路径：{h.binaryPath || (ready ? '引擎未提供路径' : '未检测到')}
                  </div>
                  <div className="cli-cap-row">
                    {h.capabilities?.streaming && <span className="cli-cap-chip">流式输出</span>}
                    {h.capabilities?.interactiveApproval && <span className="cli-cap-chip">交互审批</span>}
                    {h.capabilities?.sessionResume && <span className="cli-cap-chip">会话恢复</span>}
                    {h.capabilities?.imageInput && <span className="cli-cap-chip">图片输入</span>}
                    {h.capabilities?.subagents && <span className="cli-cap-chip">子代理</span>}
                    {h.capabilitiesV2?.supportsDynamicOptions && <span className="cli-cap-chip">动态配置</span>}
                  </div>
                  {!ready && (
                    <div className="space-y-1">
                      <p>{status.hint}</p>
                      {h.healthMessage && <p className="break-words text-[var(--text-muted)]">{h.healthMessage}</p>}
                      <div className="flex flex-wrap gap-3">
                        {canInlineConfigure && configuring !== h.id && (
                          <button
                            type="button"
                            onClick={() => setConfiguring(h.id)}
                            className="underline text-[var(--accent-indigo)]"
                          >
                            指定 CLI 路径与参数
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={onOpenSettings}
                          className="underline text-[var(--accent-indigo)]"
                        >
                          打开实例配置
                        </button>
                      </div>
                    </div>
                  )}
                </div>
                {nativeConfiguring === h.id && (
                  <CliNativeConfigInlinePanel
                    harnessId={h.id}
                    onApplied={handleRefresh}
                  />
                )}
                {canInlineConfigure && configuring === h.id && profile && h.providerInstanceId && (
                  <CliEngineInlineConfig
                    instanceId={h.providerInstanceId}
                    fields={profile.configFields}
                    configHint={profile.configHint}
                    onApplied={handleRefresh}
                  />
                )}
                {bridge.surfaces.listSlots('harness.settings', { matchKey: h.driverId ?? h.kind }).length > 0 &&
                  <div className="engine-diagnostics">
                    <button type="button" aria-expanded={expanded === h.id} onClick={() => expand(expanded === h.id ? undefined : h.id)}>
                      {expanded === h.id ? '收起诊断' : '诊断与配置'}
                    </button>
                    {expanded === h.id && <SettingsSurface bridge={bridge} harness={h} onRefresh={() => void handleRefresh()} />}
                  </div>}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
