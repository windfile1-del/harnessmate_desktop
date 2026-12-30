import fs from 'node:fs';
import path from 'node:path';
import type { PublicModelTool } from '@harnessmate/plugin-api';
import type { InstalledPluginInfo } from '@harnessmate/protocol';
import {readPluginPackage} from '../plugin-package.js';

type Host = <T>(url: string, body?: unknown) => Promise<T>;

function projectPath(root: string, rel: string) {
  if (!rel || rel.length>500 || path.isAbsolute(rel) || /[:\0]/.test(rel) ||
      rel.split(/[\\/]/).some(p=>p==='..'||p.endsWith(' ')||(p!=='.'&&p.endsWith('.')))) throw Error('请使用当前工作区内的相对目录');
  const target=path.resolve(root,rel);
  if (path.relative(root,target).startsWith('..') || fs.realpathSync(target)!==target || !fs.statSync(target).isDirectory()) {
    throw Error('目录必须位于当前工作区内且不能经过链接');
  }
  return target;
}

// The workspace is always supplied by the live tool lease. No prompt injection,
// custom chat mode or user-supplied session/workspace ID is involved.
export function sessionPluginProject(request:Host): PublicModelTool {
  return {
    name:'plugin_project',
    description:'在当前普通会话开发或更新 HarnessMate 插件，无需宿主源码。list 找插件，create 新建页面或 export 导出现有插件，用工作区编辑工具修改文件，check 检查，connect 请求桌面确认并监听，install 单次更新，status 查看是否实际生效，reload 手动重载已关联目录。目录用相对路径。等待确认或等待空闲时不要报告已生效。',
    inputSchema:{type:'object',additionalProperties:false,required:['action'],properties:{
      action:{type:'string',enum:['list','create','export','check','connect','install','status','reload','publish']},
      id:{type:'string',description:'export 或 status 的插件 ID，list 可选关键词'},
      directory:{type:'string',description:'工作区相对目录，create 或 export 时为父目录，默认为工作区根目录'},
      projects:{type:'array',items:{type:'string'},description:'publish 时提供要联合发布的内置插件工作目录列表，按随包原版制作独立更新包'},
      version:{type:'string',description:'publish 时指定发行版本，例如 1.2.0'},
    }},
    readOnly:false,
    async handler(input,meta) {
      if (!meta.sessionId || !meta.workspaceId) throw Error('需要当前会话工作区');
      const action=String(input.action);
      const id=typeof input.id==='string'?input.id:'';
      if (action==='list') {
        const {plugins}=await request<{plugins:InstalledPluginInfo[]}>('/api/v1/plugins');
        return JSON.stringify(plugins.filter(p=>!id||(p.id+' '+p.name).toLowerCase().includes(id.toLowerCase()))
          .map(p=>({id:p.id,name:p.name,state:p.runtimeState,version:p.version,linked:!!p.devMode})));
      }
      if (!['create','export','check','connect','install','status','reload','publish'].includes(action)) throw Error('未知插件操作');
      const {workspaces}=await request<{workspaces:{id:string;rootPath:string}[]}>('/api/v1/workspaces');
      const ws=workspaces.find(w=>w.id===meta.workspaceId);
      if(!ws) throw Error('找不到本次会话的工作区');
      const root=fs.realpathSync(ws.rootPath);
      const directory=projectPath(root,input.directory===undefined?'.':String(input.directory));
      if (action==='publish') {
        const version=String(input.version??'');
        if(!/^[-+0-9a-zA-Z._]{1,64}$/.test(version)||!Array.isArray(input.projects)||!input.projects.length||input.projects.length>100)
          throw Error('请指定版本和插件目录列表');
        const plugins=[];const packages=new Map<string,Map<string,Buffer>>();
        let total=0;
        for(const rel of input.projects){
          const pack=readPluginPackage(projectPath(root,String(rel)));
          const id=pack.manifest.id;
          if(packages.has(id))throw Error('重复插件 '+id);
          const {from}=await request<{from:string}>('/api/v1/plugins/desktop-project',{action:'baseline',id,directory});
          if(from===pack.digest)continue;
          for(const bytes of pack.files.values())total+=bytes.length;
          if(total>192*1024*1024)throw Error('更新包超过 192 MiB');
          packages.set(id,pack.files);plugins.push({id,from,to:pack.digest});
        }
        if(!plugins.length)throw Error('没有变化的插件');
        const out=fs.mkdtempSync(path.join(directory,'plugin-update-'+version+'-'));
        for(const [id,files] of packages)for(const [name,bytes] of files){
          const file=path.join(out,id,name);
          fs.mkdirSync(path.dirname(file),{recursive:true});
          fs.writeFileSync(file,bytes,{flag:'wx'});
        }
        fs.writeFileSync(path.join(out,'harnessmate-update.json'),JSON.stringify({format:1,version,plugins},null,2),{flag:'wx'});
        return JSON.stringify({state:'published',directory:path.relative(root,out),version,plugins});
      }
      const result=await request<{directory?:string}>('/api/v1/plugins/desktop-project',
        {action,id,directory,sessionId:meta.sessionId,workspaceId:meta.workspaceId});
      return JSON.stringify({...result,...(result.directory?{directory:path.relative(root,result.directory)||'.'}:{})});
    },
  };
}
