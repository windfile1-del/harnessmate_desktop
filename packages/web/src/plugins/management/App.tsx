import studio from './management.css?inline';
import { ArrowLeft, Boxes, Cable, Layers, Settings2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { TrustedModulePageBridge } from '../../slots/TrustedPluginModuleHost';
import { PluginStudioModal } from './PluginCenter';
import { HarnessCenterModal } from './HarnessSettings';
import { InstanceEditor } from './InstanceEditor';
import { SettingsView } from './SettingsView';

const tabs = [
  { id: 'plugins', label: '插件中心', Icon: Boxes },
  { id: 'settings', label: '设置', Icon: Settings2 },
  { id: 'instances', label: '实例与绑定', Icon: Layers },
  { id: 'harnesses', label: 'CLI 引擎', Icon: Cable },
];

export function ManagementApp({ bridge }: { bridge: TrustedModulePageBridge }) {
  const requested = tabs.find(({ id }) => id === bridge.props.managementTab)?.id ?? 'plugins';
  const [tab, setTab] = useState(requested);
  useEffect(() => setTab(requested), [requested]);
  const [tone, setTone] = useState(bridge.theme ?? 'light');
  useEffect(() => bridge.onTheme?.(next => setTone(next)), [bridge]);
  useEffect(() => {
    let previous = bridge.props.managementTab;
    return bridge.onContext?.((_session, props) => {
      if (previous === props.managementTab) return;
      previous = props.managementTab;
      const next = tabs.find(item => item.id === previous);
      if (next) setTab(next.id);
    });
  }, [bridge]);
  const close = () => { void bridge.navigate({ target: { kind: 'page', pageId: '' } }); };
  return (
    <section aria-label="应用管理" className="hm-manage studio-management" data-palette={tone} data-reduce={bridge.props.reducedMotion || undefined} data-management-instance={bridge.instanceId}>
      <style>{studio}</style>
      <div className="management-inner">
      <nav className="hm-manage-tabs" aria-label="管理页面">
        {tabs.map(({ id, label, Icon }) => (
          <button type="button" key={id} aria-current={tab === id ? 'page' : undefined} onClick={() => setTab(id)}>
            <Icon size={15} aria-hidden="true" />{label}
          </button>
        ))}
        <button type="button" className="management-return" onClick={close}><ArrowLeft size={15}/>返回工作台</button>
      </nav>
      <div className="hm-manage-stack" key={tab}>
        {tab === 'plugins' && <PluginStudioModal onClose={close} bridge={bridge} />}
        {tab === 'settings' && <SettingsView bridge={bridge} />}
        {tab === 'instances' && <InstanceEditor bridge={bridge} />}
        {tab === 'harnesses' && <HarnessCenterModal onClose={close} onOpenSettings={() => setTab('settings')} bridge={bridge} />}
      </div>
      </div>
    </section>
  );
}
