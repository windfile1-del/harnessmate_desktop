import { useEffect, useState } from 'react';
import type { PluginPanelField, PluginPanelSnapshot, PluginTurnEvent, PluginTurnRow } from '@harnessmate/protocol';
import { AtelierSelect } from './AtelierSelect';
import { copyPanelSummary, eventNames, panelSummary, panelUrl, type PanelEntry } from './data-panels';
import type { DeskApp } from './desk-types';
import { formatCompactVerificationList } from './verification-records';

export function formatDataPanelColumn(field:PluginPanelField,row:PluginTurnRow) {
  switch(field){
    case 'time':return new Date(row.timestamp).toLocaleString();
    case 'session':return row.sessionTitle;
    case 'harness':return row.harnessId??'未知';
    case 'status':return eventNames[row.event]+(row.imported?' · 已导入':'');
    case 'changed_files':return row.files?.join('、')||'暂无记录';
    case 'verifications':return formatCompactVerificationList(row.verifications);
  }
}

export function panelSession(app:Pick<DeskApp,'session'|'workspace'|'sessions'>,entry:PanelEntry) {
  if(app.session&&(!app.workspace||app.session.workspaceId===app.workspace.id))return app.session;
  if(entry.scope==='workspace'&&app.workspace)return app.sessions.find(s=>s.workspaceId===app.workspace?.id&&s.status!=='archived');
}

export function DataPanel({app,entry,onOpen}:{app:DeskApp;entry:PanelEntry;onOpen?:()=>void}) {
  const session=panelSession(app,entry);
  if(!session)return <p className="aside-note">请先在当前项目打开一条会话。</p>;
  if(!app.connected)return <p role="status">本地服务未连接。</p>;
  return <PanelBody key={entry.registrationKey+':'+session.id} app={app} entry={entry} sessionId={session.id} onOpen={onOpen}/>;
}

function PanelBody({app,entry,sessionId,onOpen}:{app:DeskApp;entry:PanelEntry;sessionId:string;onOpen?:()=>void}) {
  const {panel}=entry;
  const [harnessId,setHarness]=useState('');
  const [event,setEvent]=useState<PluginTurnEvent|''>(panel.defaultEvent??'');
  const [offset,setOffset]=useState(0);
  const [revision,refresh]=useState(0);
  const [state,setState]=useState<{url:string;data?:PluginPanelSnapshot;error?:string}>();
  const url=panelUrl(sessionId,entry,{harnessId:harnessId||undefined,event:event||undefined,offset});
  const {data,error}=state?.url===url?state:{};
  useEffect(()=>{
    const ctrl=new AbortController();
    setState({url});
    void app.api.get<PluginPanelSnapshot>(url,ctrl.signal).then(value=>{
      if(ctrl.signal.aborted)return;
      if(offset>0&&offset>=value.total){setOffset(0);return;}
      setState({url,data:value});
    },reason=>{
      if(!ctrl.signal.aborted)setState({url,error:reason instanceof Error?reason.message:String(reason)});
    });
    return ()=>ctrl.abort();
  },[app.api,url,offset,revision]);
  const engines=new Set(data?.counts.flatMap(c=>c.harnessId?[c.harnessId]:[]));
  if(harnessId)engines.add(harnessId);
  const copy=async()=>{
    if(!data)return;
    try{await copyPanelSummary(entry,data);app.notify('已复制轮次摘要。','ok');}
    catch(e){app.notify(e instanceof Error?e.message:String(e),'error');}
  };
  return <section className="surface" aria-label={panel.title}>
    {panel.description&&<p className="aside-note">{panel.description}</p>}
    <div className="flex">
      {panel.filters?.includes('harness')&&<AtelierSelect aria-label="筛选引擎" value={harnessId} onChange={e=>{setHarness(e.target.value);setOffset(0);}}>
        <option value="">所有引擎</option>{Array.from(engines).sort().map(id=><option key={id}>{id}</option>)}
      </AtelierSelect>}
      {panel.filters?.includes('status')&&<AtelierSelect aria-label="筛选轮次状态" value={event} onChange={e=>{setEvent(e.target.value as PluginTurnEvent|'');setOffset(0);}}>
        <option value="">所有状态</option>{Object.entries(eventNames).map(([key,name])=><option key={key} value={key}>{name}</option>)}
      </AtelierSelect>}
      <button type="button" className="btn subtle" onClick={()=>refresh(n=>n+1)}>刷新</button>
      {panel.copySummary&&<button type="button" className="btn" disabled={!data} onClick={()=>void copy()}>{panel.copySummary.label}</button>}
    </div>
    {error?<p role="alert">{error}</p>:!data?<p role="status">正在读取插件数据…</p>:<>
      {panel.counts&&panelSummary(data.scope==='workspace'?'工作区轮次统计':'会话轮次统计',data)
        .split('\n').map((line,i)=><p className="aside-note" key={i}>{line}</p>)}
      {!data.rows.length&&<p>暂无符合条件的轮次。</p>}
      {data.rows.map(row=><article key={row.sessionId+':'+row.turnId+':'+row.seq}>
        {panel.columns.map(({field,label},i)=><p key={i} className="kv"><span>{label}</span><span>{formatDataPanelColumn(field,row)}</span></p>)}
        {panel.openTurn&&<button className="text-btn" type="button" onClick={()=>{onOpen?.();app.openSession(row.sessionId,row.turnId);}}>定位到轮次</button>}
      </article>)}
      {data.total>data.pageSize&&<div className="flex" aria-label="插件数据分页">
        <button type="button" className="btn" disabled={!offset} onClick={()=>setOffset(Math.max(0,offset-data.pageSize))}>上一页</button>
        <span>{offset+1}–{Math.min(offset+data.pageSize,data.total)} / {data.total}</span>
        <button type="button" className="btn" disabled={offset+data.pageSize>=data.total} onClick={()=>setOffset(offset+data.pageSize)}>下一页</button>
      </div>}
    </>}
  </section>;
}
