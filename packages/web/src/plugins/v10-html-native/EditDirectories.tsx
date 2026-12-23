import {useState} from 'react';
import type { DeskApp } from './desk-types';

export function EditDirectories({app,id}:{app:DeskApp;id:string}){
  const [directories,setDirectories]=useState<string[]>([]);
  const [directory,setDirectory]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  async function change(action:'list'|'grant'|'revoke',path?:string){
    if(busy)return;
    setBusy(true);
    try{
      if(action==='grant'&&!await app.confirm('授权本会话编辑外部目录','允许当前会话的引擎在自动审批或接受编辑模式下编辑此目录及其子目录的普通文件，重启后仍有效。\n'+path))return;
      const result=await app.api.request<{directories:string[]}>('/api/v1/sessions/'+encodeURIComponent(id)+'/edit-directories',{method:'POST',body:{action,directory:path}});
      setDirectories(result.directories);
      if(action==='grant')setDirectory('');
      setError('');
    }catch(e){setError(e instanceof Error?e.message:String(e));}
    finally{setBusy(false);}
  }
  return <details className="card" onToggle={e=>{if(e.currentTarget.open)void change('list');}}>
    <summary>工作区外的目录授权</summary>
    <p>仅本会话有效，重启后保留。授权用于后续普通文件编辑，当前请求仍需审阅。命令和其他高风险操作仍按审批策略处理。</p>
    {directories.map(dir=><p key={dir}><code style={{overflowWrap:'anywhere'}}>{dir}</code> <button className="btn" disabled={busy} onClick={()=>void change('revoke',dir)}>撤销</button></p>)}
    <form className="inline-form" onSubmit={e=>{e.preventDefault();void change('grant',directory.trim());}}>
      <input aria-label="外部目录绝对路径" placeholder="输入目录绝对路径" value={directory} onChange={e=>setDirectory(e.target.value)}/>
      <button className="btn" disabled={busy||!directory.trim()}>添加授权</button>
    </form>{error&&<p role="alert">{error}</p>}
  </details>;
}
