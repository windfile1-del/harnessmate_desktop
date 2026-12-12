import { useId, useRef, useEffect, type ReactNode } from 'react';
import { approvedIcons } from './approved-icons';
import type { PageId } from './desk-types';

export function Icon({ name, size=16, className }: { name:string; size?:number; className?:string }) {
  return <svg viewBox="0 0 24 24" width={size} height={size} className={className} aria-hidden="true" focusable="false">
    <path d={approvedIcons[name] ?? approvedIcons.circle} />
  </svg>;
}

export function Artwork({ kind }: { kind:string }) {
  const id = 'ice-' + useId().replace(/[^\w-]/g,'');
  const family = kind==='desk'||kind==='home'||['nodes','spark','stack'].includes(kind)?'window'
    : ['clock','phone','shield','settings'].includes(kind)?'orbit':['history','git'].includes(kind)?'flow':'sheet';
  return <span className="p6-art p9-ice-art p7-ink-art" aria-hidden="true">
    <svg viewBox="0 0 720 155" preserveAspectRatio="xMidYMid slice">
      <defs><pattern id={id} width="22" height="22" patternUnits="userSpaceOnUse"><path d="M22 0h-22v22" stroke="currentColor" opacity=".22" strokeWidth=".45" /></pattern></defs>
      <path d="M250 0h470v155H250z" fill={`url(#${id})`} stroke="none"/>
      {Array.from({length:72},(_,i)=><circle key={i} cx={(i*77+18)%710} cy={(31*i+i*i*2)%154} r={i%6===0?1:.52}
        fill="currentColor" opacity={i%7===0?.35:.12} stroke="none" />)}
      <g stroke="currentColor" strokeWidth=".65">
        {Array.from({length:14},(_,i)=>{const y=i*7.7-22;return <path key={i}
          d={`M0 ${137+y*.71} C190 ${164+y*.53} 204 ${88+y*.61} 294 ${89+y*.63} S440 ${163+y*.62} 555 ${90+y*.57} Q610 ${54+y*.46} 720 ${52+y*.46}`}
          opacity={i%4===0?.65:.43}/>;})}
      </g>
      <g stroke="currentColor" strokeWidth=".78">
        {family==='window' && <>
          <path className="p9-art-front" d="M449 27l73 23v55l-72 25-68-34V47z" />
          <path className="p9-art-top" d="M449 27l73 23-72 24-68-27z"/>
          <path className="p9-art-face" d="M450 74l72-24v55l-72 25z"/>
          <path d="M466 19l73 23v55l-71 25-68-34V39z" opacity=".31"/>
          <path d="M398 83l53 26 62-22m-65-13 1 56m-16-98 75 25" opacity=".51"/>
        </>}
        {family==='orbit' && <g transform="translate(460 76) rotate(-24)">
          {Array.from({length:13},(_,i)=><ellipse key={i} rx={25+i*7} ry={12+i*3} cx={i*.8} cy={i*.25} opacity={i%3===0?.68:.37}/>)}
          <circle r="17" className="p9-art-face"/><path d="M-117 0h234M0-64v128" strokeDasharray="2 4" opacity=".45"/>
        </g>}
        {family==='flow' && <g transform="translate(260 19)">
          {Array.from({length:10},(_,i)=><path key={i} d={`M-70 ${10+i*8}h98q95 0 117 ${15+i*4}t89 ${18+i*3}h220`} opacity={i%3===0?.68:.35}/>)}
          <circle className="p9-art-face" cx="146" cy="57" r="17"/><circle className="p9-art-top" cx="253" cy="70" r="10"/>
        </g>}
        {family==='sheet' && Array.from({length:11},(_,i)=><path key={i}
          d={`M${355+i*10} ${32+i*4}h69l55 61-20 39h-87l-34-53z`} className={i%3===0?'p9-art-sheet':undefined} opacity={.25+i*.042}/>)}
      </g>
      <path className="p9-art-trace" d="M123 138 247 121 449 74 535 84 720 32"/>
      <path className="p6-ray luminous" d="M123 138 247 121 449 74 535 84 720 32"/>
      <circle className="p9-art-node" cx="449" cy="74" r="3.8"/>
      <path d="M583 122h18m-9-9v18m-290-92h9m-4.5-4.5v9" stroke="currentColor" opacity=".64"/>
    </svg>
  </span>;
}

