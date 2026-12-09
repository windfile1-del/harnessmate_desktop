import { Boxes, Cable, Layers, Settings2 } from 'lucide-react';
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
  const close = () => { void bridge.navigate({ target: { kind: 'page', pageId: '' } }); };
  return (
    <section aria-label="应用管理" className="hm-manage h-full overflow-auto p-4 sm:p-6" data-management-instance={bridge.instanceId}>
      <div className="hm-secondary-hero">
        <div><h1>应用管理</h1><p>安装插件、配置引擎，并决定各项能力由哪个实例提供。</p></div>
        <button type="button" className="hm-ui-button" onClick={close}>返回工作台</button>
      </div>
      <nav className="hm-manage-tabs" aria-label="管理页面">
        {tabs.map(({ id, label, Icon }) => (
          <button type="button" key={id} aria-current={tab === id ? 'page' : undefined} onClick={() => setTab(id)}>
            <Icon size={15} aria-hidden="true" />{label}
          </button>
        ))}
      </nav>
      <div className="hm-manage-stack">
        {tab === 'plugins' && <PluginStudioModal onClose={close} bridge={bridge} />}
        {tab === 'settings' && <SettingsView bridge={bridge} />}
        {tab === 'instances' && <InstanceEditor />}
        {tab === 'harnesses' && <HarnessCenterModal onClose={close} onOpenSettings={() => setTab('settings')} bridge={bridge} />}
      </div>
    </section>
  );
}
