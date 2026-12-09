import { useEffect, useState } from 'react';
import { daemonApi } from '../../api/client';
import { useManagementStore } from './store';

type Composition = Awaited<ReturnType<typeof daemonApi.getPluginComposition>>;
type BindingScope = 'composition' | 'workspace' | 'session';

export function InstanceEditor() {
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
  const { refreshPlugins, workspaces, sessions } = useManagementStore();
  const load = () => daemonApi.getPluginComposition().then(setComposition);

  useEffect(() => {
    void load().catch(e => setError(String(e)));
  }, []);

  async function run(operation: () => Promise<unknown>) {
    setPending(true);
    setError('');
    try {
      await operation();
      await refreshPlugins();
      await load();
    } catch (e) {
      setError(String(e));
    } finally {
      setPending(false);
    }
  }

  function editInstance(instanceId: string) {
    const entry = composition?.entries.find(item => item.id === instanceId);
    setId(entry?.id ?? '');
    setName(entry?.name ?? '');
    setConfig(JSON.stringify(entry?.config ?? {}, null, 2));
    setBindings(JSON.stringify(entry?.bindings ?? {}, null, 2));
  }

  const instanceExists = composition?.entries.some(entry => entry.id === id);
  const providerContracts = [...new Set(composition?.serviceProviders?.map(provider => provider.contract))];

  return (
    <div className="hm-instance-editor">
      <form className="hm-instance-card" onSubmit={event => {
        event.preventDefault();
        void run(() => daemonApi.upsertCompositionInstance({
          id, name, config: JSON.parse(config), bindings: JSON.parse(bindings),
        }));
      }}>
        <header>
          <h2>插件实例</h2>
          <p>为同一个插件包配置独立实例和依赖。</p>
        </header>
        <label>
          编辑实例
          <select value={instanceExists ? id : ''} onChange={event => editInstance(event.target.value)}>
            <option value="">新建实例</option>
            {composition?.entries.map(entry => <option key={entry.id} value={entry.id}>{entry.id}</option>)}
          </select>
        </label>
        <div className="hm-instance-fields">
          <label>实例 ID<input value={id} onChange={event => setId(event.target.value)} required /></label>
          <label>包 ID<input value={name} onChange={event => setName(event.target.value)} required /></label>
          <label>配置<textarea aria-label="实例配置" value={config} onChange={event => setConfig(event.target.value)} rows={5} spellCheck={false} /></label>
          <label>依赖绑定<textarea aria-label="实例绑定" value={bindings} onChange={event => setBindings(event.target.value)} rows={5} spellCheck={false} /></label>
        </div>
        <footer>
          <button type="submit" className="hm-ui-button hm-instance-save" disabled={pending}>保存实例</button>
          <button type="button" className="hm-ui-button" disabled={pending || !instanceExists} onClick={() => void run(() => daemonApi.removeCompositionInstance(id))}>移除实例</button>
        </footer>
      </form>
      <form className="hm-instance-card" onSubmit={event => {
        event.preventDefault();
        const provider = target || null;
        void run(() => {
          if (scope === 'workspace') return daemonApi.setWorkspaceBinding(scopeId, contract, provider);
          if (scope === 'session') return daemonApi.setSessionBinding(scopeId, contract, provider);
          return daemonApi.setCompositionBinding(contract, provider);
        });
      }}>
        <header>
          <h2>能力绑定</h2>
          <p>指定某项能力由哪个实例提供。提供实例留空时清除绑定。</p>
        </header>
        <div className="hm-instance-fields">
          <label>
            绑定范围
            <select value={scope} onChange={event => { setScope(event.target.value as BindingScope); setScopeId(''); }}>
              <option value="composition">组合</option>
              <option value="workspace">工作区</option>
              <option value="session">会话</option>
            </select>
          </label>
          {scope !== 'composition' && (
            <label>
              绑定目标范围
              <select value={scopeId} onChange={event => setScopeId(event.target.value)} required>
                <option value="">选择{scope === 'workspace' ? '工作区' : '会话'}</option>
                {(scope === 'workspace' ? workspaces : sessions).map(item => (
                  <option key={item.id} value={item.id}>{'name' in item ? item.name : item.title}</option>
                ))}
              </select>
            </label>
          )}
          <label>契约<input placeholder="选择或输入契约" value={contract} onChange={event => setContract(event.target.value)} list="instance-contracts" required /></label>
          <label>提供实例<input placeholder="实例 ID" value={target} onChange={event => setTarget(event.target.value)} /></label>
        </div>
        <datalist id="instance-contracts">
          {providerContracts.map(value => <option key={value} value={value} />)}
        </datalist>
        <footer><button type="submit" className="hm-ui-button hm-instance-save" disabled={pending}>保存绑定</button></footer>
      </form>
      {error && <p className="hm-instance-error" role="alert">{error}</p>}
    </div>
  );
}
