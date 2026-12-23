import type { SessionUsageLogDto } from '@harnessmate/plugin-api';
export type Row = SessionUsageLogDto;
export type Metric='Token'|'运行次数'|'费用'|'输出';
export const statusNames={completed:'成功',failed:'失败',cancelled:'已取消',running:'运行中',interrupted:'中断'};
export const compact=(n:number)=>new Intl.NumberFormat('en',{notation:'compact',maximumFractionDigits:1}).format(n);
export const money=(n:number|undefined)=>n==null?'—':n>0&&n<0.0001?'<$0.0001':'$'+n.toLocaleString('en',{minimumFractionDigits:2,maximumFractionDigits:4});
export const seconds=(ms:number|null)=>ms==null?'—':ms<1000?Math.round(ms)+' ms':(ms/1000).toFixed(1)+' s';
export const day=(date:Date)=>[date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('-');
export const shift=(date:Date,n:number)=>new Date(date.getFullYear(),date.getMonth(),date.getDate()+n);
export const duration=(r:Row)=>r.endedAt!=null&&r.endedAt>=r.startedAt?r.endedAt-r.startedAt:null;
export const model=(r:Row)=>r.actualModel||r.model||'未报告';
export const tokens=(r:Row)=>(r.usage?.inputTokens??0)+(r.usage?.outputTokens??0);
export const cached=(r:Row)=>r.usage?.cachedTokens??r.usage?.cacheReadTokens;
export const value=(r:Row,m:Metric)=>m==='Token'?tokens(r):m==='费用'?r.usage?.costUsd??0:m==='输出'?r.usage?.outputTokens??0:1;
export const format=(n:number,m:Metric)=>m==='费用'?money(n):compact(n);
export const speed=(r:Row)=>{
  const ms=duration(r);
  return ms&&r.usage?.outputTokens?r.usage.outputTokens*1000/ms:null;
};
export function bounds(range:string,from:string,to:string,now:Date) {
  const start=range==='全部'?0:range==='24 小时'?+now-86400000:range==='自定义'
    ?from?+new Date(from+'T00:00:00'):0:+shift(now,1-(parseInt(range)||1));
  const end=range==='自定义'&&to?+shift(new Date(to+'T00:00:00'),1):+now+1;
  return {start,end};
}

export function summarize(rows:Row[]){
  let input=0,output=0,cache=0,cacheBase=0,failed=0,cost=0,priced=0,reported=0,first=0,firstCount=0,ms=0,count=0,generated=0,timed=0;
  for(const r of rows) {
    if(r.status==='failed'||r.status==='interrupted')failed++;
    if(r.usage){
      reported++;
      input+=r.usage.inputTokens;output+=r.usage.outputTokens;
      const c=cached(r);
      if(c!=null){cache+=c;cacheBase+=r.driverId==='claude'?r.usage.inputTokens+c:Math.max(r.usage.inputTokens,c);}
      if(r.usage.costUsd!=null){cost+=r.usage.costUsd;priced++;}
    }
    if(r.firstOutputMs!=null&&r.firstOutputMs>=0){first+=r.firstOutputMs;firstCount++;}
    const d=duration(r);
    if(d!=null){ms+=d;count++;}
    if(d&&r.usage?.outputTokens){timed+=d;generated+=r.usage.outputTokens;}
  }
  return {input,output,cache:cacheBase?cache:null,hit:cacheBase?(100*cache/cacheBase).toFixed(1)+'%':'—',failed,
    cost:priced?cost:undefined,unpriced:rows.length-priced,reported,
    first:firstCount?first/firstCount:null,avg:count?ms/count:null,ms,
    speed:timed?(generated*1000/timed).toFixed(1):'—'};
}

export function group(rows:Row[],key:(r:Row)=>string){
  const groups=new Map<string,Row[]>();
  for(const r of rows){
    const name=key(r),list=groups.get(name);
    if(list)list.push(r);else groups.set(name,[r]);
  }
  return [...groups];
}

export function exportLog(rows:Row[],csv:boolean){
  const records=rows.map(r=>({
    时间:new Date(r.startedAt).toISOString(),项目:r.project,会话:r.title,会话ID:r.sessionId,运行ID:r.runId,
    引擎:r.driverId,实例:r.instanceId,请求模型:r.model,实际模型:r.actualModel,状态:statusNames[r.status],失败类型:r.failureClass,
    输入:r.usage?.inputTokens,输出:r.usage?.outputTokens,缓存:cached(r),美元:r.usage?.costUsd,
    首段毫秒:r.firstOutputMs,耗时毫秒:duration(r),用量来源:r.usageSource,
    工具:r.tools.map(([k,n])=>k+' × '+n).join(' / '),
  }));
  if(!csv)return JSON.stringify(records,null,2);
  function cell(v:unknown){
    const s=String(v??'');
    return '"'+(/^\s*[=+@-]|^[\t\r\n]/.test(s)?"'":'')+s.replaceAll('"','""')+'"';
  }
  return '\ufeff'+[Object.keys(records[0]??{}).join(','),...records.map(r=>Object.values(r).map(cell).join(','))].join('\r\n');
}
