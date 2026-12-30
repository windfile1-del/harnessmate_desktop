import { useCallback, useEffect, useState } from 'react';
import type { InstalledPluginInfo } from '@harnessmate/protocol';
import { Icon, Surface } from './blue-ui';
import type { DeskApp } from './desk-types';

type Edit = NonNullable<NonNullable<Window['harnessMateBridge']>['customizePlugin']>;
type Status = Awaited<ReturnType<Edit>>;
type InboxScan = NonNullable<Status>;
type InboxPackage = NonNullable<InboxScan['packages']>[number];

const desktop = () => typeof window === 'undefined' ? undefined : window.harnessMateBridge;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function formatInboxBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

export function getInboxPackageDisplay(pkg: InboxPackage): { label: string; tone: string } {
  const jobState = pkg.job?.state;
  if (jobState === 'waiting_for_idle') return { label: '等待空闲切换', tone: 'warn' };
  if (jobState === 'applying') return { label: '切换中…', tone: 'warn' };
  if (jobState === 'applied') return { label: '已更新', tone: 'good' };
  if (jobState === 'failed') return { label: '更新失败', tone: 'bad' };
  switch (pkg.status) {
    case 'ready': return { label: '可更新', tone: 'good' };
    case 'up_to_date': return { label: '已是最新', tone: 'muted' };
    case 'conflict': return { label: '有冲突', tone: 'warn' };
    case 'incompatible': return { label: '基线不兼容', tone: 'bad' };
    default: return { label: '无效包', tone: 'bad' };
  }
}

export function usePluginInboxReadyCount(connected: boolean): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const bridge = desktop();
    if (!connected || !bridge?.customizePlugin) {
      setCount(0);
      return;
    }
    let stale = false;
    const refresh = () => {
      void bridge.customizePlugin?.('scan-inbox').then((res) => {
        if (!stale && typeof res?.readyCount === 'number') setCount(res.readyCount);
      }).catch(() => {});
    };
    refresh();
    const unsub = bridge.onPluginInboxChanged?.((ev) => {
      if (!stale && typeof ev.readyCount === 'number') setCount(ev.readyCount);
    });
    return () => {
      stale = true;
      unsub?.();
    };
  }, [connected]);
  return count;
}

