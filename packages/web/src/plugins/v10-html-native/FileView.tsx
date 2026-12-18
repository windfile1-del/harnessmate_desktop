import type { SessionFileViewResponse } from '../../api/client';
import { Answer } from './Answer';
import { useState } from 'react';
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

export function FileView({result,attachment=false}:{result:SessionFileViewResponse;attachment?:boolean}) {
  const [source,setSource]=useState(false);
  const [limit,show]=useState(attachment?160:800);
  const {format,content,label,unavailable}=selectFileView(result,source);
  const lines=content.split('\n');
  const rendered=result.dependencyStatus==='ready'&&result.preview;
  return <>
    <div className="p6-code-head"><span>{label}</span>
      <span className="badge">{lines.length} 行{result.file.truncated?' · 已截断':''}</span>
      {rendered&&<button type="button" className="text-btn" onClick={()=>setSource(!source)}>{source?'查看预览':'查看原文'}</button>}
    </div>
    {unavailable&&<p role="status" className="aside-note">{unavailable} 已显示原文。</p>}
    <div className={attachment?'p6-code-pad diff-view':format==='markdown'?'p6-code-pad':'p6-code-grid'}
      aria-label={attachment?'附件预览内容':'文件内容'} tabIndex={0}>
      {format==='markdown'?<Answer text={content}/>:lines.slice(0,limit).map((line,i)=>
        <div className="p6-code-line" key={i}>{attachment?<i>{i+1}</i>:<span>{i+1}</span>}<code>{line||' '}</code></div>)}
    </div>
    {format==='text'&&lines.length>limit&&<button className="text-btn" type="button" onClick={()=>show(n=>n+800)}>继续显示（剩余 {lines.length-limit} 行）</button>}
  </>;
}
