export type ArchiveFilter = 'active' | 'archived' | 'imports';
export type ArchiveReturnState = {
  page: 'history' | 'search';
  filter: ArchiveFilter;
  query: string;
  driver: string;
  workspace: string;
};

export function writeArchiveReturnState(state: ArchiveReturnState): string {
  return 'archive-state:'+JSON.stringify(state);
}

export function readArchiveReturnState(value?:string):ArchiveReturnState|null {
  if(!value?.startsWith('archive-state:'))return null;
  try{
    const parsed:unknown=JSON.parse(value.slice('archive-state:'.length));
    if(!parsed||typeof parsed!=='object')return null;
    const v=parsed as Record<string,unknown>;
    if((v.page!=='history'&&v.page!=='search')||(v.filter!=='active'&&v.filter!=='archived'&&v.filter!=='imports')||
        typeof v.query!=='string'||typeof v.driver!=='string'||typeof v.workspace!=='string')return null;
    return { page:v.page,filter:v.filter,query:v.query,driver:v.driver,workspace:v.workspace };
  }catch{return null;}
}

type ApprovalTab = 'queue' | 'past';
export function scopedApprovalDetailTab(sessionId: string, tab: ApprovalTab): string {
  return 'approval-scope:'+tab+':'+sessionId;
}
export function readApprovalDetailTab(value?:string):{tab:ApprovalTab;sessionId?:string;fromInbox:boolean} {
  if(value?.startsWith('inbox:')){
    const sessionId=value.slice('inbox:'.length);
    if(sessionId)return {tab:'queue',sessionId,fromInbox:true};
  }
  const scoped=value?.match(/^approval-scope:(queue|past):(.+)$/);
  if(scoped?.[2])return {tab:scoped[1]==='past'?'past':'queue',sessionId:scoped[2],fromInbox:false};
  return {tab:value==='past'?'past':'queue',fromInbox:false};
}
