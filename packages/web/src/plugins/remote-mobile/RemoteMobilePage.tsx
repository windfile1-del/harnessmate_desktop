import type { RemoteAccessStatusDto } from '@harnessmate/plugin-api';
import { Check, Copy, QrCode, RefreshCw, Shield, Smartphone, Wifi } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { confirmedPairingQr } from './paired-qr';
import { useCallback, useEffect, useRef, useState } from 'react';
import { copyText } from '../../lib/clipboard';
import type { TrustedModulePageBridge } from '../../slots/TrustedPluginModuleHost';
import {
  formatTlsExpiry,
  getRemoteHttpsUrl,
  REMOTE_TLS_SETUP_SNIPPET,
  watchActivePairing,
  withoutExpiredPairing,
} from './pairing-status';

function formatRelative(ts: number): string {
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} 小时前`;
  return `${Math.floor(hrs / 24)} 天前`;
}

export function RemoteMobilePage({ bridge }: { bridge: TrustedModulePageBridge }) {
  const [status, setStatus] = useState<RemoteAccessStatusDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const pending = useRef<{ controller: AbortController; mutation: boolean } | null>(null);

  const callRemote = useCallback(
    async <T,>(method: string, args: unknown[], signal: AbortSignal): Promise<T> => {
      const res = (await bridge.services.call('remote.access.v1', method, args, {
        instanceId: bridge.instanceId,
        signal,
      })) as { value?: { ok?: boolean; value?: T; error?: { message?: string } } };
      const wrapped = res?.value;
      if (!wrapped?.ok) {
        throw new Error(wrapped?.error?.message ?? '远程访问服务不可用');
      }
      return wrapped.value as T;
    },
    [bridge],
  );

  const requestStatus = useCallback(async (
    run: (signal: AbortSignal) => Promise<RemoteAccessStatusDto>,
    options: {
      background?: boolean;
      mutation?: boolean;
      failureTitle?: string;
      onSuccess?: (data: RemoteAccessStatusDto) => void;
    } = {},
  ) => {
    const previous = pending.current;
    if (previous && (!options.mutation || previous.mutation)) return;

    // A status poll must not overwrite a newly created pairing or toggle.
    const request = { controller: new AbortController(), mutation: Boolean(options.mutation) };
    pending.current = request;
    previous?.controller.abort();
    if (!options.background) setLoading(true);
    try {
      const data = await run(request.controller.signal);
      if (pending.current !== request) return;
      setStatus(withoutExpiredPairing(data));
      setError(null);
      options.onSuccess?.(data);
    } catch (err) {
      if (pending.current !== request) return;
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      if (options.failureTitle) void bridge.toast(options.failureTitle, msg, 'error').catch(() => {});
    } finally {
      if (pending.current === request) {
        pending.current = null;
        if (!options.background) setLoading(false);
      }
    }
  }, [bridge]);

  const refreshStatus = useCallback((background = false) => requestStatus(
    (signal) => callRemote<RemoteAccessStatusDto>('getStatus', [], signal),
    { background },
  ), [callRemote, requestStatus]);

  useEffect(() => {
    void refreshStatus();
    return () => {
      const previous = pending.current;
      pending.current = null;
      previous?.controller.abort();
    };
  }, [refreshStatus]);

  const remoteUrl = getRemoteHttpsUrl(status?.remoteUrl);
  const pairing = remoteUrl && status?.lanEnabled && status.remoteTlsConfigured ? status.activePairing : null;
  const pairQr = confirmedPairingQr(pairing, remoteUrl ?? undefined, status?.tlsFingerprint256);
  const expiresAt = pairing?.expiresAt;
  useEffect(() => {
    if (expiresAt === undefined) return;
    const refresh = () => { void refreshStatus(true); };
    const stopWatching = watchActivePairing(expiresAt, refresh, () => {
      setStatus((current) => current && withoutExpiredPairing(current));
      refresh();
    });
    return stopWatching;
  }, [expiresAt, refreshStatus]);

  const handleToggleLan = async () => {
    if (!status || (!status.lanEnabled && !status.remoteTlsConfigured)) return;
    await requestStatus(
      (signal) => callRemote<RemoteAccessStatusDto>('updateConfig', [{ lanEnabled: !status.lanEnabled }], signal),
      {
        mutation: true,
        failureTitle: '更新远程配置失败',
        onSuccess: (next) => {
          void bridge.toast(
            next.lanEnabled ? '已开启局域网远程访问' : '已关闭局域网远程访问',
            next.restartRequired ? '请重启桌面端 Daemon 以应用网络监听地址变更。' : undefined,
            'info',
          ).catch(() => {});
        },
      },
    );
  };

  const handleCreatePairing = () => requestStatus(
    (signal) => callRemote<RemoteAccessStatusDto>('createPairing', [{}], signal),
    { mutation: true, failureTitle: '生成配对码失败' },
  );

  const handleRevokeDevice = (deviceId: string) => requestStatus(
    async (signal) => {
      await callRemote<{ revoked: boolean }>('revokeDevice', [{ deviceId }], signal);
      return callRemote<RemoteAccessStatusDto>('getStatus', [], signal);
    },
    {
      mutation: true,
      failureTitle: '吊销设备失败',
      onSuccess: () => {
        void bridge.toast('已吊销该移动设备的远程访问凭证', undefined, 'info').catch(() => {});
      },
    },
  );

  const copyAddress = async (url: string) => {
    try {
      await copyText(url);
      setCopiedUrl(url);
    } catch {
      void bridge.toast('复制地址失败', '请手动选择并复制 HTTPS 地址。', 'warning').catch(() => {});
    }
  };

  useEffect(() => {
    if (!copiedUrl) return;
    const timer = setTimeout(() => setCopiedUrl(null), 1500);
    return () => clearTimeout(timer);
  }, [copiedUrl]);

  const activeDevices = (status?.pairedDevices ?? []).filter((d) => !d.revokedAt);

  return (
    <div
      data-testid="remote-mobile-plugin-page"
      className="mx-auto flex h-full w-full max-w-[960px] flex-col gap-4 overflow-y-auto p-4 sm:p-6"
    >
      <div className="hm-secondary-hero">
        <div>
          <h2 className="text-[17px] font-semibold tracking-tight text-[var(--text-primary)]">
            手机联动
          </h2>
          <p className="mt-0.5 text-[12px] text-[var(--text-muted)]">
            使用一次性配对码连接手机，并管理设备的远程访问权限。
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refreshStatus()}
          disabled={loading}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          style={{ border: '1px solid var(--border-hairline)' }}
        >
          <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
          刷新
        </button>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-xl px-3.5 py-2.5 text-[12px] text-[var(--accent-rose)]"
          style={{
            backgroundColor: 'var(--accent-rose-soft)',
            border: '1px solid color-mix(in srgb, var(--accent-rose) 35%, transparent)',
          }}
        >
          {error}
        </div>
      )}

      <div
        className="flex items-center justify-between gap-4 rounded-xl p-4"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        <div className="flex items-start gap-2.5">
          <Wifi
            size={16}
            className="mt-0.5 shrink-0"
            style={{
              color: status?.lanEnabled ? 'var(--accent-emerald)' : 'var(--text-muted)',
            }}
          />
          <div>
            <div className="text-[13px] font-medium text-[var(--text-primary)]">
              开启局域网 / Tailscale 远程访问
            </div>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
              默认仅允许本机访问。开启后，移动设备必须使用 HTTPS 和一次性配对码连接。
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void handleToggleLan()}
          disabled={!status || loading || (!status.lanEnabled && !status.remoteTlsConfigured)}
          role="switch"
          aria-checked={Boolean(status?.lanEnabled)}
          aria-label="局域网或 Tailscale 远程访问"
          className="relative h-6 w-11 shrink-0 cursor-pointer rounded-full transition-colors disabled:cursor-default disabled:opacity-60"
          style={{
            backgroundColor: status?.lanEnabled ? 'var(--accent-emerald)' : 'var(--border-strong)',
          }}
        >
          <span
            className="absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white transition-transform"
            style={{
              transform: status?.lanEnabled ? 'translateX(20px)' : 'translateX(0)',
            }}
          />
        </button>
      </div>

      {status && (
        <div
          className="space-y-2 rounded-xl p-4 text-[12px]"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
            <span>远程 HTTPS 地址</span>
            <span className="font-mono-code">{status.desktopName}</span>
          </div>
          {remoteUrl ? (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5">
                <span className="min-w-0 break-all font-mono-code text-[var(--text-primary)]">{remoteUrl}</span>
                <button
                  type="button"
                  aria-label="复制远程 HTTPS 地址"
                  onClick={() => void copyAddress(remoteUrl)}
                  className="shrink-0 cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  {copiedUrl === remoteUrl ? (
                    <Check size={13} className="text-[var(--accent-emerald)]" />
                  ) : (
                    <Copy size={13} />
                  )}
                </button>
              </div>
              {status.tlsFingerprint256 && (
                <div className="space-y-1 rounded-lg bg-[var(--bg-surface)] px-2.5 py-2 text-[11px]">
                  <div className="flex items-center justify-between gap-2 text-[var(--text-muted)]">
                    <span>TLS 证书 SHA-256 指纹{formatTlsExpiry(status.tlsValidTo) ? `（有效期至 ${formatTlsExpiry(status.tlsValidTo)}）` : ''}</span>
                    <button
                      type="button"
                      aria-label="复制 TLS 证书指纹"
                      onClick={() => void copyAddress(status.tlsFingerprint256!)}
                      className="shrink-0 cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      {copiedUrl === status.tlsFingerprint256 ? (
                        <Check size={12} className="text-[var(--accent-emerald)]" />
                      ) : (
                        <Copy size={12} />
                      )}
                    </button>
                  </div>
                  <div className="break-all font-mono-code text-[10.5px] text-[var(--text-secondary)]">
                    {status.tlsFingerprint256}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-2 text-[var(--text-muted)]">
              <p>
                {!status.remoteTlsConfigured
                  ? (status.tlsDiagnostic?.hint ?? '未配置远程 TLS。请先配置手机可验证的证书、私钥与 HTTPS 地址，然后重启桌面端。')
                  : status.lanEnabled
                    ? '远程 HTTPS 未在监听。请重启桌面端应用远程设置后刷新此页。'
                    : '开启远程访问并重启桌面端后，实际可用的 HTTPS 地址会显示在此处。'}
              </p>
              {!status.remoteTlsConfigured && (
                <details className="rounded-lg bg-[var(--bg-surface)] px-3 py-2 text-[11.5px]">
                  <summary className="cursor-pointer font-medium text-[var(--text-secondary)]">
                    查看 HTTPS / Tailscale 证书配置步骤
                  </summary>
                  <div className="mt-2 space-y-2">
                    <p>桌面端禁止明文 HTTP 局域网监听。请设置以下三个环境变量（私钥请保存在仓库外目录）后重启桌面端：</p>
                    <pre className="overflow-x-auto rounded-md bg-[var(--bg-elevated)] p-2 font-mono-code text-[10.5px] text-[var(--text-primary)]">
                      {REMOTE_TLS_SETUP_SNIPPET}
                    </pre>
                    <button
                      type="button"
                      onClick={() => void copyAddress(REMOTE_TLS_SETUP_SNIPPET)}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                      style={{ border: '1px solid var(--border-hairline)' }}
                    >
                      {copiedUrl === REMOTE_TLS_SETUP_SNIPPET ? <Check size={12} /> : <Copy size={12} />}
                      {copiedUrl === REMOTE_TLS_SETUP_SNIPPET ? '已复制命令模板' : '复制 PowerShell 配置模板'}
                    </button>
                  </div>
                </details>
              )}
            </div>
          )}
        </div>
      )}

      <div
        className="rounded-2xl p-4"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-[13px] font-medium text-[var(--text-primary)]">
            <QrCode size={15} className="text-[var(--accent-star)]" />
            <span>配对新移动设备</span>
          </div>
          <button
            type="button"
            onClick={() => void handleCreatePairing()}
            disabled={!remoteUrl || loading}
            className="cursor-pointer rounded-xl px-3 py-1.5 text-[12px] font-medium disabled:cursor-default disabled:opacity-60"
            style={{ backgroundColor: 'var(--action-bg)', color: 'var(--action-text)' }}
          >
            {pairing ? '刷新配对码' : '生成配对码'}
          </button>
        </div>

        {pairing && (
          <div className="mt-4 flex flex-col items-center gap-4 sm:flex-row">
            {pairQr && (
              <div className="rounded-xl bg-white p-3">
                <QRCodeSVG value={pairQr} size={186} marginSize={4} level="M" title="手机扫码配对桌面端" />
              </div>
            )}
            <div className="flex-1 space-y-2 text-center sm:text-left">
              <div className="text-[11.5px] text-[var(--text-muted)]">6 位一次性配对短码（5 分钟有效）</div>
              <div className="font-mono-code text-[28px] font-bold tracking-[0.22em] text-[var(--accent-star)]">
                {pairing.code}
              </div>
              <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                在手机端桌面配对页{pairQr ? '扫码，或' : ''}输入上方 HTTPS 地址和配对码，核对证书指纹后确认。
              </p>
            </div>
          </div>
        )}
      </div>

      <div>
        <div className="mb-2 flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--text-secondary)]">
          <Shield size={13} />
          <span>已配对设备（{activeDevices.length}）</span>
        </div>
        {activeDevices.length === 0 ? (
          <div
            className="rounded-xl p-3.5 text-center text-[12px] text-[var(--text-muted)]"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              border: '1px solid var(--border-hairline)',
            }}
          >
            尚未配对任何移动设备
          </div>
        ) : (
          <div className="space-y-1.5">
            {activeDevices.map((d) => (
              <div
                key={d.id}
                className="flex items-center justify-between rounded-xl px-3.5 py-2.5"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                <div className="flex items-center gap-2.5">
                  <Smartphone size={14} className="text-[var(--accent-emerald)]" />
                  <div>
                    <div className="text-[12.5px] font-medium text-[var(--text-primary)]">{d.deviceName}</div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      {d.platform} · 最近活跃 {d.lastSeenAt ? formatRelative(d.lastSeenAt) : '从未'}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void handleRevokeDevice(d.id)}
                  disabled={loading}
                  className="cursor-pointer rounded-lg px-2.5 py-1 text-[11.5px] text-[var(--accent-rose)] hover:bg-[var(--accent-rose-soft)] disabled:opacity-60"
                >
                  吊销
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