export function PluginInboxView({
  scan,
  busy,
  error,
  onOpenDir,
  onRefresh,
  onChooseDir,
  onResetDir,
  onInstall,
  onCancel,
  onArchive,
}: {
  scan: InboxScan | null;
  busy: boolean;
  error: string;
  onOpenDir: () => void;
  onRefresh: () => void;
  onChooseDir: () => void;
  onResetDir: () => void;
  onInstall: (pkg: InboxPackage) => void;
  onCancel: (pkg: InboxPackage) => void;
  onArchive: (pkg: InboxPackage) => void;
}) {
  const baseline = scan?.hostBaseline;
  const packages = scan?.packages ?? [];
  return <Surface title="待更新插件包（收件箱）" icon="plugin">
    <div className="plugin-inbox-bar">
      <div className="plugin-inbox-meta">
        <span className="meta">
          将更新包目录或 <code>.zip</code> 放入收件箱即可自动检测并校验当前基线。
          {baseline && ` · 宿主 v${baseline.hostVersion} · API ${baseline.pluginApiVersion}`}
        </span>
        {baseline?.inboxDir && <code className="plugin-inbox-path" title={baseline.inboxDir}>{baseline.inboxDir}</code>}
      </div>
      <div className="plugin-shortcuts" style={{ margin: 0 }}>
        <button type="button" className="btn" disabled={busy} onClick={onOpenDir}>打开目录</button>
        <button type="button" className="btn" disabled={busy} onClick={onRefresh}>{busy ? '检测中…' : '重新检测'}</button>
        <button type="button" className="btn" disabled={busy} onClick={onChooseDir}>更改目录</button>
        {baseline?.isCustomDir && <button type="button" className="text-btn" disabled={busy} onClick={onResetDir}>恢复默认</button>}
      </div>
    </div>
    {error && <p role="alert" className="plugin-inbox-error">{error}</p>}
    {baseline?.safeMode && <p className="p6-inline-note">当前处于安全模式，退出安全模式后才能安装收件箱中的更新包。</p>}
    {!scan ? <p className="meta">正在扫描收件箱…</p> : packages.length === 0 ? (
      <p className="meta">收件箱暂无待处理的更新包。支持含 <code>harnessmate-update.json</code> 的批量更新包或独立插件目录 / <code>.zip</code>。</p>
    ) : <div className="plugin-inbox-list">
      {packages.map((pkg) => {
        const badge = getInboxPackageDisplay(pkg);
        const queued = pkg.job?.state === 'waiting_for_idle';
        const applying = pkg.job?.state === 'applying';
        const canInstall = pkg.status === 'ready' && !queued && !applying && !baseline?.safeMode;
        const canArchive = !queued && !applying && pkg.status !== 'ready';
        return <article key={pkg.sourcePath} className="plugin-inbox-item" data-tone={badge.tone}>
          <div className="plugin-inbox-head">
            <div className="plugin-inbox-title">
              <strong>{pkg.name}</strong>
              <span className="plugin-inbox-pill" data-tone={badge.tone}>{badge.label}</span>
              <span className="plugin-inbox-pill" data-tone="muted">{pkg.format === 'zip' ? 'ZIP' : '目录'}</span>
              <span className="plugin-inbox-pill" data-tone="muted">{pkg.kind === 'update_bundle' ? '更新包' : '独立插件'}</span>
              <span className="meta">v{pkg.version} · {formatInboxBytes(pkg.sizeBytes)}</span>
            </div>
            <div className="plugin-inbox-actions">
              {canInstall && <button type="button" className="btn primary" disabled={busy} onClick={() => onInstall(pkg)}>更新</button>}
              {queued && <button type="button" className="btn" disabled={busy} onClick={() => onCancel(pkg)}>取消排队</button>}
              {canArchive && <button type="button" className="text-btn" disabled={busy} onClick={() => onArchive(pkg)}>归档</button>}
            </div>
          </div>
          {pkg.notes && <p className="plugin-inbox-notes">{pkg.notes}</p>}
          {(pkg.job?.error || pkg.reason) && <p className="plugin-inbox-reason" data-tone={badge.tone}>{pkg.job?.error || pkg.reason}</p>}
          {queued && <p className="meta">已确认信任，正在等待当前对话轮次空闲后自动切换并归档。</p>}
          {pkg.warnings.length > 0 && <ul className="plugin-inbox-warnings">
            {pkg.warnings.map((w) => <li key={w}>{w}</li>)}
          </ul>}
          {pkg.plugins.length > 0 && <details className="plugin-inbox-details">
            <summary>查看 {pkg.plugins.length} 项插件基线校验明细</summary>
            <ul>
              {pkg.plugins.map((item) => (
                <li key={item.id} data-tone={item.status === 'ready' ? 'good' : item.status === 'up_to_date' ? 'muted' : item.status === 'conflict' ? 'warn' : 'bad'}>
                  <div>
                    <code>{item.id}</code>
                    {item.fromVersion && item.toVersion ? ` · v${item.fromVersion} → v${item.toVersion}` : item.toVersion ? ` · v${item.toVersion}` : ''}
                    {typeof item.maxAssetBytes === 'number' && item.maxAssetBytes > 0 ? ` · 最大 UI 资源 ${formatInboxBytes(item.maxAssetBytes)}` : ''}
                  </div>
                  {(item.reason || item.assetWarning) && <small>{item.reason || item.assetWarning}</small>}
                </li>
              ))}
            </ul>
          </details>}
        </article>;
      })}
    </div>}
  </Surface>;
}

