import { useEffect, useState, useRef } from 'react';
import type { PluginSettingsDescriptorV1 } from '@harnessmate/protocol';
import type { TrustedModulePageBridge } from '../../slots/TrustedPluginModuleHost';
import { daemonApi } from '../../api/client';
import { useManagementStore } from './store';
const field = 'w-full rounded-lg border border-[var(--border-hairline)] bg-transparent p-2';
function SettingsEditor({ item, onSaved }: { item: PluginSettingsDescriptorV1; onSaved(): void }) {
  const [config, setConfig] = useState<Record<string, unknown>>(item.config);
  const [error, setError] = useState('');
  return <details className="manage-config">
    <summary>{item.instanceId}<small>配置版本 {item.schemaVersion}</small></summary>
    {Object.entries(item.settings).map(([key, schema]) => <label className="block" key={key}>{schema.description ?? key}
      {schema.type === 'boolean' ? <input type="checkbox" checked={Boolean(config[key] ?? schema.default)} onChange={e => setConfig({ ...config, [key]: e.target.checked })} />
        : key === 'transport' && item.pluginId === 'core.harness.zcode' ? (
          <select aria-label={key} className={field} value={String(config[key] ?? 'auto')} onChange={e => setConfig({ ...config, [key]: e.target.value })}>
            <option value="auto">auto（优先 ACP，回退 App-Server）</option>
            <option value="acp">acp（zcode-acp-server）</option>
            <option value="app-server">app-server（zcode app-server --stdio）</option>
          </select>
        )
        : schema.type === 'object' || schema.type === 'array' ? <textarea aria-label={key} className={field} defaultValue={JSON.stringify(config[key] ?? schema.default ?? (schema.type === 'array' ? [] : {}), null, 2)} onChange={e => { try { setConfig({ ...config, [key]: JSON.parse(e.target.value) }); setError(''); } catch { setError(key + ' JSON 无效'); } }} />
        : <input aria-label={key} className={field} type={schema.type === 'number' ? 'number' : 'text'} value={String(config[key] ?? schema.default ?? '')} onChange={e => setConfig({ ...config, [key]: schema.type === 'number' ? Number(e.target.value) : e.target.value })} />}
    </label>)}
    <details><summary>实例完整配置</summary><textarea className={field} aria-label={'完整配置 ' + item.instanceId} rows={7} defaultValue={JSON.stringify(config, null, 2)} onChange={e => { try { setConfig(JSON.parse(e.target.value)); setError(''); } catch { setError('配置 JSON 无效'); } }} /></details>
    <button className="hm-ui-button hm-primary" disabled={!!error} onClick={() => void daemonApi.savePluginSettings(item.instanceId, { config, schemaVersion: item.schemaVersion, expectedVersion: item.version }).then(onSaved).catch(e => setError(String(e)))}>保存并应用</button>
    {error && <p role="alert">{error}</p>}
  </details>;
}
export function SettingsSurface({ bridge, harness, onRefresh = () => {} }: { onRefresh?: () => void; bridge: TrustedModulePageBridge; harness: ReturnType<typeof useManagementStore>['harnesses'][number] }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = ref.current; if (!root) return;
    const handles: Array<{ dispose(): void }> = [];
    const mount = () => { for (const h of handles.splice(0)) h.dispose(); root.replaceChildren();
      for (const item of bridge.surfaces.listSlots('harness.settings', { matchKey: harness.driverId ?? harness.kind })) {
        const el = document.createElement('div'); root.append(el);
        handles.push(bridge.surfaces.mountSlotItem(el, { slot: 'harness.settings', instanceId: item.instanceId, slotId: item.id, props: { harness, onRefresh } }));
      }
    }; mount(); const off = bridge.surfaces.onSlotsChanged(mount);
    return () => { off(); for (const h of handles) h.dispose(); };
  }, [bridge, harness]);
  return <div ref={ref} />;
}
export function SettingsView({ bridge }: { bridge: TrustedModulePageBridge }) {
  const [filter, setFilter] = useState('');
  const [items, setItems] = useState<PluginSettingsDescriptorV1[]>([]); const [error, setError] = useState('');
  const [host, setHost] = useState<{ port: number; dataRoot: string }>({ port: 4789, dataRoot: '' });
  const [settingsViews, setSettingsViews] = useState(() => bridge.contributions.query({ kind: 'settings' }));
  const [theme, setTheme] = useState<'dark' | 'light'>(() => bridge.kernel.getSnapshot().theme);
  useEffect(() => bridge.kernel.subscribe(() => setTheme(bridge.kernel.getSnapshot().theme)), [bridge]);
  useEffect(() => bridge.contributions.subscribe(() => setSettingsViews(bridge.contributions.query({ kind: 'settings' }))), [bridge]);
  const [restart, setRestart] = useState<unknown>(); const { harnesses, refreshPlugins } = useManagementStore();
  const load = () => { void daemonApi.listPluginSettings().then(r => setItems(r.settings)).catch(e => setError(String(e))); };
  useEffect(() => { load(); void daemonApi.getHostConfig().then(setHost).catch(e => setError(String(e))); }, []);
  return <div className="space-y-4 p-5 text-sm">
    <h2 className="text-lg font-semibold">实例设置</h2>
    <section className="hm-section-card space-y-3">
      <h3>桌面外观</h3>
      <div className="flex flex-wrap gap-2">
        {([['light', '浅色'], ['dark', '深色']] as const).map(([mode, label]) => (
          <button
            key={mode}
            type="button"
            aria-pressed={theme === mode}
            className={`hm-ui-button inline-flex items-center gap-1.5 text-xs ${theme === mode ? 'hm-primary' : ''}`}
            onClick={() => bridge.kernel.setTheme(mode)}
          >
            <span>{label}</span>
          </button>
        ))}
      </div>
    </section>
    <section className="hm-section-card space-y-3"><h3>宿主启动</h3>
      <div className="hm-form-grid">
        <label>监听端口<input type="number" min={1} max={65535} value={host.port} onChange={e => setHost({ ...host, port: Number(e.target.value) })} className={field} /></label>
        <label>数据目录<input value={host.dataRoot} onChange={e => setHost({ ...host, dataRoot: e.target.value })} className={field} /></label>
      </div>
      <button type="button" className="hm-ui-button hm-primary" disabled={!Number.isInteger(host.port) || host.port < 1 || host.port > 65535} onClick={() => {
        if (!Number.isInteger(host.port) || host.port < 1 || host.port > 65535) { setError('监听端口必须在 1 到 65535 之间'); return; }
        setError('');
        void daemonApi.saveHostConfig(host).then(setRestart).catch(e => setError(String(e)));
      }}>保存启动参数</button>
      {restart != null && <div><pre className="overflow-auto">{JSON.stringify(restart, null, 2)}</pre><p>退出当前进程后，按上方 executable / args / env 启动；数据根由启动环境选择。</p></div>}
    </section>
    {settingsViews.filter(view => view.owner.instanceId !== bridge.instanceId).map(view => <button key={view.key} onClick={() => void bridge.contributions.execute(view.key).then(result => { if (!result.ok) setError(result.message ?? result.code ?? '设置视图不可用'); }).catch(e => setError(String(e)))}>{view.title} · {view.owner.instanceId}</button>)}
    <div className="plugin-filter">
      <input type="search" aria-label="筛选实例设置" placeholder="按实例 ID 筛选设置" value={filter} onChange={e => setFilter(e.target.value)}/>
    </div>
    {items.map(item => <div hidden={!item.instanceId.toLowerCase().includes(filter.trim().toLowerCase())} key={item.instanceId}><SettingsEditor key={item.instanceId + ':' + item.version} item={item} onSaved={() => { load(); void refreshPlugins(); }} /></div>)}
    {harnesses
      .filter(h => bridge.surfaces.listSlots('harness.settings', { matchKey: h.driverId ?? h.kind }).length > 0)
      .map(h => <section key={h.id}><h3>{h.displayName} · 自定义设置视图</h3><SettingsSurface bridge={bridge} harness={h} /></section>)}
    {error && <p role="alert">{error}</p>}
  </div>;
}
