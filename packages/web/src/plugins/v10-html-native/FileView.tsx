import type { SessionFileViewResponse } from '../../api/client';
import { Answer } from './Answer';
import { useEffect, useRef, useState } from 'react';
export type { SessionFileViewResponse };

export function fileViewUrl(sessionId:string,path:string) {
  return '/api/v1/sessions/'+encodeURIComponent(sessionId)+'/file-view?path='+encodeURIComponent(path);
}

// Only use the result of the authorized, session-scoped viewer. Never read a
// second copy through the legacy endpoint on denial, or execute plugin markup.
export function selectFileView(result:SessionFileViewResponse,source=false) {
  const preview=result.dependencyStatus==='ready'&&!source?result.preview:null;
  const note=result.dependencyMessage??(result.dependencyStatus==='unsupported_extension'?'查看器不支持此扩展名。':'');
  return {
    format:preview?.format??'text', content:preview?.content??result.file.content,
    label:preview?.pluginName??'原文', unavailable:!preview&&result.dependencyStatus!=='ready'?note:'',
  };
}

export function FileView({
  result,
  attachment=false,
  highlightLine,
  endLine,
}:{
  result:SessionFileViewResponse;
  attachment?:boolean;
  highlightLine?:number;
  endLine?:number;
}) {
  const [source,setSource]=useState(false);
  const initialLimit=attachment?160:Math.max(800,(endLine??highlightLine??0)+60);
  const [limit,show]=useState(initialLimit);
  const targetRef=useRef<HTMLDivElement>(null);
  const {format,content,label,unavailable}=selectFileView(result,source);
  const lines=content.split('\n');
  const rendered=result.dependencyStatus==='ready'&&result.preview;
  const hiStart=highlightLine&&highlightLine>0?highlightLine:0;
  const hiEnd=hiStart?(endLine&&endLine>=hiStart?endLine:hiStart):0;
  useEffect(()=>{
    if(hiStart&&format==='text')show(n=>Math.max(n,hiEnd+60));
  },[hiStart,hiEnd,format]);
  useEffect(()=>{
    if(hiStart&&format==='text')targetRef.current?.scrollIntoView({block:'center'});
  },[hiStart,format,result.file.relativePath]);
  return <>
    <div className="p6-code-head"><span>{label}</span>
      <span className="badge">{lines.length} 行{result.file.truncated?' · 已截断':''}</span>
      {hiStart>0&&<span className="badge">第 {hiEnd>hiStart?`${hiStart}–${hiEnd}`:hiStart} 行</span>}
      {rendered&&<button type="button" className="text-btn" onClick={()=>setSource(!source)}>{source?'查看预览':'查看原文'}</button>}
    </div>
    {unavailable&&<p role="status" className="aside-note">{unavailable} 已显示原文。</p>}
    <div className={attachment?'p6-code-pad diff-view':format==='markdown'?'p6-code-pad':'p6-code-grid'}
      aria-label={attachment?'附件预览内容':'文件内容'} tabIndex={0}>
      {format==='markdown'?<Answer text={content}/>:lines.slice(0,limit).map((line,i)=>{
        const ln=i+1;
        const active=hiStart>0&&ln>=hiStart&&ln<=hiEnd;
        return <div ref={ln===hiStart?targetRef:undefined} className={'p6-code-line'+(active?' is-highlight':'')} key={i}>{attachment?<i>{ln}</i>:<span>{ln}</span>}<code>{line||' '}</code></div>;
      })}
    </div>
    {format==='text'&&lines.length>limit&&<button className="text-btn" type="button" onClick={()=>show(n=>n+800)}>继续显示（剩余 {lines.length-limit} 行）</button>}
  </>;
}
