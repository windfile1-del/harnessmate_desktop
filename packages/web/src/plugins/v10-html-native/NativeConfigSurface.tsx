import { AtelierSelect } from './AtelierSelect';
import type {
  HarnessInfo,
  HarnessNativeConfigField,
  HarnessNativeConfigInspection,
} from '@harnessmate/protocol';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { Icon, Surface } from './blue-ui';
import type { DeskApp } from './desk-types';

type DraftMap = Record<string, string | boolean>;

const CONTEXT_PRESETS = [
  { label: '128K', value: 131_072 },
  { label: '200K', value: 200_000 },
  { label: '256K', value: 262_144 },
  { label: '512K', value: 524_288 },
  { label: '1M', value: 1_000_000 },
] as const;

const COMPACT_PCT_PRESETS = [60, 75, 80, 85, 90] as const;

const SOURCE_LABELS: Record<string, string> = {
  native_config: '来自原生配置',
  live_probe: '来自实时探测',
  catalog_default: '来自模型目录',
  user_override: '自定义覆盖',
};

const GROUP_LABELS: Record<HarnessNativeConfigField['group'], string> = {
  model: '模型与推理参数',
  context: '上下文长度与自动压缩',
  behavior: '运行与会话行为',
};

export function formatContextTokensShort(tokens?: number | null): string {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return '';
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return m >= 1 && Math.abs(m - Math.round(m)) < 0.06 ? `${Math.round(m)}M` : `${m.toFixed(1)}M`;
  }
  if (tokens >= 1000) {
    return `${Math.round(tokens / 1000)}K`;
  }
  return String(tokens);
}

function formatTokensFull(tokens?: number | null): string {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return '未提供';
  return `${new Intl.NumberFormat('zh-CN').format(tokens)} tokens (${formatContextTokensShort(tokens)})`;
}

function buildDraftFromInspection(inspection: HarnessNativeConfigInspection): DraftMap {
  const next: DraftMap = {};
  for (const field of inspection.fields) {
    const val = inspection.values[field.key];
    if (field.kind === 'boolean') {
      next[field.key] = typeof val === 'boolean' ? val : Boolean(field.defaultValue);
    } else if (val === null || val === undefined) {
      next[field.key] = '';
    } else {
      next[field.key] = String(val);
    }
  }
  return next;
}

