import { useState } from 'react';
import { compact, day, format, group, model, money, seconds, shift, summarize, value, type Metric, type Row } from './usage-metrics';

function Ranking({title,items,metric}:{title:string;items:[string,number][];metric:Metric}){
  const ranked=items.sort((a,b)=>b[1]-a[1]);
  return <section className="uc-box"><strong>{title}</strong>
    <div className="uc-ranks">{ranked.map(([label,n])=><div key={label} title={label}>
      <span>{label}</span><div className="uc-track"><i style={{width:(n/(ranked[0]?.[1]||1)*100)+'%'}}/></div><b>{format(n,metric)}</b>
    </div>)}</div>
    {!items.length&&<small>暂无记录</small>}
  </section>;
}

export function UsageCharts({rows,start,end,sessions}:{rows:Row[];start:number;end:number;sessions:boolean}){
  const [metric,setMetric]=useState<Metric>('Token');
  const [dimension,setDimension]=useState('模型');
  const [line,setLine]=useState(false);
  const first=new Date(start||rows.at(-1)!.startedAt);
  const last=new Date(end-1);
  const hourly=end-+first<=86400000;
  const monthly=!hourly&&end-+first>100*86400000;
  const hour=(d:Date)=>new Date(d).setMinutes(0,0,0);
  const key=(d:Date)=>hourly?String(hour(d)):day(d).slice(0,monthly?7:10);
  const buckets=new Map<string,number>();
  for(let d=hourly?new Date(hour(first)):first;+d<end&&buckets.size<600;d=hourly?new Date(+d+3600000):monthly?new Date(d.getFullYear(),d.getMonth()+1,1):shift(d,1)){
    buckets.set(key(d),0);
  }
  const grid=Array<number>(168).fill(0),tools=new Map<string,number>();
  const total=(list:Row[])=>list.reduce((n,r)=>n+value(r,metric),0);
  for(const r of rows){
    const date=new Date(r.startedAt),k=key(date),n=value(r,metric);
    buckets.set(k,(buckets.get(k)??0)+n);
    const i=((date.getDay()+6)%7)*24+date.getHours();
    grid[i]=(grid[i]??0)+n;
    for(const [name,num] of r.tools)tools.set(name,(tools.get(name)??0)+num);
  }
  const peak=Math.max(...grid)||1;
  const bars=[...buckets],max=Math.max(...buckets.values())||1;
  const label=(s:string)=>hourly?new Date(+s).getHours()+'时':monthly?s:s.slice(5);
  const breakdown=group(rows,r=>dimension==='模型'?model(r):dimension==='账号实例'?r.instanceId:dimension==='项目'?r.project:r.driverId)
    .map(([name,list])=>({name,n:total(list),stats:summarize(list),count:list.length})).sort((a,b)=>b.n-a.n);
  return <>
    <section className="uc-box">
      <div className="uc-row"><strong>{hourly?'小时':monthly?'月度':'每日'}趋势</strong>
        {(['Token','输出','运行次数','费用'] as const).map(m=><button key={m} aria-pressed={metric===m} onClick={()=>setMetric(m)}>{m}</button>)}
        <button className="uc-push" onClick={()=>setLine(!line)}>{line?'柱状图':'折线图'}</button>
      </div>
      {metric==='费用'&&!rows.some(r=>r.usage?.costUsd!=null)?<p>本期没有引擎报告费用。</p>:<>
      <div className="uc-bars" aria-label="用量趋势">
        {line&&bars.length>1&&<svg viewBox="0 0 1000 140" preserveAspectRatio="none">
          <polyline fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke"
            points={bars.map(([,n],i)=>[(i+0.5)*1000/bars.length,138-n/max*135].join(',')).join(' ')}/>
        </svg>}
        {bars.map(([k,n],i)=><div key={k} title={label(k)+' · '+format(n,metric)}>
          <i style={{height:n/max*100+'%',opacity:line&&bars.length>1?0.12:1}}/>
          {i%Math.ceil(bars.length/7)===0&&<small>{label(k)}</small>}
        </div>)}
      </div>
      <small>{day(first)} — {day(last)} · 峰值 {format(Math.max(...buckets.values()),metric)} {metric==='费用'?'（仅计已报告）':metric}</small></>}
    </section>
    <div className="uc-columns">
      <Ranking title="模型分布" metric={metric} items={group(rows,model).map(([k,rs])=>[k,total(rs)])}/>
      <Ranking title="项目分布" metric={metric} items={group(rows,r=>r.project).map(([k,rs])=>[k,total(rs)])}/>
      {sessions&&<Ranking title="工具使用" metric="运行次数" items={[...tools]}/>}
      <section className="uc-box"><strong>活跃时段 · {metric}</strong>
        <div className="uc-heat">{Array.from('一二三四五六日').map((d,i)=><div key={d}>
          <small>周{d}</small>{grid.slice(i*24,(i+1)*24).map((n,h)=><i key={h} title={'周'+d+' '+h+' 时 · '+format(n,metric)}
            style={{background:n?'color-mix(in srgb,var(--accent) '+(20+80*Math.sqrt(n/peak))+'%,var(--soft))':'var(--soft)'}}/>)}
        </div>)}</div><div className="uc-axis">{[0,6,12,18,23].map(h=><small key={h}>{h} 时</small>)}</div>
      </section>
      {!sessions&&<Ranking title="账号实例" metric={metric} items={group(rows,r=>r.instanceId).map(([k,rs])=>[k,total(rs)])}/>}
    </div>
    {!sessions&&<section className="uc-box">
      <div className="uc-row"><strong>运行表现</strong>{['模型','账号实例','引擎','项目'].map(d=><button key={d} aria-pressed={dimension===d} onClick={()=>setDimension(d)}>{d}</button>)}</div>
      <div className="uc-scroll"><table><thead><tr>{[dimension,'运行','失败 / 中断','Token','费用','缓存命中率','平均首段','平均耗时','输出 Token/s'].map(t=><th key={t}>{t}</th>)}</tr></thead>
        <tbody>{breakdown.map(({name,count,stats:s})=><tr key={name}><td>{name}</td><td>{count}</td><td>{s.failed}</td><td>{s.reported?compact(s.input+s.output):'—'}</td>
          <td>{money(s.cost)}{s.unpriced&&s.cost!=null?'+':''}</td><td>{s.hit}</td><td>{seconds(s.first)}</td><td>{seconds(s.avg)}</td><td>{s.speed}</td></tr>)}</tbody>
      </table></div>
    </section>}
  </>;
}

