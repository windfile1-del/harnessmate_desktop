import { useEffect, useState } from 'react';
import type { InstalledPluginInfo } from '@harnessmate/protocol';
import type { TrustedModulePageBridge as Bridge } from '../../slots/TrustedPluginModuleHost';
import type { PublicSlotItemSummary as Page } from '../../slots/surface-mounter';
import type { DeskApp } from './desk-types';

const contract='chat.view.v1';
export interface ChatResolution { source:string; status:string; instanceId:string|null }

function canMount(p:InstalledPluginInfo) {
  return !p.builtin&&(p.sourceKind==='installed'||p.sourceKind==='dev')&&p.enabled&&!p.loadError
    &&(!p.runtimeState||p.runtimeState==='ACTIVE')
    &&(p.providedContracts?.some(c=>c.contract===contract)||p.provides?.includes(contract));
}

export function externalChatPage(selection:ChatResolution|undefined,plugins:readonly InstalledPluginInfo[],pages:readonly Page[]) {
  // A sole candidate / an installed UI is not a request to replace the native
  // conversation. Resolve by instance, never by package name or display title.
  if(selection?.status!=='ready'||!['session','workspace','composition'].includes(selection.source))return;
  const owner=plugins.find(p=>(p.instanceId??p.id)===selection.instanceId&&canMount(p));
  if(!owner)return;
  return pages.find(page=>page.slot==='workspace.pages'&&page.id==='chat'&&page.instanceId===selection.instanceId);
}

export function useExternalChat(bridge:Bridge|undefined,app:DeskApp,pages:Page[]) {
  const [revision,refresh]=useState(0);
  const [resolved,setResolved]=useState<{key:string;choice:ChatResolution}>();
  const sid=app.session?.id,wid=app.session?.workspaceId;
  const active=!!(bridge&&sid&&wid&&app.connected&&app.route.page==='work'&&app.plugins.some(canMount));
  const api=app.api;
  useEffect(()=>{
    if(!bridge||!active||!sid||!wid)return;
    const read=()=>{
      const k=bridge.kernel.getSnapshot();
      return JSON.stringify([k.sessionBindingsBySession[sid]?.[contract],k.workspaceBindingsByWorkspace[wid]?.[contract],
        k.compositionBindings[contract],k.plugins.filter(canMount).map(p=>[p.instanceId??p.id,p.runId])]);
    };
    let before=read();
    return bridge.kernel.subscribe(()=>{
      const next=read();
      if(next!==before){before=next;refresh(n=>n+1);}
    });
  },[bridge,active,sid,wid]);
  const key=active?JSON.stringify([sid,wid,revision]):'';
  useEffect(()=>{
    if(!key||!sid||!wid){setResolved(undefined);return;}
    const ctl=new AbortController();
    const params=new URLSearchParams({contract,sessionId:sid,workspaceId:wid,allowSingleCandidate:'0'});
    void api.get<ChatResolution>('/api/v1/plugins/services/resolve?'+params,ctl.signal).then(choice=>{
      if(!ctl.signal.aborted)setResolved({key,choice});
    },()=>{if(!ctl.signal.aborted)setResolved(undefined);});
    return ()=>ctl.abort();
  },[api,key,sid,wid]);
  return externalChatPage(resolved?.key===key?resolved.choice:undefined,app.plugins,pages);
}

// The launcher reads models before selecting a session, and the composer
// reads permissionModes on the next render. Keep both available even while
// the CLI catalogue is loading. Do not expose account or executable details.
function chatHarness(h:DeskApp['harnesses'][number]) {
  const {id,kind,displayName,health,providerInstanceId,providerRunId,defaultModelId,capabilities:c}=h;
  return {
    id,kind,displayName,health,providerInstanceId,providerRunId,defaultModelId,
    models:(h.models??[]).map(({id,displayName,group,isDefault,defaultEffort,supportedEfforts,inputModalities,
      contextWindow,maxOutputTokens,contextWindowSource})=>({
      id,displayName,group,isDefault,defaultEffort,supportedEfforts,inputModalities,
      contextWindow,maxOutputTokens,contextWindowSource,
    })),
    capabilities:{
      permissionModes:c?.permissionModes??[],reasoningEfforts:c?.reasoningEfforts??[],
      streaming:c?.streaming,interactiveApproval:c?.interactiveApproval,imageInput:c?.imageInput,
      sessionResume:c?.sessionResume,sessionFork:c?.sessionFork,subagents:c?.subagents,
    },
  };
}

// Nested chat modules consume both shell.snapshot and shell-state patches.
// No transcript, local draft, account or command template.
export function layoutSnapshot(app:DeskApp,focusTurn?:string) {
  const s=app.session;
  return {
    selectedWorkspaceId:app.workspace?.id??null,selectedSessionId:s?.id??null,
    sessions:s?[{
      id:s.id,workspaceId:s.workspaceId,title:s.title,harnessId:s.harnessId,harnessKind:s.harnessKind,
      nativeSessionId:s.nativeSessionId,status:s.status,model:s.model,permissionMode:s.permissionMode,
      cwd:s.cwd,lastSeq:s.lastSeq,pendingApprovalCount:s.pendingApprovalCount,
      createdAt:s.createdAt,updatedAt:s.updatedAt,importMode:s.importMode,
    }]:[],
    workspaces:app.workspaces.map(({id,name,rootPath})=>({id,name,rootPath})),
    harnesses:app.harnesses.map(chatHarness),
    slashCommands:(app.slashCommands??[]).map(({command,description,pluginName,pluginId,argumentHint})=>
      ({command,description,pluginName,pluginId,argumentHint})),
    focusedTurn:s&&focusTurn?{sessionId:s.id,turnId:focusTurn}:null,
  };
}
