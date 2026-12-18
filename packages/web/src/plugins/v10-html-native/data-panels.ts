import type { InstalledPluginInfo, PluginPanelQuery, PluginPanelSnapshot, PluginTurnEvent } from '@harnessmate/protocol';

export const eventNames: Record<PluginTurnEvent, string> = {
  'turn.completed':'完成','turn.failed':'失败','turn.cancelled':'取消',
};

// Data panels are host-rendered projections, not UI modules or arbitrary HTML.
export function listDataPanels(plugins:readonly InstalledPluginInfo[]=[]) {
  return plugins.flatMap(p=>{
    if(!p.enabled||p.loadError||(p.runtimeState&&p.runtimeState!=='ACTIVE'))return [];
    const instanceId=p.instanceId??p.id;
    return (p.contributes?.dataPanels??[]).flatMap(panel=>{
      const projection=p.contributes?.projections?.find(x=>x.id===panel.projection);
      return projection?[{
        panel, instanceId, pluginName:p.name, scope:projection.scope,
        registrationKey:'data-panel:'+instanceId+':'+panel.id+':'+(p.runId??p.packageDigest??p.version),
        tab:`panel:${instanceId}:${panel.id}` as const, title:panel.title,
      }]:[];
    });
  });
}
export type PanelEntry=ReturnType<typeof listDataPanels>[number];

export function panelUrl(sessionId:string, entry:PanelEntry,query:Partial<PluginPanelQuery>={}) {
  const params=new URLSearchParams();
  if(query.harnessId)params.set('harnessId',query.harnessId);
  if(query.event)params.set('event',query.event);
  if(query.offset)params.set('offset',String(query.offset));
  return '/api/v1/sessions/'+encodeURIComponent(sessionId)+'/plugin-panels/'+encodeURIComponent(entry.instanceId)
    +'/'+encodeURIComponent(entry.panel.id)+(params.size?'?'+params:'');
}
export function panelSummary(title:string,data:PluginPanelSnapshot) {
  const groups=new Map<string,string[]>();
  for(const row of data.counts) {
    const name=row.harnessId??'未知 Harness';
    const values=groups.get(name)??[];
    values.push(eventNames[row.event]+' '+row.count);
    groups.set(name,values);
  }
  return [title,...Array.from(groups,([name,values])=>name+' · '+values.join(' / ')),...(groups.size?[]:['暂无轮次记录'])].join('\n');
}
export async function copyPanelSummary(entry:PanelEntry,data:PluginPanelSnapshot) {
  if(!navigator.clipboard?.writeText)throw Error('当前环境无法访问剪贴板。');
  await navigator.clipboard.writeText(panelSummary(entry.title,data));
}