export function DailyHeatmap({rows,end}:{rows:Row[];end:number}){
  const [metric,setMetric]=useState<Metric>('Token');
  const last=new Date(Math.min(Date.now(),end-1));
  const start=shift(last,-(52*7+(last.getDay()+6)%7));
  const amounts=new Map<string,number>();
  for(const r of rows){
    const k=day(new Date(r.startedAt));
    if(r.startedAt>=+start)amounts.set(k,(amounts.get(k)??0)+value(r,metric));
  }
  const peak=Math.max(1e-10,...amounts.values());
  return <details className="uc-box uc-calendar">
    <summary>每日用量热力图 · 最近 53 周内的筛选结果</summary>
    <div className="uc-row">{(['Token','运行次数','费用'] as const).map(m=><button key={m} aria-pressed={metric===m} onClick={()=>setMetric(m)}>{m}</button>)}</div>
    <div className="uc-scroll"><div className="uc-weeks">
      {Array.from({length:53},(_,week)=>{
        const monday=shift(start,week*7);
        return <div key={week}>
          <small>{monday.getDate()<=7?monday.getMonth()+1+'月':''}</small>
          {Array.from({length:7},(_,i)=>{
            const date=shift(monday,i),k=day(date),n=amounts.get(k);
            return date>last?null:<i key={i} title={k+' · '+(n==null?'无记录':format(n,metric))}
              style={{background:n?'color-mix(in srgb,var(--accent) '+(20+80*Math.sqrt(n/peak))+'%,var(--soft))':'var(--soft)'}}/>;
          })}
        </div>;
      })}
    </div></div>
    <small>周一至周日从上到下排列。切换至「全部」可查看更多日期。</small>
  </details>;
}
