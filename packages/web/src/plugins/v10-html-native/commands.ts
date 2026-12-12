import { HarnessCommandNameSchema, type HarnessCommandInfo, type SessionPluginAction } from '@harnessmate/protocol';

export interface CommandCatalog {
  commands?:HarnessCommandInfo[];
  pluginActions?:SessionPluginAction[];
}

export function commandOptions(catalog?:CommandCatalog) {
  const options=new Map<string,HarnessCommandInfo>();
  for(const entry of catalog?.commands??[]){
    const command=entry.command.replace(/^\//,'');
    if(HarnessCommandNameSchema.safeParse(command).success)options.set(command,{...entry,command});
  }
  for(const action of catalog?.pluginActions??[]){
    if(!options.has(action.command))options.set(action.command,{
      command:action.command,description:action.description,supported:!action.reason,reason:action.reason,
    });
  }
  return [...options.values()];
}

export function resolveCommand(text:string,catalog:CommandCatalog,id:string,harnessId:string) {
  const match=/^\/([\w.-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if(!match)return;
  const name=match[1]!;
  const command=name==='plugins'?'plugin':name==='quota'?'usage':name;
  const option=commandOptions(catalog).find(x=>x.command===command);
  if(!option)throw Error('当前会话未提供此命令，请检查拼写或选择列表中的命令。');
  if(option.supported===false)throw Error(option.reason||'此命令当前不可用。');
  const native=catalog.commands?.some(x=>x.command.replace(/^\//,'')===command)&&HarnessCommandNameSchema.safeParse(command).success;
  return {
    path:native?'/api/v1/sessions/'+encodeURIComponent(id)+'/commands':'/api/v1/plugins/actions/'+encodeURIComponent(id),
    body:{command,args:match[2]?.trim()??'',harnessId},
  };
}
