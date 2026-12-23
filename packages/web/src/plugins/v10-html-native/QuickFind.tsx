import { useEffect, useRef, useState } from 'react';
import type { DeskApp, PageId } from './desk-types';
import { Icon } from './blue-ui';
import { loadSessionTags } from './session-tags';
import { listAllPromptTemplates } from './prompt-templates';

type Entry = { id:string; icon:string; title:string; group:string; run:()=>void };
type Navigation = readonly (readonly [PageId,string,string])[];

export function findEntries(app:DeskApp, navigation:Navigation, query:string):Entry[] {
  const terms=query.trim().toLowerCase().split(/\s+/);
  const match=(...parts:string[])=>terms.every(t=>parts.join(' ').toLowerCase().includes(t));
  const projects=new Map(app.workspaces.map(w=>[w.id,w.name]));
  const tagsMap=loadSessionTags();
  const commands:Entry[]=[
    {id:'new',title:'新建会话',group:'操作',icon:'plus',run:()=>app.openDialog(app.workspace?'new':'workspace-add',{workspaceId:app.workspace?.id})},
    {id:'workspace-add',title:'添加项目',group:'操作',icon:'folder',run:()=>app.openDialog('workspace-add')},
    {id:'import',title:'导入会话',group:'操作',icon:'download',run:()=>app.go('import')},
    {id:'arena',title:'多引擎对比',group:'工具',icon:'switch',run:()=>app.go('tool-detail','arena')},
    {id:'templates',title:'提示词模板库',group:'工具',icon:'paper',run:()=>app.go('tool-detail','templates')},
    {id:'diagnostics',title:'系统健康体检',group:'工具',icon:'shield',run:()=>app.go('tool-detail','diagnostics')},
    {id:'worktrees',title:'Git 工作树',group:'工具',icon:'git',run:()=>app.go('tool-detail','worktrees')},
    {id:'usage',title:'账号与用量 · 额度监控与运行日志',group:'工具',icon:'wave',run:()=>app.go('tool-detail','usage')},
    {id:'desktop-browser',title:'桌面浏览器',group:'工具',icon:'columns',run:()=>app.go('tool-detail','desktop')},
    {id:'headless-browser',title:'无头浏览器',group:'工具',icon:'terminal',run:()=>app.go('tool-detail','headless')},
    {id:'messages',title:'消息工作室',group:'工具',icon:'paper',run:()=>app.go('tool-detail','messages')},
    {id:'agy-workbench',title:'AGY 工作台',group:'引擎工作台',icon:'spark',run:()=>app.go('connect',undefined,'agy')},
    {id:'codex-workbench',title:'Codex 工作台',group:'引擎工作台',icon:'terminal',run:()=>{
      const p=app.plugins.find((x)=>x.id==='hm.plugin.codex-workbench');
      if(!p||p.enabled===false)app.go('plugin-detail',p?.instanceId??p?.id??'hm.plugin.codex-workbench');
      else app.go('plugin-pages',p.instanceId??p.id,'codex-workbench');
    }},
    ...navigation.map(([id,title,icon])=>({id,title,icon,group:'导航',run:()=>app.go(id)})),
    ...([['mcp','MCP 服务'],['plugins','插件管理'],['mobile','移动配对'],['builder','插件工坊']] as const)
      .map(([tab,title])=>({id:tab,title,icon:'nodes',group:'连接与扩展',run:()=>app.go('connect',undefined,tab)})),
    ...(app.openManagement?[
      {id:'plugin-center-install',title:'安装与管理（插件中心）',group:'连接与扩展',icon:'plugin',run:()=>{void app.openManagement?.('plugins');}},
      {id:'plugin-center-instances',title:'实例与绑定',group:'连接与扩展',icon:'nodes',run:()=>{void app.openManagement?.('instances');}},
    ]:[]),
    ...app.harnesses.map(h=>({id:'engine-'+h.id,title:h.displayName,group:'引擎',icon:'terminal',run:()=>app.go('engine-detail',h.id)})),
  ];
  const sessions=app.sessions.filter(s=>{
    if(s.status==='archived')return false;
    const tags=tagsMap[s.id]??[];
    return match(s.title,projects.get(s.workspaceId)??'',s.harnessId,...tags);
  })
    .sort((a,b)=>b.updatedAt-a.updatedAt).slice(0,30)
    .map(s=>{
      const tags=tagsMap[s.id]??[];
      const wsName=projects.get(s.workspaceId)??'会话';
      return {id:'session-'+s.id,title:s.title,icon:'terminal',group:tags.length?`${wsName} · #${tags.join(' #')}`:wsName,run:()=>app.openSession(s.id)};
    });
  const workspaces=app.workspaces.filter(w=>match(w.name,w.rootPath))
    .map(w=>({id:'workspace-'+w.id,title:w.name,icon:'folder',group:'项目',run:()=>{app.chooseWorkspace(w.id);app.go('home');}}));
  const templates=query.trim()?listAllPromptTemplates()
    .filter(t=>match(t.title,t.description,t.body,'模板'))
    .slice(0,6)
    .map(t=>({
      id:'tpl-'+t.id,
      title:`模板 · ${t.title}`,
      icon:'paper',
      group:'提示词模板',
      run:()=>{app.closeDialog();app.go('tool-detail','templates');},
    })):[];
  const filtered=commands.filter(c=>match(c.title,c.group));
  return query.trim()?[...workspaces,...sessions,...templates,...filtered]:
    [...commands.slice(0,5),...sessions.slice(0,5),...workspaces,...commands.slice(5)];
}

export function QuickFind({app,navigation}:{app:DeskApp;navigation:Navigation}) {
  const [query,setQuery]=useState('');
  const [index,setIndex]=useState(0);
  const list=useRef<HTMLDivElement>(null);
  const rows=findEntries(app,navigation,query);
  const active=Math.min(index,rows.length-1);
  useEffect(()=>{list.current?.children[active]?.scrollIntoView({block:'nearest'});},[active,query]);
  return <>
    <label className="search"><Icon name="search" size={16}/>
      <input type="search" data-initial autoComplete="off" value={query} aria-label="快速查找"
        placeholder="搜索项目、会话、引擎或命令" role="combobox" aria-expanded="true"
        aria-controls="desk-results" aria-activedescendant={active>=0?'result-'+active:undefined}
        onChange={e=>{setQuery(e.target.value);setIndex(0);}}
        onKeyDown={e=>{
          if(e.nativeEvent.isComposing||e.keyCode===229||!rows.length)return;
          if(e.key==='Enter'){e.preventDefault();rows[active]?.run();}
          if(e.key==='ArrowUp'||e.key==='ArrowDown'){
            e.preventDefault();setIndex((active+(e.key==='ArrowDown'?1:-1)+rows.length)%rows.length);
          }
        }}/>
    </label>
    <div id="desk-results" className="palette-list" ref={list} role="listbox" aria-label="快速查找结果">
      {rows.map((row,i)=><button type="button" key={row.id} id={'result-'+i} role="option"
        aria-selected={active===i} tabIndex={-1} className="palette-row" onClick={row.run}>
        <Icon name={row.icon}/><span>{row.title}</span><small>{row.group}</small>
      </button>)}
    </div>
    {!rows.length&&<p className="desk-empty" role="status">未找到匹配项，试试更短的名称</p>}
    <footer className="desk-hints">↑ ↓ 选择　 Enter 打开　 Esc 关闭</footer>
  </>;
}