export function PluginInbox({ app }: { app: DeskApp }) {
  const bridge = desktop();
  const [scan, setScan] = useState<InboxScan | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    if (!bridge?.customizePlugin) return;
    setBusy(true);
    setError('');
    try {
      const result = await bridge.customizePlugin('scan-inbox');
      if (result) setScan(result);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }, [bridge]);

  useEffect(() => {
    if (!bridge?.customizePlugin || !app.connected) return;
    void refresh();
    const unsub = bridge.onPluginInboxChanged?.(() => {
      void refresh();
      void app.refresh();
    });
    return () => { unsub?.(); };
  }, [bridge, app.connected, refresh, app.refresh]);

  if (!bridge?.customizePlugin) return null;

  async function invoke(action: string, extra?: Record<string, unknown>, okText?: string) {
    if (!bridge?.customizePlugin || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await bridge.customizePlugin(action, '', extra);
      if (action === 'set-inbox-dir' && res?.packages) {
        setScan(res);
        app.notify('已更新收件箱目录', 'ok');
        return;
      }
      if (res === null) return;
      if (action === 'install-inbox' && res?.job?.state === 'waiting_for_idle') {
        app.notify('已加入队列，等待本轮对话空闲后自动更新', 'ok');
      } else if (okText) {
        app.notify(okText, 'ok');
      }
      if (action !== 'open-inbox') {
        const nextScan = await bridge.customizePlugin('scan-inbox');
        if (nextScan) setScan(nextScan);
        await app.refresh();
      }
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  return <PluginInboxView
    scan={scan}
    busy={busy}
    error={error}
    onOpenDir={() => void invoke('open-inbox')}
    onRefresh={() => void refresh()}
    onChooseDir={() => void invoke('set-inbox-dir')}
    onResetDir={() => void invoke('set-inbox-dir', { reset: true })}
    onInstall={(pkg) => void invoke('install-inbox', { sourcePath: pkg.sourcePath }, '更新已开始，完成后将自动归档')}
    onCancel={(pkg) => void invoke('cancel-inbox', { sourcePath: pkg.sourcePath }, '已取消排队更新')}
    onArchive={(pkg) => void invoke('archive-inbox', { sourcePath: pkg.sourcePath }, '已归档至 .installed/')}
  />;
}

export function PluginProjects({app}:{app:DeskApp}) {
  const [busy, setBusy] = useState(false);
  const bridge = desktop();
  if (!bridge?.customizePlugin) return null;
  async function run(action: 'create'|'install'|'watch') {
    if (!bridge || busy) return;
    setBusy(true);
    try {
      if (action === 'create') {
        const project = await bridge.customizePlugin?.('create');
        if (!project?.id) return;
        await app.refresh();
        app.notify('已创建插件。编辑 ui/index.html 并保存即可更新。','ok');
        app.go('plugin-pages', project.id, 'home');
        return;
      }
      const result=await bridge.customizePlugin?.(action+'-local');
      if (!result) return;
      await app.refresh();
      app.notify(result.error||'已导入插件，请在详情查看运行状态',result.error?'error':'ok');
    } catch (error) { app.notify(message(error),'error'); }
    finally { setBusy(false); }
  }
  return <div className="plugin-shortcuts" aria-label="本地插件项目">
    <button type="button" className="btn primary" disabled={busy||!app.connected} onClick={()=>void run('create')}>
      <Icon name="plus" size={14}/>新建页面插件</button>
    <button type="button" className="btn" disabled={busy||!app.connected} onClick={()=>void run('install')}>从目录安装</button>
    <button type="button" className="btn" disabled={busy||!app.connected} onClick={()=>void run('watch')}>关联开发目录</button>
    <span className="meta">可信版本可使用本机能力，支持内置和外部插件。仅关联自己控制的目录。</span>
  </div>;
}

export function PluginCustomization({app, plugin}:{app:DeskApp;plugin:InstalledPluginInfo}) {
  const edit = desktop()?.customizePlugin;
  const [state,setState] = useState<Status>(null);
  const [busy,setBusy] = useState(false);
  const [problem,setProblem] = useState('');
  useEffect(()=>{
    if (!edit || !app.connected || !plugin.builtin) return;
    let stale = false;
    const read = async () => {
      try {
        const result = await edit('status',plugin.id);
        if (!stale) setState(result);
      } catch (error) { if (!stale) setProblem(message(error)); }
    };
    void read();
    const timer = state?.directory ? window.setInterval(()=>void read(),3000) : undefined;
    return ()=>{ stale=true; window.clearInterval(timer); };
  },[edit,app.connected,plugin.id,plugin.builtin,plugin.packageDigest,state?.directory]);
  if (!edit) return null;
  async function change(action: string) {
    if (!edit || busy) return;
    setBusy(true); setProblem('');
    try {
      if (action==='reload'||action==='revert'||action==='unlink') {
        const id=encodeURIComponent(plugin.id);
        if (action!=='reload'&&!await app.confirm(action==='unlink'?'取消关联':'回退插件版本',
          '工作目录中的文件会保留。回退后再次保存会重新加载目录中的内容。')) return;
        await app.api.request('/api/v1/plugins/'+(action==='revert'?id+'/rollback':'dev/'+id+(action==='reload'?'/reload':'')),
          {method:action==='unlink'?'DELETE':'POST'});
        await app.refresh();app.notify('插件已更新','ok');return;
      }
      const result = await edit(action,plugin.id);
      if (!result) return;
      if (plugin.builtin) setState(await edit('status',plugin.id));
      await app.refresh();
      app.notify(action==='copy'?'已导出当前插件副本':action==='reset'?'已恢复随包原版':'自定义设置已更新','ok');
    } catch (error) { setProblem(message(error)); }
    finally { setBusy(false); }
  }
  const button = (action:string,title:string,primary=false) => <button type="button" className={primary?'btn primary':'btn'}
    disabled={busy||!app.connected} onClick={()=>void change(action)}>{title}</button>;
  if(!plugin.builtin) return <Surface title="插件开发与更新" icon="plugin">
    <p>{plugin.runtimeMode==='trusted-local'?'已获得本机信任。':'使用普通插件权限。'}
      {plugin.devSourceDir?'编辑关联目录后自动重载。':'可在普通会话中让 Agent 修改并接入插件。'}</p>
    <div className="plugin-shortcuts">
      {button('copy','导出当前版本')}
      {plugin.devMode&&button('reload','立即重载')}
      {plugin.canRollback&&button('revert','回退上一版')}
      {plugin.devMode&&button('unlink','取消关联')}
    </div>
    {(problem||plugin.loadError)&&<p role="alert">{problem||plugin.loadError}</p>}
  </Surface>;
  return <Surface title="自定义内置功能" icon="plugin">
    <p className="p6-inline-note">{state?.safeMode?'安全模式使用随包原版。':state?.watching?'已关联工作目录，保存后自动更新。':
      state?.directory?'目录监听已中断，请检查路径后重新关联。':state?.active?'正在使用本地自定义版本。':'正在使用随包原版。'}
      {state?.digest&&' · '+state.digest.slice(0,12)}</p>
    {state?.directory&&<p className="meta" style={{overflowWrap:'anywhere'}}>{state.directory}</p>}
    {!state?.safeMode&&<>
      <p>创建副本后可以直接修改插件文件。{plugin.id==='hm.plugin.v10-html-native'?'在副本的 custom.css 中调整样式，在 custom.mjs 中添加功能和快捷键。':'目录中包含清单和运行文件。'}
        自定义代码可能拥有宿主权限，请只使用可信目录。</p>
      <div className="plugin-shortcuts">
        {button('edit','创建并关联副本',true)}{button('copy','仅导出副本')}
        {button('install','安装自定义版本')}{button('watch','关联已有目录')}
      </div>
    </>}
    {state?.customized&&<div className="plugin-shortcuts">
      {!state.safeMode&&state.directory&&<>{button('refresh','立即重载')}{button('detach','停止监听')}</>}
      {!state.safeMode&&state.canRollback&&button('rollback','回退上一版')}
      {button('reset','恢复随包原版')}
    </div>}
    {(problem||state?.error)&&<p role="alert">{problem||state?.error}</p>}
  </Surface>;
}
