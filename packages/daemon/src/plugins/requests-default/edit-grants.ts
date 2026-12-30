import fs from 'node:fs';
import path from 'node:path';
import type { KernelKvStore } from '../../db/kernel-db.js';
import type { ApprovalRequest } from '@harnessmate/protocol';

interface Grant { directory:string; identity:string }
function directoryIdentity(directory:string) {
  if(!path.isAbsolute(directory) || directory===path.parse(directory).root || /^[/\\]{2}/.test(directory)) throw Error('请选择本地非根目录');
  const stat=fs.lstatSync(directory,{bigint:true});
  if(!stat.isDirectory() || stat.isSymbolicLink() || path.relative(fs.realpathSync.native(directory),directory)) throw Error('不支持链接或重定向目录');
  return [stat.dev,stat.ino,stat.birthtimeNs].join(':');
}
function contains(base:string,file:string) {
  const rel=path.relative(base,file);
  return rel!=='' && !path.isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+path.sep);
}

export class EditGrants {
  constructor(private store: KernelKvStore, private owner:string) {}
  list(sessionId:string):Grant[] {
    const value=this.store.getPluginStorageValue(sessionId,this.owner,'external-edit-directories');
    return Array.isArray(value)?value.filter(v=>typeof v?.directory==='string'&&typeof v.identity==='string'):[];
  }
  verifiedDirectories(sessionId:string):string[] {
    const verified:string[]=[];
    for(const g of this.list(sessionId)){
      try {
        if(directoryIdentity(g.directory)===g.identity) verified.push(path.resolve(g.directory));
      } catch {
        // Skip deleted, inaccessible, or symlink-swapped directories (fail closed).
      }
    }
    return verified;
  }
  change(sessionId:string,cwd:string,raw:string,revoke:boolean) {
    if (!raw.trim() || !path.isAbsolute(raw) || raw.length>2048) throw Error('请输入完整的目录路径');
    const directory=path.resolve(raw);
    const list=this.list(sessionId).filter(g=>path.relative(directory,g.directory)!=='');
    if(!revoke){
      if(list.length>=32 || !path.relative(cwd,directory) || contains(cwd,directory) || contains(directory,cwd)) throw Error('请选择工作区之外的独立目录，最多 32 个');
      list.push({directory,identity:directoryIdentity(directory)});
    }
    this.store.setPluginStorageValue(sessionId,this.owner,'external-edit-directories',list);
    return list;
  }
  covers(a:ApprovalRequest) {
    if(a.toolKind!=='file_edit' || (a.kind && !['command_approval','file_change_approval'].includes(a.kind)) ||
       !a.input || typeof a.input!=='object' || Array.isArray(a.input) || /delete|remove|rename|move|shell|command|exec|patch/i.test(a.toolName)) return false;
    const paths:string[]=[];
    for(const [key,value] of Object.entries(a.input)){
      if(/^(path|file_?path|target_?file|target_?path|absolute_?path)$/i.test(key) && typeof value==='string') paths.push(value);
      else if(/path|file|destination|source|command|script|directory|patch|uri|rename|delete/i.test(key) || (value && typeof value==='object'))return false;
    }
    if(paths.length!==1) return false;
    const file=paths[0]!;
    if(!path.isAbsolute(file) || /^[/\\]{2}/.test(file) || /[:*?\x00-\x1f]/.test(file.slice(path.parse(file).root.length))
      || file.split(/[\\/]/).some(p=>/[ .]$/.test(p)||/^(\.git|\.ssh|\.aws|\.env(?:\..*)?|\.gnupg|\.harnessmate|\.codex|\.gemini)$/i.test(p))) return false;
    try {
      const target=path.resolve(file);
      return this.list(a.sessionId).some(g=>{
        if(!contains(g.directory,target) || directoryIdentity(g.directory)!==g.identity) return false;
        const parent=path.dirname(target);
        if(path.relative(fs.realpathSync.native(parent),parent))return false;
        const st=fs.lstatSync(target,{throwIfNoEntry:false});
        return !st || (st.isFile() && !st.isSymbolicLink() && st.nlink===1);
      });
    } catch {return false;}
  }
}
