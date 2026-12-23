import { useEffect, useState } from 'react';
import type { Session } from '@harnessmate/protocol';
import { EngineLogo } from './brand-icons';
import { sceneFor } from './WorkSignal';
import { Landscape } from './Landscape';
import { AtelierSelect } from './AtelierSelect';
import { Icon } from './blue-ui';
import type { DeskApp, PageId } from './desk-types';
import { loadSessionTags } from './session-tags';

const filters = ['最近', '运行中', '草稿', '置顶'] as const;
const actions: ReadonlyArray<readonly [PageId, string, string, string?, string?]> = [
  ['tool-detail', 'switch', '多引擎对比', 'arena'],
  ['tool-detail', 'paper', '提示词模板', 'templates'],
  ['parallel', 'git', '并行工作台'],
  ['import', 'download', '导入会话'],
  ['tool-detail', 'git', 'Git 工作树', 'worktrees'],
  ['tool-detail', 'wave', '账号与用量', 'usage'],
  ['connect', 'spark', 'AGY 工作台', undefined, 'agy'],
  ['tool-detail', 'columns', '桌面浏览器', 'desktop'],
  ['connect', 'nodes', 'MCP 服务', undefined, 'mcp'],
  ['connect', 'phone', '移动配对', undefined, 'mobile'],
  ['connect', 'plugin', '插件管理', undefined, 'plugins'],
  ['tools', 'settings', '全部工具'],
];
const needsReview = (s: Session) => s.pendingApprovalCount > 0 || s.status === 'awaiting_approval';
const time = new Intl.DateTimeFormat('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});

export function Dashboard({app, draftIds, open, onNew}: {
  app: DeskApp; draftIds: ReadonlySet<string>; open: (s:Session)=>void; onNew: (id?:string)=>void;
}) {
  const work = app.workspace;
  const {state,label,focus}=sceneFor(app);
  const [filter, setFilter] = useState<typeof filters[number]>('最近');
  const [limit, setLimit] = useState(6);
  const [sessionTags, setSessionTags] = useState(() => loadSessionTags());
  useEffect(() => {
    const sync = () => setSessionTags(loadSessionTags());
    window.addEventListener('hm-v10-tags-changed', sync);
    return () => window.removeEventListener('hm-v10-tags-changed', sync);
  }, []);
  const active = app.sessions.filter(s=>s.status!=='archived').sort((a,b)=>b.updatedAt-a.updatedAt);
  const sessions = active.filter(s=>s.workspaceId===work?.id);
  const latest = sessions[0];
  const waiting = active.filter(needsReview);
  const ready = app.harnesses.filter(h=>h.health==='ready');
  const visible = sessions.filter(s=>filter==='草稿'?draftIds.has(s.id):filter==='置顶'?app.pinned.has(s.id)
    :filter==='运行中'?s.status==='running':true);
  const add = () => onNew(work?.id);
  return <main id="main" className="main" tabIndex={-1} data-view="home">
    <div className="screen"><div className="desk-home">
      <section className="desk-hero" data-scene={state} aria-label="项目概览" onPointerMove={e=>{
        if(app.reducedMotion||e.pointerType!=='mouse')return;
        const r=e.currentTarget.getBoundingClientRect();
        e.currentTarget.style.setProperty('--wind',String((e.clientX-r.left)/r.width-.5));
      }} onPointerLeave={e=>e.currentTarget.style.removeProperty('--wind')}>
        <Landscape/>
        {focus&&<button type="button" className="lake-focus" title={focus.title}
          onClick={()=>state==='waiting'?app.go('approval',focus.id):open(focus)}>
          <Icon name={state==='finished'?'check':state==='waiting'?'shield':'wave'} size={15}/>
          {label}<Icon name="chevron" size={12}/>
        </button>}
        <div className="desk-project">
          <Icon name="folder" size={15}/>
          {app.workspaces.length>1?<AtelierSelect aria-label="切换项目" value={work?.id} onChange={e=>{
            app.chooseWorkspace(e.target.value);setFilter('最近');setLimit(6);
          }}>{app.workspaces.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}</AtelierSelect>:'当前项目'}
          {work&&<button type="button" className="iconbtn" aria-label="项目设置" title="项目设置"
            onClick={()=>app.go('project-detail',work.id)}><Icon name="settings"/></button>}
        </div>
        <h1 title={work?.name}>{work?.name??'添加你的第一个项目'}</h1>
        <p title={work?.rootPath}>{work?.rootPath??'选择本地文件夹，开始会话或导入已有工作。'}</p>
        <div className="flex">
          <button type="button" className="btn primary" onClick={add}><Icon name="plus"/>{work?'新建会话':'添加项目'}</button>
          {latest&&<button type="button" className="btn" data-act="session" title={latest.title} onClick={()=>open(latest)}>
            <Icon name="play" size={14}/>继续最近会话</button>}
        </div>
      </section>
      <nav className="desk-actions" aria-label="常用工具">{actions.map(([page,icon,label,id,tab])=>
        <button type="button" key={label} onClick={()=>app.go(page,id,tab)}><Icon name={icon} size={17}/>{label}</button>
      )}</nav>
      <div className="desk-columns">
        <section className="desk-panel">
          <header><h2>项目会话 <small>{sessions.length}</small></h2>
            <button className="text-btn" onClick={()=>app.go('history')}>全部档案 <Icon name="chevron" size={12}/></button></header>
          <div className="desk-filters" role="group" aria-label="筛选项目会话">{filters.map(f=>
            <button key={f} type="button" aria-pressed={filter===f} onClick={()=>{setFilter(f);setLimit(6);}}>{f}</button>
          )}</div>
          {visible.slice(0,limit).map(s=><button key={s.id} type="button" className="desk-row" title={s.title} onClick={()=>open(s)}>
            <span className="desk-engine" data-state={needsReview(s)?'waiting':s.status}>
              {app.pinned.has(s.id)?<Icon name="pin" size={16}/>:needsReview(s)?<Icon name="shield" size={16}/>:
                <svg aria-hidden="true" width="34" height="26" viewBox="0 0 34 26">
                  <path d="M1 21 10 9 13 12 18 5 32 21Z" fill="currentColor" opacity=".14"/>
                  <path d="m2 20 8-10 8 10m-4-7 5-7 11 14" stroke="currentColor" fill="none" strokeWidth="1.5" strokeLinejoin="round"/>
                  <circle className="session-sun" cx="26" cy="6" r="3" fill="#df9655"/>
                  <path d="M5 23h20" stroke="currentColor" strokeLinecap="round" opacity=".6"/>
                </svg>}
            </span>
            <span className="desk-label"><strong>{s.title}</strong>
              <small>{app.harnesses.find(h=>h.id===s.harnessId)?.displayName??s.harnessId} · {time.format(s.updatedAt)}
                {(sessionTags[s.id]??[]).map(tag=><span key={tag} className="hm-inline-tag">#{tag}</span>)}
              </small>
            </span>
            {draftIds.has(s.id)&&<small>草稿</small>}
            {needsReview(s)?<small className="desk-wait">待审批</small>:s.status==='running'?<small className="desk-good">运行中</small>:
              s.importMode==='mirror'?<small>镜像</small>:null}<Icon name="chevron" size={13}/>
          </button>)}
          {!visible.length&&<div className="desk-empty"><Icon name="history" size={22}/>
            {filter==='最近'?'这个项目还没有会话':({草稿:'暂无未发送的草稿',置顶:'暂无置顶会话',运行中:'当前没有运行中的会话'})[filter]}
            {filter==='最近'&&<button className="text-btn" onClick={add}>{work?'新建会话':'添加项目'}</button>}</div>}
          {visible.length>limit&&<button className="text-btn" onClick={()=>setLimit(n=>n+12)}>显示更多</button>}
        </section>
        <div className="desk-side">
          <section className="desk-panel"><header><h2>待审批 <small>全部项目</small></h2>
            <button className="text-btn" onClick={()=>app.go('approval')}>审批中心 <Icon name="chevron" size={12}/></button></header>
            {waiting.length?waiting.slice(0,3).map(s=><button type="button" key={s.id} className="desk-row" onClick={()=>app.go('approval',s.id)}>
              <Icon name="shield"/><span className="desk-label"><strong>{s.title}</strong>
              <small>{app.workspaces.find(w=>w.id===s.workspaceId)?.name}</small></span><span className="desk-wait">{s.pendingApprovalCount||1} 项</span>
            </button>):<div className="desk-clear"><Icon name={app.connected?'check':'alert'}/>{app.connected?'暂无待审批操作':'等待本地服务连接'}</div>}
          </section>
          <section className="desk-panel"><header><h2>引擎 <small>{app.connected?ready.length+' 个就绪':'离线'}</small></h2>
            <button className="text-btn" onClick={()=>app.go('connect')}>管理引擎 <Icon name="chevron" size={12}/></button></header>
            <div className="desk-engine-list">{[...app.harnesses].sort((a,b)=>Number(b.health==='ready')-Number(a.health==='ready')).map(h=>{
              return <button key={h.id} className="desk-row" onClick={()=>app.go('engine-detail',h.id)}>
                <EngineLogo kind={h.kind} id={h.id} size={16}/>
                <span className="desk-label"><strong>{h.displayName}</strong></span>
                <small className={app.connected&&h.health==='ready'?'desk-good':''}>{!app.connected?'离线':h.health==='ready'?'已就绪':'查看状态'}</small>
                <Icon name="chevron" size={12}/>
              </button>;
            })}</div>
            {!app.harnesses.length&&<p className="desk-clear">暂无已连接的引擎</p>}
          </section>
        </div>
      </div>
    </div></div>
  </main>;
}
