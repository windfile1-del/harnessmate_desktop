import { useEffect, useState } from 'react';
import { Cable, Layers, ArrowRight } from 'lucide-react';
import type { TrustedModulePageBridge } from '../../slots/TrustedPluginModuleHost';
import { BindingMap } from './BindingMap';
import { daemonApi } from '../../api/client';
import { useManagementStore } from './store';

type Composition = Awaited<ReturnType<typeof daemonApi.getPluginComposition>>;
type BindingScope = 'composition' | 'workspace' | 'session';

function parseMap(value: string, field: string, stringsOnly = false) {
  let obj;
  try { obj = JSON.parse(value); } catch { throw new Error(field + '的 JSON 格式有误'); }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(field + '应为 JSON 对象');
  if (stringsOnly && Object.values(obj).some(item => typeof item !== 'string')) throw new Error('依赖绑定的值必须是实例 ID');
  return obj;
}

export function InstanceEditor({ bridge }: { bridge: TrustedModulePageBridge }) {
  const [composition, setComposition] = useState<Composition>();
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [config, setConfig] = useState('{}');
  const [bindings, setBindings] = useState('{}');
  const [scope, setScope] = useState<BindingScope>('composition');
  const [scopeId, setScopeId] = useState('');
  const [contract, setContract] = useState('');
  const [target, setTarget] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [editing, setEditing] = useState('');
  const [saved, setSaved] = useState('');
  const [revision, refresh] = useState(0);
  const [scopeBindings, setScopeBindings] = useState<Record<string,string>>();
  const { refreshPlugins, plugins, workspaces, sessions, selectedSessionId, selectedWorkspaceId } = useManagementStore();
  const load = () => daemonApi.getPluginComposition().then(setComposition);

  useEffect(() => {
    void load().catch(e => setError(String(e)));
  }, []);

  useEffect(() => {
    setScopeBindings(undefined);
    if (scope === 'composition' || !scopeId) return;
    let live = true;
    const query = scope === 'workspace' ? daemonApi.getWorkspaceBindings(scopeId) : daemonApi.getSessionBindings(scopeId);
    void query.then(({ bindings }) => {
      if (live) setScopeBindings(Object.fromEntries(bindings.map(b => [b.contract, b.instanceId])));
    }, e => { if (live) setError(String(e)); });
    return () => { live = false; };
  }, [scope, scopeId, revision]);

  async function run(operation: () => Promise<unknown>, message: string, after?: () => void) {
    if (pending) return;
    setSaved('');
    setPending(true);
    setError('');
    try {
      await operation();
      after?.();
      setSaved(message);
      refresh(n => n + 1);
      await Promise.all([refreshPlugins(), load(), bridge.kernel.refreshComposition(),
        scope === 'session' && scopeId ? bridge.kernel.refreshSessionBindings(scopeId) :
        scope === 'workspace' && scopeId ? bridge.kernel.refreshWorkspaceBindings(scopeId) : undefined]);
    } catch (e) {
      setError(String(e));
    } finally {
      setPending(false);
    }
  }

  function editInstance(instanceId: string) {
    const entry = composition?.entries.find(item => item.id === instanceId);
    setEditing(entry?.id ?? '');
    setId(entry?.id ?? '');
    setError(''); setSaved('');
    setName(entry?.name ?? '');
    setConfig(JSON.stringify(entry?.config ?? {}, null, 2));
    setBindings(JSON.stringify(entry?.bindings ?? {}, null, 2));
  }

  const current = scope === 'composition' ? (composition ? composition.bindings ?? {} : undefined) : scopeBindings;
  const bound = current?.[contract];
  const providers = composition?.serviceProviders?.filter(item => item.contract === contract) ?? [];
  const providerContracts = [...new Set([...(composition?.serviceProviders?.map(p => p.contract) ?? []), ...Object.keys(current ?? {})])].sort();
  const duplicate = !editing && composition?.entries.some(e => e.id === id.trim());
  const bind = (value: string | null) => {
    if (!contract || !current) return;
    const label = scope === 'workspace' ? '工作区' : scope === 'session' ? '会话' : '全局';
    if ((!value || (bound && value !== bound) || contract === 'application.view.v1')
        && !window.confirm(label + ' · ' + contract + '\n' + (bound || '未指定') + ' → ' + (value || '清除绑定') + '\n确认修改？')) return;
    void run(() => {
      if (scope === 'workspace') return daemonApi.setWorkspaceBinding(scopeId, contract, value);
      if (scope === 'session') return daemonApi.setSessionBinding(scopeId, contract, value);
      return daemonApi.setCompositionBinding(contract, value);
    }, label + ' · ' + contract + (value ? ' 已绑定到 ' + value : ' 已清除绑定'), () => setTarget(''));
  };

  return (
    <div className="hm-instance-editor">
      <BindingMap key={scope+scopeId} contracts={providerContracts} bindings={current}
        scope={scope==='composition'?'全局组合':scope==='session'?'会话':'工作区'}
        providers={composition?.serviceProviders??[]} pending={pending} contract={contract} target={target}
        onChoose={(key,provider)=>{setContract(key);setTarget(provider);setSaved('');setError('');}}/>
      {(saved || error) && <div className="assembly-status">
        {saved && <p role="status">{saved}</p>}
        {error && <p className="hm-instance-error" role="alert">{error}</p>}
      </div>}
      <form className="hm-instance-card" onSubmit={event => {
        event.preventDefault();
        if (duplicate || !name.trim() || !id.trim()) return;
        void run(() => daemonApi.upsertCompositionInstance({
          id: id.trim(), name: name.trim(), config: parseMap(config, '实例配置'), bindings: parseMap(bindings, '依赖绑定', true),
        }), '已保存实例 ' + id.trim(), () => { setEditing(id.trim()); setId(id.trim()); });
      }}>
        <header><h2><Layers size={18}/>插件实例</h2><p>选择已安装的包，为每个实例单独配置参数和依赖。</p></header>
        <label>编辑实例
          <select value={editing} disabled={pending} onChange={event => editInstance(event.target.value)}>
            <option value="">新建实例</option>
            {composition?.entries.map(entry => <option key={entry.id} value={entry.id}>{entry.id}</option>)}
          </select>
        </label>
        <div className="hm-instance-fields">
          <label>实例 ID<input value={id} readOnly={!!editing} placeholder="输入唯一 ID" onChange={e => setId(e.target.value)} required /></label>
          <label>包 ID<input list="assembly-packages" value={name} placeholder="选择或输入包 ID" onChange={e => setName(e.target.value)} required /></label>
          <datalist id="assembly-packages">{[...new Set(plugins.map(p => p.id))].map(key => <option key={key} value={key}/>)}</datalist>
          <label>配置 · JSON<textarea aria-label="实例配置" value={config} onChange={e => setConfig(e.target.value)} rows={5} spellCheck={false} /></label>
          <label>依赖绑定 · JSON<textarea aria-label="实例绑定" value={bindings} onChange={e => setBindings(e.target.value)} rows={5} spellCheck={false} /></label>
        </div>
        {duplicate && <p role="alert">实例 ID 已存在，请从上方选择该实例进行编辑。</p>}
        <footer>
          <button type="submit" className="hm-ui-button hm-instance-save" disabled={pending || duplicate || !composition}>保存实例</button>
          {editing && <button type="button" className="hm-ui-button" disabled={pending} onClick={() => {
            if (window.confirm('确认移除实例 ' + editing + '？使用它的能力可能会中断。')) {
              void run(() => daemonApi.removeCompositionInstance(editing), '已移除实例 ' + editing, () => editInstance(''));
            }
          }}>移除实例</button>}
        </footer>
      </form>
      <form className="hm-instance-card" onSubmit={event => { event.preventDefault(); if (target.trim()) bind(target.trim()); }}>
        <header><h2><Cable size={18}/>能力绑定</h2><p>为全局、工作区或单个会话指定能力提供者。</p></header>
        <div className="hm-instance-fields">
          <label>绑定范围
            <select value={scope} disabled={pending} onChange={event => {
              const next = event.target.value as BindingScope;
              setScope(next); setTarget(''); setScopeBindings(undefined);
              setScopeId((next === 'workspace' ? selectedWorkspaceId : next === 'session' ? selectedSessionId : '') ?? '');
            }}>
              <option value="composition">全局组合</option>
              <option value="workspace">工作区</option>
              <option value="session">会话</option>
            </select>
          </label>
          {scope !== 'composition' && (
            <label>绑定目标范围
              <select value={scopeId} disabled={pending} onChange={event => {
                setScopeId(event.target.value); setScopeBindings(undefined); setTarget('');
              }} required>
                <option value="">选择{scope === 'workspace' ? '工作区' : '会话'}</option>
                {(scope === 'workspace' ? workspaces : sessions).map(item => (
                  <option key={item.id} value={item.id}>{'name' in item ? item.name : item.title}</option>
                ))}
              </select>
            </label>
          )}
          <label>契约<input placeholder="选择或输入契约" value={contract} disabled={pending} onChange={event => {
            setContract(event.target.value.trim()); setTarget('');
          }} list="instance-contracts" required /></label>
        </div>
        <datalist id="instance-contracts">{providerContracts.map(value => <option key={value} value={value} />)}</datalist>
        <label>提供实例<input disabled={pending} list="assembly-providers" placeholder="选择或输入实例 ID" value={target} onChange={event => setTarget(event.target.value)} required /></label>
        <datalist id="assembly-providers">{providers.map(p => <option key={p.instanceId} value={p.instanceId}>{p.name}</option>)}</datalist>
        {contract && <div className="assembly-preview">
          <small>当前范围</small><code>{bound || '未指定'}</code>
          {target && <><ArrowRight size={15}/><code>{target}</code></>}
        </div>}
        <footer>
          <button type="submit" className="hm-ui-button hm-instance-save" disabled={pending || !current || !target.trim() || !contract || target === bound}>保存绑定</button>
          {bound && <button type="button" className="hm-ui-button" disabled={pending} onClick={() => bind(null)}>清除绑定</button>}
        </footer>
        {current && Object.keys(current).length > 0 && <details className="assembly-list">
          <summary>本范围已绑定 {Object.keys(current).length} 项</summary>
          {Object.entries(current).map(([key, value]) => <button key={key} type="button" disabled={pending}
            onClick={() => { setContract(key); setTarget(''); }}><span>{key}</span><ArrowRight size={12}/><span>{value}</span></button>)}
        </details>}
      </form>
    </div>
  );
}