export function NativeConfigSurface({
  app,
  harness,
}: {
  app: DeskApp;
  harness: HarnessInfo;
}) {
  const datalistId = useId();
  const [inspection, setInspection] = useState<HarnessNativeConfigInspection | null>(null);
  const [loadError, setLoadError] = useState('');
  const [draft, setDraft] = useState<DraftMap>({});
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [rollingBack, setRollingBack] = useState<string | null>(null);
  const [feedback, setFeedback] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [rev, setRev] = useState(0);

  useEffect(() => {
    setDirty(false);
    setFeedback('');
    setErrorMsg('');
  }, [harness.id]);

  useEffect(() => {
    if (!app.connected) return;
    const ctrl = new AbortController();
    setLoadError('');
    void app.api
      .get<{ inspection: HarnessNativeConfigInspection }>(
        `/api/v1/harnesses/${encodeURIComponent(harness.id)}/native-config`,
        ctrl.signal,
      )
      .then((res) => {
        if (ctrl.signal.aborted) return;
        setInspection(res.inspection);
        setDraft(buildDraftFromInspection(res.inspection));
        setDirty(false);
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setLoadError(err instanceof Error ? err.message : '读取底层配置失败');
      });
    return () => ctrl.abort();
  }, [app.api, app.connected, harness.id, rev]);

  const effectiveDraftContext = (() => {
    const raw = draft.contextWindow;
    if (typeof raw === 'string' && raw.trim()) {
      const n = Number(raw.trim());
      if (Number.isFinite(n) && n >= 4096) return Math.round(n);
    }
    return inspection?.defaultContextWindow ?? 200_000;
  })();

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!inspection || !inspection.writable || !app.connected || saving) return;

    const values: Record<string, string | number | boolean | null> = {};
    for (const f of inspection.fields) {
      const raw = draft[f.key];
      if (f.kind === 'boolean') {
        values[f.key] = Boolean(raw);
      } else if (f.kind === 'number') {
        const s = typeof raw === 'string' ? raw.trim() : '';
        if (!s) {
          values[f.key] = null;
        } else {
          const n = Number(s);
          if (!Number.isFinite(n)) {
            setErrorMsg(`「${f.label}」必须是有效数字`);
            return;
          }
          values[f.key] = n;
        }
      } else {
        const s = typeof raw === 'string' ? raw.trim() : '';
        values[f.key] = s ? s : null;
      }
    }

    const confirmed = await app.confirm(
      '写入引擎底层配置文件',
      `将把修改同步写入 ${inspection.configPath}。写入前会自动保存可回退快照，且不改动无关配置与凭据。`,
    );
    if (!confirmed) return;

    setSaving(true);
    setErrorMsg('');
    setFeedback('');
    try {
      const res = await app.api.request<{
        inspection: HarnessNativeConfigInspection;
        appliedKeys: string[];
        backupId: string | null;
      }>(`/api/v1/harnesses/${encodeURIComponent(harness.id)}/native-config`, {
        method: 'PUT',
        body: { values },
      });
      setInspection(res.inspection);
      setDraft(buildDraftFromInspection(res.inspection));
      setDirty(false);
      if (res.appliedKeys.length === 0) {
        setFeedback('配置内容与当前底层文件一致，未产生写入。');
      } else {
        setFeedback(`已同步写入 ${res.appliedKeys.length} 项配置，并生成可回退快照。`);
        app.notify('底层配置文件已更新并自动备份', 'ok');
        await app.refresh();
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '写入底层配置失败');
    } finally {
      setSaving(false);
    }
  };

  const handleRollback = async (backupId?: string) => {
    if (!inspection || !app.connected || rollingBack) return;
    const target = backupId
      ? inspection.backups.find((b) => b.id === backupId)
      : inspection.backups[0];
    if (!target) return;
    const confirmed = await app.confirm(
      '回退底层配置文件',
      `将把 ${inspection.configPath} 恢复为 ${new Date(target.createdAt).toLocaleString('zh-CN')} 之前的原始内容（${target.isInitialBaseline ? '初始基线备份' : target.summary}）。`,
    );
    if (!confirmed) return;

    setRollingBack(target.id);
    setErrorMsg('');
    setFeedback('');
    try {
      const res = await app.api.request<{
        inspection: HarnessNativeConfigInspection;
        restoredBackupId: string;
      }>(`/api/v1/harnesses/${encodeURIComponent(harness.id)}/native-config/rollback`, {
        method: 'POST',
        body: { backupId: target.id },
      });
      setInspection(res.inspection);
      setDraft(buildDraftFromInspection(res.inspection));
      setDirty(false);
      setFeedback('已回退到所选配置快照。');
      app.notify('已恢复底层配置文件快照', 'ok');
      await app.refresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '回退配置失败');
    } finally {
      setRollingBack(null);
    }
  };

  const groupedFields = (['model', 'context', 'behavior'] as const)
    .map((group) => ({
      group,
      label: GROUP_LABELS[group],
      fields: (inspection?.fields ?? []).filter((f) => f.group === group),
    }))
    .filter((section) => section.fields.length > 0);

  return (
    <div className="native-config-surface" data-section="harness-native-config">
      <Surface title="模型参数、上下文与自动压缩">
        {!app.connected && (
          <p className="p6-inline-note">桌面服务离线，暂无法读取或写入底层配置文件。</p>
        )}
        {loadError && (
          <p className="p6-inline-note" role="alert">
            {loadError}{' '}
            <button type="button" className="text-btn" onClick={() => setRev((n) => n + 1)}>
              重试
            </button>
          </p>
        )}
        {app.connected && !inspection && !loadError && (
          <p className="p6-inline-note" role="status">正在读取底层配置文件与上下文能力…</p>
        )}
        {inspection && (
          <>
            <div className="native-config-head">
              <div className="native-config-path">
                <span className="native-format-pill">{inspection.format.toUpperCase()}</span>
                <code>{inspection.configPath ?? '不直接改写本地文件'}</code>
              </div>
              <span className={`badge ${inspection.exists ? 'good' : ''}`}>
                {!inspection.writable
                  ? '只读参考'
                  : inspection.exists
                    ? '已读取本机配置'
                    : '保存后自动创建'}
              </span>
            </div>

            <div className="native-ctx-summary">
              <div className="native-ctx-card">
                <small>默认上下文长度</small>
                <strong>{formatTokensFull(inspection.defaultContextWindow)}</strong>
                <span>{SOURCE_LABELS[inspection.defaultContextWindowSource] ?? '模型目录'}</span>
              </div>
              <div className="native-ctx-card">
                <small>当前生效上下文</small>
                <strong>{formatTokensFull(inspection.effectiveContextWindow)}</strong>
                <span>
                  {inspection.effectiveContextWindow === inspection.defaultContextWindow
                    ? '使用默认长度'
                    : '已自定义覆盖'}
                </span>
              </div>
              <div className="native-ctx-card">
                <small>自动压缩时机</small>
                <strong>
                  {inspection.effectiveCompactThresholdPct === 0
                    ? '已关闭自动压缩'
                    : inspection.effectiveCompactThresholdPct !== null
                      ? `${inspection.effectiveCompactThresholdPct}%`
                      : '由引擎默认决定'}
                </strong>
                <span>
                  {inspection.effectiveCompactTokenLimit
                    ? `约 ${formatTokensFull(inspection.effectiveCompactTokenLimit)}`
                    : '不自动触发'}
                </span>
              </div>
            </div>

            {!inspection.writable ? (
              <p className="p6-inline-note">
                <Icon name="shield" size={13} /> {inspection.readonlyReason ?? '此引擎不支持直接写入底层配置文件。'}
              </p>
            ) : (
              <form
                className="detail-form native-config-form"
                data-form="harness-native-config"
                onSubmit={(e) => void handleSave(e)}
              >
                <datalist id={datalistId}>
                  {inspection.detectedModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.displayName}
                      {m.contextWindow ? ` (${formatContextTokensShort(m.contextWindow)})` : ''}
                    </option>
                  ))}
                </datalist>

                {groupedFields.map((section) => (
                  <div key={section.group} className="native-field-section">
                    <h4>{section.label}</h4>
                    <div className="native-field-grid">
                      {section.fields.map((f) => {
                        const fieldVal = draft[f.key];
                        const isContextField = f.key === 'contextWindow';
                        const isCompactPctField = f.key === 'autoCompactPct';
                        const isCompactTokenField =
                          f.key === 'autoCompactTokenLimit' || f.key === 'reservedContextSize';
                        return (
                          <div key={f.key} className="native-field-item">
                            {f.kind === 'boolean' ? (
                              <label className="desk-check native-bool-field">
                                <input
                                  type="checkbox"
                                  aria-label={f.label}
                                  checked={Boolean(fieldVal)}
                                  disabled={saving || Boolean(rollingBack)}
                                  onChange={(e) => {
                                    setDraft((prev) => ({ ...prev, [f.key]: e.target.checked }));
                                    setDirty(true);
                                  }}
                                />
                                <span>
                                  <strong>{f.label}</strong>
                                  <code className="native-key-tag">{f.nativeKey}</code>
                                </span>
                              </label>
                            ) : (
                              <label className="field">
                                <span className="native-field-label">
                                  <span>{f.label}</span>
                                  <code className="native-key-tag">{f.nativeKey}</code>
                                </span>
                                {f.kind === 'select' ? (
                                  <AtelierSelect
                                    aria-label={f.label}
                                    value={typeof fieldVal === 'string' ? fieldVal : ''}
                                    disabled={saving || Boolean(rollingBack)}
                                    onChange={(e) => {
                                      setDraft((prev) => ({ ...prev, [f.key]: e.target.value }));
                                      setDirty(true);
                                    }}
                                  >
                                    {(f.options ?? []).map((opt) => (
                                      <option key={opt.value} value={opt.value}>
                                        {opt.label}
                                      </option>
                                    ))}
                                  </AtelierSelect>
                                ) : (
                                  <input
                                    type={f.kind === 'number' ? 'number' : 'text'}
                                    aria-label={f.label}
                                    list={f.key === 'model' || f.key === 'smallModel' || f.key === 'compactionModel' || f.key === 'leadModel' ? datalistId : undefined}
                                    min={f.min}
                                    max={f.max}
                                    step={f.step}
                                    placeholder={f.placeholder}
                                    value={typeof fieldVal === 'string' ? fieldVal : ''}
                                    disabled={saving || Boolean(rollingBack)}
                                    onChange={(e) => {
                                      setDraft((prev) => ({ ...prev, [f.key]: e.target.value }));
                                      setDirty(true);
                                    }}
                                  />
                                )}
                              </label>
                            )}
                            <small className="native-field-desc">{f.description}</small>

                            {isContextField && (
                              <div className="native-preset-row" aria-label="快捷上下文长度">
                                <button
                                  type="button"
                                  className={!fieldVal ? 'is-selected' : undefined}
                                  disabled={saving}
                                  onClick={() => {
                                    setDraft((prev) => ({ ...prev, [f.key]: '' }));
                                    setDirty(true);
                                  }}
                                >
                                  使用默认 ({formatContextTokensShort(inspection.defaultContextWindow)})
                                </button>
                                {CONTEXT_PRESETS.map((p) => (
                                  <button
                                    key={p.label}
                                    type="button"
                                    className={String(p.value) === String(fieldVal) ? 'is-selected' : undefined}
                                    disabled={saving}
                                    onClick={() => {
                                      setDraft((prev) => ({ ...prev, [f.key]: String(p.value) }));
                                      setDirty(true);
                                    }}
                                  >
                                    {p.label}
                                  </button>
                                ))}
                              </div>
                            )}

                            {(isCompactPctField || isCompactTokenField) && (
                              <div className="native-preset-row" aria-label="快捷自动压缩时机">
                                <button
                                  type="button"
                                  className={!fieldVal ? 'is-selected' : undefined}
                                  disabled={saving}
                                  onClick={() => {
                                    setDraft((prev) => ({ ...prev, [f.key]: '' }));
                                    setDirty(true);
                                  }}
                                >
                                  跟随默认
                                </button>
                                {COMPACT_PCT_PRESETS.map((pct) => {
                                  const computedVal = isCompactPctField
                                    ? pct
                                    : f.key === 'reservedContextSize'
                                      ? Math.max(4096, Math.round((effectiveDraftContext * (100 - pct)) / 100))
                                      : Math.max(4096, Math.round((effectiveDraftContext * pct) / 100));
                                  return (
                                    <button
                                      key={pct}
                                      type="button"
                                      className={String(computedVal) === String(fieldVal) ? 'is-selected' : undefined}
                                      disabled={saving}
                                      onClick={() => {
                                        setDraft((prev) => ({ ...prev, [f.key]: String(computedVal) }));
                                        setDirty(true);
                                      }}
                                    >
                                      {pct}%
                                      {isCompactTokenField ? ` (${formatContextTokensShort(computedVal)})` : ''}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}

                {errorMsg && (
                  <p className="p6-inline-note" role="alert">
                    {errorMsg}
                  </p>
                )}
                {feedback && (
                  <p className="p6-inline-note" role="status">
                    {feedback}
                  </p>
                )}

                <div className="side-footer native-config-actions">
                  <button
                    type="submit"
                    className="btn primary"
                    disabled={saving || Boolean(rollingBack) || !dirty}
                  >
                    {saving ? '正在写入底层配置…' : '应用到底层配置'}
                  </button>
                  <button
                    type="button"
                    className="btn subtle"
                    disabled={saving || Boolean(rollingBack) || !dirty}
                    onClick={() => {
                      setDraft(buildDraftFromInspection(inspection));
                      setDirty(false);
                      setErrorMsg('');
                      setFeedback('');
                    }}
                  >
                    放弃未保存修改
                  </button>
                  {inspection.backups.length > 0 && (
                    <button
                      type="button"
                      className="btn"
                      disabled={saving || Boolean(rollingBack)}
                      onClick={() => void handleRollback()}
                    >
                      <Icon name="back" size={13} />
                      {rollingBack ? '正在回退…' : '回退到上一次'}
                    </button>
                  )}
                </div>
              </form>
            )}

            {inspection.backups.length > 0 && (
              <details className="native-backup-panel">
                <summary>
                  配置备份与回退历史（共 {inspection.backups.length} 份快照，已永久保留初始基线）
                </summary>
                <div className="native-backup-list">
                  {inspection.backups.map((b) => (
                    <div key={b.id} className="native-backup-row">
                      <div className="fit">
                        <strong>
                          {new Date(b.createdAt).toLocaleString('zh-CN')}
                          {b.isInitialBaseline && (
                            <span className="native-baseline-pill">初始基线</span>
                          )}
                        </strong>
                        <small>
                          {b.summary} · {b.existedBefore ? `原文件 ${b.sizeBytes} B` : '修改前文件不存在'}
                        </small>
                      </div>
                      <button
                        type="button"
                        className="btn subtle"
                        disabled={saving || Boolean(rollingBack)}
                        onClick={() => void handleRollback(b.id)}
                      >
                        {rollingBack === b.id ? '恢复中…' : '恢复此快照'}
                      </button>
                    </div>
                  ))}
                </div>
              </details>
            )}
          </>
        )}
      </Surface>
    </div>
  );
}
