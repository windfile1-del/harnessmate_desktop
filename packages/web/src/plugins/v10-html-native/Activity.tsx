import { useState } from 'react';
import { CodePanel } from './Answer';
import { Icon } from './blue-ui';
import type { Step, TimelineRecord } from './RoomProjection';
import { cleanOutput } from './TerminalPanel';

export function stepLabel(step:Step){
  const hint=step.command||step.path;
  const label=({terminal:'运行命令',paper:'读取文件',git:'修改文件',search:'搜索',shield:'请求审批'} as Record<string,string>)[step.icon];
  return {title:hint&&label?label:step.title,hint};
}

export function StepReader({step}:{step:Step}){
  const [tab,set]=useState('');
  const choices=[
    ['差异',step.diff,'diff'],['输出',step.output&&cleanOutput(step.output),'文本'],
    ['命令',step.command,'shell'],['输入',step.input||(!step.output&&!step.diff?step.detail:''),'参数'],
  ].filter(([,value])=>!!value);
  const active=choices.find(([key])=>key===tab)??choices[0];
  if(!active)return <p className="trace-hint">没有附带输出</p>;
  const [key,value,lang]=active;
  return <div className="step-reader">
    <div className="trace-tabs" role="group" aria-label="记录内容">
      {choices.map(([title])=><button key={title} type="button" aria-pressed={key===title} onClick={()=>set(title!)}>{title}</button>)}
      {step.clipped&&<small>内容已截断</small>}
    </div>
    <CodePanel key={key} value={value!} language={lang!} plain={key==='输出'}/>
  </div>;
}

function plainSnippet(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`#]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function RecordIndex({rows,jump,locate}:{rows:TimelineRecord[];jump:(id:string)=>void;locate:(key:string)=>void}){
  const [active,toggle]=useState(false);
  const [term,search]=useState('');
  const [filter,select]=useState('全部');
  const query=active?term.trim().toLowerCase():'';
  const entries=rows.flatMap(row=>{
    if(row.kind==='run')return row.steps.map(step=>({
      key:step.id,label:step.command||step.path||step.title,icon:step.icon,
      kind:step.state==='blocking'?'异常':step.diff||step.icon==='git'?'改动':'工具',
      match:!!query&&[step.title,step.path,step.command,step.input,step.output,step.diff].some(v=>v?.toLowerCase().includes(query)),
      open:()=>jump(step.id)
    }));
    if(row.kind==='user')return [{
      key:'user:'+row.id,label:plainSnippet(row.text),match:false,icon:'focus',
      kind:'提问',open:()=>locate('user:'+row.id)
    }];
    if(row.kind!=='assistant'||!row.key)return [];
    return [{key:row.key,label:plainSnippet(row.text),match:false,icon:row.interim?'wave':'paper',
      kind:row.text.includes('\x60\x60\x60')?'代码':row.interim?'进度':'回复',open:()=>locate(row.key!)}];
  });
  if(!entries.length)return null;
  const visible=active?entries.filter(e=>(filter==='全部'||filter===e.kind)&&(!query||e.match||e.label.toLowerCase().includes(query))).reverse():[];
  return <div className="trace-index" onKeyDown={e=>{
    if(e.key==='Escape'&&!e.nativeEvent.isComposing){e.stopPropagation();toggle(false);}
  }}>
    <button type="button" aria-expanded={active} aria-label="记录导航" title="定位提问、回复、代码或工具" onClick={()=>toggle(!active)}>
      <span className="trace-bars" aria-hidden>{entries.slice(-18).map(e=><i data-kind={e.kind} key={e.key}/>)}</span>
      <Icon name="stack" size={15}/><span>记录</span>
    </button>
    {active&&<><button type="button" className="trace-shade" aria-label="关闭记录导航" onClick={()=>toggle(false)}/>
      <section className="trace-fly" aria-label="本次已加载的记录">
        <input autoFocus type="search" aria-label="查找记录" placeholder="查找提问、回复、命令、输出或改动" value={term} onChange={e=>search(e.target.value)}/>
        <div className="trace-tabs">{['全部','提问','进度','回复','代码','工具','改动','异常'].map(k=>
          <button type="button" key={k} aria-pressed={filter===k} onClick={()=>select(k)}>{k}</button>)}</div>
        <div className="trace-results">{visible.length?visible.map(e=>
          <button type="button" key={e.key} onClick={()=>{toggle(false);e.open();}}>
            <Icon name={e.icon} size={14}/><span>{e.label.slice(0,110)}</span><small>{e.kind}</small>
          </button>):<p>未找到匹配记录</p>}</div>
      </section></>}
  </div>;
}
