import { useEffect, useState } from 'react';
import type { DeskApp } from './desk-types';
import { Icon, Surface } from './blue-ui';
import { ready, engineStatus } from './engine-profiles';

interface HealthPayload {
  status?: string;
  daemonVersion?: string;
  pluginSafeMode?: boolean;
  emptyComposition?: boolean;
  protocolVersion?: string;
  port?: number;
  uptimeSec?: number;
  desktopId?: string;
  desktopName?: string;
  lanEnabled?: boolean;
}

interface KernelDiagPayload {
  emptyComposition?: boolean;
  tables?: string[];
  loadedInProcessEntries?: string[];
  activeIsolatedInstances?: string[];
  authProviders?: string[];
  httpRoutes?: unknown[];
}

function formatUptime(sec?: number): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec)) return '';
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function DiagnosticsPanel({ app }: { app: DeskApp }) {
  const [health, setHealth] = useState<HealthPayload | null>(null);
  const [kernel, setKernel] = useState<KernelDiagPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [probing, setProbing] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  const load = async () => {
    if (!app.connected) return;
    setLoading(true);
    setError('');
    try {
      const [h, k] = await Promise.all([
        app.api.get<HealthPayload>('/api/v1/health').catch(() => null),
        app.api.get<KernelDiagPayload>('/api/v1/diagnostics/kernel').catch(() => null),
      ]);
      setHealth(h);
      setKernel(k);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app.connected]);

  const reprobeAll = async () => {
    if (!app.connected || probing) return;
    setProbing(true);
    try {
      await app.api.get('/api/v1/harnesses?refresh=1');
      await app.refresh();
      await load();
      app.notify('已完成全部引擎重新探测与体检刷新', 'ok');
    } catch (err) {
      app.notify(err instanceof Error ? err.message : '重新探测失败', 'error');
    } finally {
      setProbing(false);
    }
  };

  const readyEngines = app.harnesses.filter(ready);
  const enabledPlugins = app.plugins.filter((p) => p.enabled !== false);
  const erroredPlugins = app.plugins.filter((p) => Boolean(p.loadError) || p.runtimeState === 'FAILED');
  const pendingPlugins = app.plugins.filter((p) => p.runtimeState === 'PENDING');
  const disabledPlugins = app.plugins.filter((p) => p.enabled === false);

  const buildSanitizedReport = () => {
    const lines = [
      '# HarnessMate Desktop 脱敏诊断报告',
      `- 生成时间：${new Date().toISOString()}`,
      `- 连接状态：${app.connected ? '在线' : '离线'}`,
      `- 版本：${health?.daemonVersion ?? '未知'}${health?.port ? ` · 端口 ${health.port}` : ''}`,
      `- 工作区数量：${app.workspaces.length} · 活跃会话：${app.sessions.filter((s) => s.status !== 'archived').length}`,
      `- 内核表数：${kernel?.tables?.length ?? '未知'} · 注册路由：${kernel?.httpRoutes?.length ?? '未知'} · 内置入口：${kernel?.loadedInProcessEntries?.length ?? '未知'} · 隔离实例：${kernel?.activeIsolatedInstances?.length ?? '未知'} · 安全模式：${health?.pluginSafeMode ? '是' : '否'}`,
      '',
      '## CLI 引擎就绪矩阵',
      ...app.harnesses.map(
        (h) => `- ${h.displayName} (${h.id}): ${engineStatus(h)} · 版本=${h.version ?? '-'} · 模型=${h.models.length > 0 ? `${h.models.length} 个` : h.health === 'ready' ? '动态目录' : '0 个'}`,
      ),
      '',
      '## 插件健康摘要',
      `- 总数：${app.plugins.length} · 已启用：${enabledPlugins.length} · 已停用：${disabledPlugins.length} · 等待服务：${pendingPlugins.length} · 异常：${erroredPlugins.length}`,
      ...(erroredPlugins.length > 0
        ? [
            '',
            '### 异常插件',
            ...erroredPlugins.map((p) => `- ${p.name} (${p.instanceId ?? p.id}): ${p.loadError ?? p.runtimeState}`),
          ]
        : []),
    ];
    return lines.join('\n');
  };

  const copyReport = async () => {
    try {
      await navigator.clipboard.writeText(buildSanitizedReport());
      setCopied(true);
      app.notify('已复制脱敏诊断报告（不含任何密钥或本地令牌）', 'ok');
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      app.notify('无法写入剪贴板', 'error');
    }
  };

  return (
    <div className="stack" style={{ gap: 16 }}>
      <div className="hm-kpi-strip" role="region" aria-label="系统健康关键指标">
        <div className="hm-kpi-card">
          <span>桌面服务</span>
          <strong className={app.connected ? 'good' : 'bad'}>{app.connected ? '运行正常' : '已断开'}</strong>
          <small>
            {health?.daemonVersion
              ? `v${health.daemonVersion}${health.port ? ` · :${health.port}` : ''}${health.uptimeSec != null ? ` · 已运行 ${formatUptime(health.uptimeSec)}` : ''}`
              : app.connected
                ? '本地服务在线'
                : '等待服务连接'}
          </small>
        </div>
        <div className="hm-kpi-card">
          <span>就绪 CLI 引擎</span>
          <strong>
            {readyEngines.length} / {app.harnesses.length}
          </strong>
          <small>
            {readyEngines.length > 3
              ? `${readyEngines.slice(0, 2).map((h) => h.displayName).join(' · ')} 等 ${readyEngines.length} 个`
              : readyEngines.map((h) => h.displayName).join(' · ') || '暂无就绪引擎'}
          </small>
        </div>
        <div className="hm-kpi-card">
          <span>插件健康度</span>
          <strong className={erroredPlugins.length ? 'bad' : 'good'}>
            {erroredPlugins.length ? `${erroredPlugins.length} 项异常` : `${enabledPlugins.length} 项正常`}
          </strong>
          <small>
            已停用 {disabledPlugins.length} · 等待 {pendingPlugins.length}
          </small>
        </div>
        <div className="hm-kpi-card">
          <span>内核表 / 路由</span>
          <strong>
            {kernel?.tables?.length ?? 6} / {kernel?.httpRoutes?.length ?? '-'}
          </strong>
          <small>
            {kernel
              ? `内置 ${kernel.loadedInProcessEntries?.length ?? 0} · 隔离 ${kernel.activeIsolatedInstances?.length ?? 0}`
              : health?.pluginSafeMode
                ? '安全模式'
                : '标准微内核'}
          </small>
        </div>
      </div>

      {error && <p role="alert">{error}</p>}

      <div className="flex" style={{ gap: 8, flexWrap: 'wrap' }}>
        <button type="button" className="btn primary" disabled={!app.connected || loading} onClick={() => void load()}>
          <Icon name="history" size={13} />
          {loading ? '正在体检…' : '重新体检'}
        </button>
        <button type="button" className="btn" disabled={!app.connected || probing} onClick={() => void reprobeAll()}>
          <Icon name="nodes" size={13} />
          {probing ? '正在重新探测引擎…' : '强制刷新全部引擎探测'}
        </button>
        <button type="button" className="btn" onClick={() => void copyReport()}>
          <Icon name="copy" size={13} />
          {copied ? '已复制诊断报告' : '复制脱敏诊断报告'}
        </button>
        <button type="button" className="btn subtle" onClick={() => app.go('connect', undefined, 'plugins')}>
          打开插件列表
        </button>
      </div>

      <div className="detail-cols">
        <Surface title="CLI 引擎就绪矩阵">
          <div className="stack" style={{ gap: 6 }}>
            {app.harnesses.map((h) => (
              <div key={h.id} className="route-row" style={{ paddingBlock: 8 }}>
                <div className="fit">
                  <strong>{h.displayName}</strong>
                  <p className="meta">
                    {h.version ? `v${h.version}` : '未检测到版本'} · {h.models.length > 0 ? `${h.models.length} 个模型` : ready(h) ? '动态模型目录' : '0 个模型'}
                  </p>
                </div>
                <div className="flex" style={{ gap: 6 }}>
                  <span className={'badge ' + (ready(h) ? 'good' : '')}>{engineStatus(h)}</span>
                  <button type="button" className="btn subtle" onClick={() => app.go('engine-detail', h.id)}>
                    详情
                  </button>
                </div>
              </div>
            ))}
          </div>
        </Surface>

        <Surface title="插件异常与可选能力检查">
          {erroredPlugins.length > 0 ? (
            <div className="stack" style={{ gap: 8 }}>
              {erroredPlugins.map((p) => (
                <div key={p.instanceId ?? p.id} className="route-row">
                  <div className="fit">
                    <strong>{p.name}</strong>
                    <p role="alert" className="meta">
                      {p.loadError ?? p.runtimeState}
                    </p>
                  </div>
                  <button type="button" className="btn" onClick={() => app.go('plugin-detail', p.instanceId ?? p.id)}>
                    排查
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <div className="desk-clear" role="status">
              <Icon name="check" size={14} />
              <span>当前全部已启用插件均无加载错误。</span>
            </div>
          )}

          {disabledPlugins.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <p className="bLabel" style={{ marginBottom: 6 }}>
                当前已停用的可选插件（{disabledPlugins.length}）
              </p>
              <div className="stack" style={{ gap: 4 }}>
                {disabledPlugins.slice(0, 8).map((p) => (
                  <div key={p.instanceId ?? p.id} className="route-row" style={{ paddingBlock: 6 }}>
                    <div className="fit">
                      <strong>{p.name}</strong>
                      <p className="meta">{p.description ?? p.id}</p>
                    </div>
                    <button type="button" className="btn subtle" onClick={() => app.go('plugin-detail', p.instanceId ?? p.id)}>
                      管理
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </Surface>
      </div>
    </div>
  );
}