const pageMeta: Record<PageId,readonly [string,string,string,string]> = {
  'plugin-pages':['05','扩展','PLUGIN PAGES','plugin'],
  home:['01','工作台','PROJECT INDEX','stack'], work:['01','当前会话','WORK LOG','desk'],
  history:['02','会话','SESSION ARCHIVE','history'], search:['02','会话','FIND A THREAD','search'],
  'archive-detail':['02','会话档案','SESSION RECORD','paper'], import:['02','会话档案','IMPORT HISTORY','download'],
  approval:['03','权限','APPROVAL REGISTER','shield'], 'approval-detail':['03','审批中心','REVIEW REQUEST','shield'], rule:['03','审批中心','DECISION RULE','shield'],
  ledger:['04','工作流','TASK REGISTER','paper'], inbox:['04','工作流','INCOMING QUEUE','clock'],
  parallel:['05','工作流','PARALLEL STUDIO','git'], 'batch-new':['05','并行工作台','MAKE A DISPATCH','git'],
  'batch-view':['05','并行工作台','BRANCH DISPATCH','git'], 'batch-detail':['05','并行工作台','WORKTREE REVIEW','git'],
  tools:['06','工作流','TOOL CABINET','plugin'], 'tool-detail':['06','工作工具','TOOL BENCH','plugin'],
  connect:['07','运行配置','CONNECTIONS','nodes'], 'engine-detail':['07','连接与扩展','ENGINE PROFILE','terminal'],
  'plugin-detail':['07','插件中心','PLUGIN PROFILE','plugin'], 'mcp-detail':['07','MCP 服务','SERVICE CONFIG','nodes'],
  'device-detail':['07','移动配对','DEVICE PROFILE','phone'], settings:['08','运行配置','PREFERENCES','settings'],
  'project-detail':['01','项目总览','PROJECT PROFILE','folder'], 'work-fork':['02','操作会话','FORK A THREAD','git'],
  'work-export':['02','操作会话','PORTABLE RECORD','download'],
};

export function Page({page,title,description,actions,returnTo,children}:{
  page:PageId; title:ReactNode; description?:ReactNode; actions?:ReactNode;
  returnTo?:{label?:string; onClick:()=>void}|ReactNode; children?:ReactNode;
}) {
  const [n,group,lat,art]=pageMeta[page];
  const main=useRef<HTMLElement>(null);
  useEffect(()=>{main.current?.focus({preventScroll:true});},[page]);
  return <main ref={main} id="main" className="main p6-screen-main m-frame" data-view={page} tabIndex={-1}>
    <div className="screen"><div className="screen-inner">{returnTo && <div className="p6-returnbar">
      {typeof returnTo==='object' && !Array.isArray(returnTo) && 'onClick' in returnTo
        ? <button className="nav-path text-btn" type="button" onClick={returnTo.onClick}><Icon name="back" size={13}/>{returnTo.label??'返回'}</button>
        : returnTo}
    </div>}
    <header className="screen-head p6-page-head"><Artwork kind={art}/>
      <div className="p6-page-copy"><div className="p6-page-kicker"><span>{n}</span><span>{group}</span><span className="p6-lat">{lat}</span></div>
        <h1>{title}</h1>{description&&<p>{description}</p>}</div>
      {actions&&<div className="p6-page-actions">{actions}</div>}
    </header>
    <div className="p6-page-body">{children}</div></div></div>
  </main>;
}

export function Surface({title,over,icon,children}:{title?:ReactNode;over?:ReactNode;icon?:string;children?:ReactNode}) {
  const t=typeof title==='string'?title:'';
  const glyph=icon??(/终端|日志|记录|版本|历史|文件|路径|搜索|预览|内容|差异|工作树|检查点|清单/.test(t)?'paper':
    /引擎|账户|设备|连接|状态|来源|运行|设置|参数|偏好|配置/.test(t)?'nodes':
    /安全|规则|权限|审查|审批|决定|范围|验证|信任|凭据/.test(t)?'shield':/任务|步骤|分工|配对|来源|新建/.test(t)?'stack':'brand');
  return <section className="surface">{title&&<header className="p6-surface-head">
    <span className="p6-surface-symbol"><Icon name={glyph} size={15}/></span><div>
    {over&&<div className="surface-label">{over}</div>}<h2>{title}</h2></div>
  </header>}<div className="p6-surface-body">{children}</div></section>;
}
export function Ribbon({title,description}:{title:ReactNode;description:ReactNode}) {
  return <section className="intro-ribbon"><h2>{title}</h2><p>{description}</p></section>;
}
export function Empty({title,description,icon='stack',action}:{title:ReactNode;description?:ReactNode;icon?:string;action?:ReactNode}) {
  return <div className="p6-empty"><span className="p6-empty-icon"><Icon name={icon} size={22}/></span>
    <div><h3>{title}</h3>{description&&<p>{description}</p>}</div>{action}</div>;
}

export const Art = Artwork;
