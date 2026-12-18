import {
  HarnessCommandNameSchema, type HarnessCommandInfo, type InstalledPluginInfo,
  type PluginSlashCommand, type SessionPluginAction, type SessionPluginCommand,
} from '@harnessmate/protocol';
import { listDataPanels, panelUrl, type PanelEntry } from './data-panels';
import type { DeskApi } from './desk-types';

export type Workflow=PluginSlashCommand & {pluginId:string;pluginName:string};
export interface PluginCommandSource {
  plugins:readonly InstalledPluginInfo[];
  slashCommands?:readonly Workflow[];
}
export interface CommandCatalog {
  commands?:HarnessCommandInfo[];
  pluginActions?:SessionPluginAction[];
  pluginCommands?:SessionPluginCommand[];
  slashCommands?:readonly Workflow[];
  panels?:PanelEntry[];
}

export function withPluginCommands(catalog:CommandCatalog|undefined,source:PluginCommandSource):CommandCatalog {
  // Only the daemon's active slash table is authoritative. Installed manifests
  // can be disabled, pending or superseded by a different plugin instance.
  return {...catalog,slashCommands:source.slashCommands,panels:listDataPanels(source.plugins)};
}

function optionMap(catalog?:CommandCatalog) {
  const options=new Map<string,{option:HarnessCommandInfo;pluginId?:string;panel?:PanelEntry;workflow?:boolean}>();
  for(const entry of catalog?.commands??[]){
    const command=entry.command.replace(/^\//,'');
    if(HarnessCommandNameSchema.safeParse(command).success)options.set(command,{option:{...entry,command}});
  }
  function add(command:string,description:string,extra:{pluginId?:string;panel?:PanelEntry;workflow?:boolean},reason?:string){
    if(!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(command)||options.has(command)||('pluginId' in extra&&!extra.pluginId))return;
    options.set(command,{...extra,option:{command,description,supported:!reason,reason}});
  }
  for(const action of catalog?.pluginActions??[])add(action.command,action.description,{pluginId:action.pluginId},action.reason);
  for(const cmd of catalog?.pluginCommands??[])add(cmd.command,cmd.description,{pluginId:cmd.pluginId});
  for(const panel of catalog?.panels??[]){
    const copy=panel.panel.copySummary;
    if(copy?.command)add(copy.command,copy.label,{panel});
  }
  for(const cmd of catalog?.slashCommands??[])add(cmd.command,cmd.description,{workflow:true});
  return options;
}

export function commandOptions(catalog?:CommandCatalog) {
  return Array.from(optionMap(catalog).values(),({option})=>option);
}

function parse(text:string) {
  const match=/^\/([\w.-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if(!match)return;
  const name=match[1]!;
  return {command:name==='plugins'?'plugin':name==='quota'?'usage':name,args:match[2]?.trim()??''};
}

export function resolveCommand(text:string,catalog:CommandCatalog,id:string,harnessId:string) {
  const parsed=parse(text);
  if(!parsed)return;
  const {command,args}=parsed;
  const item=optionMap(catalog).get(command);
  if(!item)throw Error('当前会话未提供此命令，请检查拼写或选择列表中的命令。');
  if(item.option.supported===false)throw Error(item.option.reason||'此命令当前不可用。');
  if(item.panel){
    if(args)throw Error('请单独发送 /'+command);
    return {kind:'summary' as const,path:panelUrl(id,item.panel),panel:item.panel};
  }
  const base='/api/v1/sessions/'+encodeURIComponent(id);
  // Send the unexpanded prompt through normal, idempotent turn delivery.
  // Only the daemon may expand a workflow or decide its dispatch provenance.
  if(item.workflow)return {kind:'workflow' as const,path:base+'/turns'};
  const pluginId=item.pluginId;
  return {
    path:pluginId?'/api/v1/plugins/actions/'+encodeURIComponent(id):base+'/commands',
    body:{command,args,harnessId,...(pluginId&&{pluginId})},
  };
}

export async function currentCommand(api:DeskApi,text:string,id:string,harnessId:string) {
  const parsed=parse(text);
  if(!parsed)return;
  const session=await api.get<CommandCatalog>('/api/v1/sessions/'+encodeURIComponent(id)+'/commands');
  // Do not delay native actions on a second endpoint. Never send a stale or
  // unknown template as an ordinary chat message if the catalog is unavailable.
  const catalog=optionMap(session).has(parsed.command)?session:
    withPluginCommands(session,await api.get<PluginCommandSource>('/api/v1/plugins'));
  return resolveCommand(text,catalog,id,harnessId);
}
