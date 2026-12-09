import { useState } from 'react';
import type { ReactNode } from 'react';
import { RefreshCw, Plus, Trash2, X } from 'lucide-react';
import type { TrustedModulePageBridge } from '../../slots/TrustedPluginModuleHost';
import { SettingsSurface } from './SettingsView';
import { HarnessBadge } from '../../components/BrandMark';
import { canStartHarness, describeHarnessAvailability } from '../../lib/harness-availability';
import { useManagementStore as useAppStore } from './store';
function ModalHeader({
  title,
  subtitle,
  onClose,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
}) {
  return (
    <div
      className="flex items-start justify-between gap-4 px-5 py-4"
      style={{ borderBottom: '1px solid var(--border-hairline)' }}
    >
      <div>
        <h3 className="text-[15.5px] font-semibold tracking-tight text-[var(--text-primary)]">
          {title}
        </h3>
        {subtitle && <p className="mt-0.5 text-[12px] text-[var(--text-muted)]">{subtitle}</p>}
      </div>
      <button
        type="button"
        onClick={onClose}
        className="cursor-pointer rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <X size={16} />
      </button>
    </div>
  );
}

const DEFAULT_ACP_ARGS = ['acp', '--stdio'];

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

export function HarnessCenterModal({ onClose, onOpenSettings, bridge }: {
  onClose: () => void;
  onOpenSettings: () => void;
  bridge: TrustedModulePageBridge;
}) {
  const { harnesses, harnessesLoading, harnessesError, refreshHarnesses, registerCustomHarness, deleteCustomHarness, pushToast } =
    useAppStore();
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
      <ModalHeader
        title="本机 CLI Harness 引擎管理"
        subtitle="实时探测本机 CLI 版本、订阅身份与动态模型目录，并支持注册任意 ACP CLI"
        onClose={onClose}
      />

      <div className="max-h-[480px] space-y-3 overflow-y-auto p-5">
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
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => void handleAddCustom()}
                className="cursor-pointer rounded-lg px-3 py-1.5 text-[12px] font-medium text-white"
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
            return (
              <div
                key={h.id}
                className="rounded-xl p-3.5"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border-hairline)',
                }}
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
                  {h.isCustom && (
                    <button
                      type="button"
                      onClick={() => void deleteCustomHarness(h.id)}
                      className="cursor-pointer rounded p-1 text-[var(--text-muted)] hover:text-[var(--accent-rose)]"
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>

                <div className="mt-2 space-y-1 text-[11.5px] text-[var(--text-secondary)]">
                  <div>协议：{h.protocolLabel}</div>
                  {h.driverId && (
                    <div className="font-mono-code text-[10.5px] text-[var(--text-muted)]">
                      驱动：{h.driverId} · 实例：{h.instanceId ?? h.id}
                      {h.capabilitiesV2?.transport ? ` · ${h.capabilitiesV2.transport}` : ''}
                    </div>
                  )}
                  {h.accountSummary && <div>账号 / 网关：{h.accountSummary}</div>}
                  <div className="break-all font-mono-code text-[11px] text-[var(--text-muted)]">
                    可执行路径：{h.binaryPath ?? '未检测到'}
                  </div>
                  {!ready && (
                    <div className="space-y-1">
                      <p>{status.hint}</p>
                      {h.healthMessage && <p className="break-words text-[var(--text-muted)]">{h.healthMessage}</p>}
                      <button
                        type="button"
                        onClick={onOpenSettings}
                        className="underline text-[var(--accent-indigo)]"
                      >
                        打开实例配置
                      </button>
                    </div>
                  )}
                </div>
                <div className="mt-2.5">
                  <SettingsSurface bridge={bridge} harness={h} onRefresh={() => void handleRefresh()} />
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
